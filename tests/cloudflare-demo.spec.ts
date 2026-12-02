import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js'

// The worker is plain JS written for workerd. It runs here against a Map-backed
// fake of Durable Object storage, so no wrangler/workerd is needed.
vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))
// The SDK's cfworker provider needs @cfworker/json-schema, which is only
// installed under deploy/cloudflare-demo; Ajv is equivalent in Node.
vi.mock('@modelcontextprotocol/sdk/validation/cfworker-provider.js', async () => {
  const ajv = await import('@modelcontextprotocol/sdk/validation/ajv-provider.js')
  return { CfWorkerJsonSchemaValidator: ajv.AjvJsonSchemaValidator }
})

class FakeStorage {
  data = new Map<string, unknown>()
  alarm: number | null = null
  async get(key: string) {
    return this.data.get(key)
  }
  async put(key: string | Record<string, unknown>, value?: unknown) {
    if (typeof key === 'string') this.data.set(key, value)
    else for (const [k, v] of Object.entries(key)) this.data.set(k, v)
  }
  async delete(key: string | string[]) {
    if (!Array.isArray(key)) return this.data.delete(key)
    let removed = 0
    for (const k of key) if (this.data.delete(k)) removed += 1
    return removed
  }
  async list({ prefix = '', limit }: { prefix?: string; limit?: number } = {}) {
    const rows = [...this.data].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1))
    return new Map(limit === undefined ? rows : rows.slice(0, limit))
  }
  async deleteAll() {
    this.data.clear()
  }
  async getAlarm() {
    return this.alarm
  }
  async setAlarm(time: number) {
    this.alarm = time
  }
  async deleteAlarm() {
    this.alarm = null
  }
}

interface DurableObjectLike {
  fetch(request: Request): Promise<Response>
  alarm?: () => Promise<void>
}

function namespace(make: (ctx: { storage: FakeStorage }) => DurableObjectLike) {
  const storages = new Map<string, FakeStorage>()
  const instances = new Map<string, DurableObjectLike>()
  const storage = (id: string) => {
    let found = storages.get(id)
    if (!found) storages.set(id, (found = new FakeStorage()))
    return found
  }
  const instance = (id: string) => {
    let found = instances.get(id)
    if (!found) instances.set(id, (found = make({ storage: storage(id) })))
    return found
  }
  return {
    idFromName: (name: string) => name,
    get: (id: string) => ({
      fetch: (input: string | Request, init?: RequestInit) =>
        instance(id).fetch(input instanceof Request ? input : new Request(input, init)),
    }),
    storage,
    instance,
    /** Drops the in-memory object but keeps its storage, like a Durable Object eviction. */
    evict: (id: string) => instances.delete(id),
    /** Ids that have a storage object, i.e. were ever addressed. */
    instances: () => [...storages.keys()],
  }
}

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

interface Worker {
  fetch: (request: Request, env: unknown) => Promise<Response>
}
interface DoClass {
  new (ctx: { storage: FakeStorage }, env: unknown): DurableObjectLike
}

let worker: Worker
let clientKey: (ip: string) => string
let AuthDO: DoClass
let SessionDO: DoClass
let tokens: {
  issueToken(env: Json, now?: number): Promise<string>
  verifyToken(env: Json, token: string, now?: number): Promise<{ jti: string; exp: number } | undefined>
}
let StorageTaskStore: new (storage: FakeStorage) => {
  createTask(options: { ttl?: number }): Promise<{ taskId: string }>
  storeTaskResult(taskId: string, status: string, result: unknown): Promise<void>
  getTaskResult(taskId: string): Promise<unknown>
}

beforeAll(async () => {
  const dir = fileURLToPath(new URL('../deploy/cloudflare-demo/src/', import.meta.url))
  const load = (file: string) => import(pathToFileURL(dir + file).href) as Promise<Json>
  const index = await load('index.js')
  worker = index.default as Worker
  clientKey = index.clientKey as typeof clientKey
  AuthDO = (await load('auth-do.js')).AuthDO as DoClass
  SessionDO = (await load('session-do.js')).SessionDO as DoClass
  tokens = (await load('token.js')) as typeof tokens
  StorageTaskStore = (await load('task-store.js')).StorageTaskStore as typeof StorageTaskStore
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeEnv(extra: Json = {}) {
  const env: { AUTH: ReturnType<typeof namespace>; SESSION: ReturnType<typeof namespace> } & Json = {
    AUTH: namespace(ctx => new AuthDO(ctx, env)),
    SESSION: namespace(ctx => new SessionDO(ctx, env)),
    ...extra,
  }
  return env
}

const basic = (id = 'demo-client', secret = 'demo-secret') => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`

const call = (env: unknown, path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://demo.test${path}`, init), env)

async function issueToken(env: unknown): Promise<string> {
  const response = await call(env, '/token', {
    method: 'POST',
    headers: { authorization: basic(), 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as Json).access_token as string
}

function mcp(env: unknown, token: string, sessionId: string | undefined, message: Json | undefined, method = 'POST') {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
  }
  if (sessionId) headers['mcp-session-id'] = sessionId
  return call(env, '/mcp', { method, headers, body: message ? JSON.stringify(message) : undefined })
}

/** The JSON-RPC message carried by a (single-event) SSE response. */
async function rpcResult(response: Response): Promise<Json> {
  const body = await response.text()
  const data = body.split('\n').find(line => line.startsWith('data:'))
  return JSON.parse((data ?? body).replace(/^data:\s*/, '')) as Json
}

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
}

async function openSession(env: unknown, token: string): Promise<string> {
  const response = await mcp(env, token, undefined, INITIALIZE)
  expect(response.status).toBe(200)
  const sessionId = response.headers.get('mcp-session-id')
  expect(sessionId).toBeTruthy()
  await response.text()
  const initialized = await mcp(env, token, sessionId!, { jsonrpc: '2.0', method: 'notifications/initialized' })
  expect(initialized.status).toBe(202)
  return sessionId!
}

const listTools = (env: unknown, token: string, sessionId: string, id = 2) =>
  mcp(env, token, sessionId, { jsonrpc: '2.0', id, method: 'tools/list' })

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('cloudflare demo worker', () => {
  it('has no admin revoke route: the public credentials cannot revoke another visitor\'s token', async () => {
    const env = makeEnv()
    const token = await issueToken(env)

    const revoke = await call(env, '/admin/revoke-tokens', { method: 'POST', headers: { authorization: basic() } })
    expect(revoke.status).toBe(404)
    expect(await revoke.json()).toEqual({ error: 'not_found' })
    expect(env.AUTH.instances()).toEqual([])
    expect((await mcp(env, token, undefined, INITIALIZE)).status).toBe(200)
  })

  it('rejects a wrong client id or a wrong secret on /token', async () => {
    const env = makeEnv()
    const headers = (authorization?: string) => ({
      'content-type': 'application/x-www-form-urlencoded',
      ...(authorization ? { authorization } : {}),
    })
    for (const authorization of [undefined, basic('x', 'demo-secret'), basic('demo-client', 'x'), 'Basic !!!']) {
      const response = await call(env, '/token', { method: 'POST', headers: headers(authorization), body: 'grant_type=client_credentials' })
      expect(response.status).toBe(401)
    }
  })

  it('expire_token revokes only the calling token', async () => {
    const env = makeEnv()
    const mine = await issueToken(env)
    const other = await issueToken(env)
    const sessionId = await openSession(env, mine)

    const result = await rpcResult(await mcp(env, mine, sessionId, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'expire_token', arguments: {} },
    }))
    expect(result.result.content[0].text).toMatch(/revoked 1 token/)

    expect((await listTools(env, mine, sessionId)).status).toBe(401)
    expect((await mcp(env, other, undefined, INITIALIZE)).status).toBe(200)
  })

  it('stores nothing when tokens are issued, so /token has no store to fill', async () => {
    const env = makeEnv()
    for (let i = 0; i < 25; i += 1) await issueToken(env)
    expect(env.AUTH.instances()).toEqual([])
  })

  it('rejects forged, tampered, expired and over-long-lived tokens', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const now = Date.now()
    const good = await issueToken(env)
    const [payload, signature] = good.split('.')
    const forged = await tokens.issueToken({ TOKEN_SECRET: 'someone-else' })
    const tooLong = await tokens.issueToken({}, now + 60 * 60_000)
    const tamperedPayload = Buffer.from(JSON.stringify({ jti: 'x', exp: now + 1000 })).toString('base64url')

    for (const token of [forged, tooLong, `${tamperedPayload}.${signature}`, `${payload}.`, `${payload}.${signature}.x`, 'garbage']) {
      expect((await mcp(env, token, undefined, INITIALIZE)).status).toBe(401)
    }
    expect((await mcp(env, good, undefined, INITIALIZE)).status).toBe(200)
    vi.setSystemTime(now + 301_000)
    expect((await mcp(env, good, undefined, INITIALIZE)).status).toBe(401)
  })

  it('deletes a revocation record once its token would have expired', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    await rpcResult(await mcp(env, token, sessionId, {
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'expire_token', arguments: {} },
    }))
    const { jti, exp } = (await tokens.verifyToken({}, token))!
    const record = env.AUTH.storage(`revoked:${jti}`)
    expect(record.data.get('revokedUntil')).toBe(exp)
    expect(record.alarm).toBe(exp)

    await env.AUTH.instance(`revoked:${jti}`).alarm!()
    expect(record.data.size).toBe(0)
  })

  it('rejects oversized bodies, including chunked ones, with 413', async () => {
    const env = makeEnv()
    const big = 'a'.repeat(1024 * 1024 + 1)
    const headers = { authorization: basic(), 'content-type': 'application/x-www-form-urlencoded' }

    expect((await call(env, '/token', { method: 'POST', headers, body: big })).status).toBe(413)
    // A declared length over the cap is refused before the body is read.
    const declared = await call(env, '/token', { method: 'POST', headers: { ...headers, 'content-length': String(2 * 1024 * 1024) }, body: 'grant_type=client_credentials' })
    expect(declared.status).toBe(413)

    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new TextEncoder().encode('a'.repeat(256 * 1024))
        for (let i = 0; i < 5; i += 1) controller.enqueue(chunk)
        controller.close()
      },
    })
    const response = await call(env, '/token', { method: 'POST', headers, body: chunked, duplex: 'half' } as RequestInit)
    expect(response.status).toBe(413)
  })

  it('does not create sessions for ids that never initialized', async () => {
    const env = makeEnv()
    const token = await issueToken(env)

    // Not a UUID: answered by the worker without addressing a Durable Object.
    const response = await listTools(env, token, 'bogus', 7)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ id: 7, error: { code: -32001, message: 'Session not found' } })
    const complete = await call(env, '/connect/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ elicitationId: 'e', sessionId: 'bogus' }),
    })
    expect(complete.status).toBe(404)
    expect(env.SESSION.instances()).toEqual([])

    // A well-formed id nobody initialized: every method is 404, and nothing is stored.
    const unknown = crypto.randomUUID()
    expect((await listTools(env, token, unknown)).status).toBe(404)
    expect((await mcp(env, token, unknown, undefined, 'GET')).status).toBe(404)
    expect((await mcp(env, token, unknown, undefined, 'DELETE')).status).toBe(404)
    expect(env.SESSION.storage(unknown).data.size).toBe(0)
    expect(env.SESSION.storage(unknown).alarm).toBeNull()
  })

  it('answers 400, not 500, to a /connect/complete body that is JSON but not an object', async () => {
    const env = makeEnv()
    for (const body of ['null', '[]', '3']) {
      const response = await call(env, '/connect/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      expect(response.status).toBe(400)
    }
  })

  it('authorizes a real session from /connect/complete', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)

    const complete = await call(env, '/connect/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ elicitationId: 'e', sessionId }),
    })
    expect(complete.status).toBe(200)
    expect(env.SESSION.storage(sessionId).data.get('oobAuthorized')).toBe(true)
  })

  it('refuses initialize with mcp-session-id even for an existing session, which keeps working', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const again = await mcp(env, token, sessionId, INITIALIZE)
    expect(again.status).toBe(400)
    expect(await again.json()).toMatchObject({ id: 1, error: { message: 'Invalid Request: initialize must not carry mcp-session-id' } })
    expect((await listTools(env, token, sessionId)).status).toBe(200)
  })

  it('refuses a client-chosen session id on initialize', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const chosen = crypto.randomUUID()
    const response = await mcp(env, token, chosen, INITIALIZE)
    expect(response.status).toBe(400)
    expect(env.SESSION.instances()).toEqual([])
  })

  it('accepts only one of two concurrent initialize requests for the same session', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    // The worker refuses initialize with a session id, so drive the session object directly.
    const id = crypto.randomUUID()
    const init = () => env.SESSION.get(id).fetch(new Request('https://demo.test/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'x-demo-session-id': id,
        'x-demo-origin': 'https://demo.test',
      },
      body: JSON.stringify(INITIALIZE),
    }))
    const responses = await Promise.all([init(), init()])
    expect(responses.map(r => r.status).sort()).toEqual([200, 400])
    // Refused by the session's own guard, before the second request reaches the transport.
    const loser = responses.find(r => r.status === 400)!
    expect(await loser.json()).toMatchObject({ error: { message: 'Bad Request: session already initialized' } })
    await responses.find(r => r.status === 200)!.text()
    expect(env.SESSION.storage(id).data.has('initBody')).toBe(true)
  })

  it('does not mark a session initialized when initialize fails', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const response = await call(env, '/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'text/plain', 'content-type': 'application/json' },
      body: JSON.stringify(INITIALIZE),
    })
    expect(response.ok).toBe(false)
    // The worker addressed exactly one new session object, and it stored nothing.
    const sessions = env.SESSION.instances()
    expect(sessions).toHaveLength(1)
    expect(env.SESSION.storage(sessions[0]).data.size).toBe(0)
  })

  it('caps the body on /connect/complete, /mcp initialize and the session forward path', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const big = 'a'.repeat(1024 * 1024 + 1)

    const complete = await call(env, '/connect/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big })
    expect(complete.status).toBe(413)
    expect((await mcp(env, token, undefined, { ...INITIALIZE, pad: big })).status).toBe(413)
    expect((await mcp(env, token, sessionId, { jsonrpc: '2.0', id: 5, method: 'tools/list', pad: big })).status).toBe(413)
  })

  describe('session eviction and expiry', () => {
    it('serves tools/list after the Durable Object was evicted', async () => {
      const unhandled = vi.fn()
      process.on('unhandledRejection', unhandled)
      try {
        const env = makeEnv()
        const token = await issueToken(env)
        const init = { ...INITIALIZE, params: { ...INITIALIZE.params, capabilities: { elicitation: { form: {}, url: {} } } } }
        const opened = await mcp(env, token, undefined, init)
        const sessionId = opened.headers.get('mcp-session-id')!
        await opened.text()
        expect((await mcp(env, token, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
        env.SESSION.evict(sessionId)

        const response = await listTools(env, token, sessionId)
        expect(response.status).toBe(200)
        const names = ((await rpcResult(response)).result.tools as { name: string }[]).map(t => t.name)
        expect(names).toContain('demo_oob_auth')
        // The replayed initialize restored the client's capabilities, not just the transport's flag.
        const rebuilt = env.SESSION.instance(sessionId) as unknown as { server: { server: { getClientCapabilities(): Json } } }
        expect(rebuilt.server.server.getClientCapabilities()).toMatchObject({ elicitation: { form: {}, url: {} } })
        await flush()
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        process.off('unhandledRejection', unhandled)
      }
    })

    it('builds once for concurrent requests after eviction', async () => {
      const env = makeEnv()
      const token = await issueToken(env)
      const sessionId = await openSession(env, token)
      env.SESSION.evict(sessionId)

      const build = vi.spyOn(SessionDO.prototype as unknown as { build: () => Promise<unknown> }, 'build')
      const responses = await Promise.all([listTools(env, token, sessionId, 10), listTools(env, token, sessionId, 11)])
      expect(responses.map(r => r.status)).toEqual([200, 200])
      expect(build).toHaveBeenCalledTimes(1)
      await Promise.all(responses.map(r => r.text()))
    })

    it('forgets the session after DELETE', async () => {
      const env = makeEnv()
      const token = await issueToken(env)
      const sessionId = await openSession(env, token)

      expect((await mcp(env, token, sessionId, undefined, 'DELETE')).status).toBe(200)
      await flush()
      expect(env.SESSION.storage(sessionId).data.size).toBe(0)
      expect(env.SESSION.storage(sessionId).alarm).toBeNull()
      expect((await listTools(env, token, sessionId)).status).toBe(404)
    })

    it('leaves nothing behind when an evicted session is deleted', async () => {
      const env = makeEnv()
      const token = await issueToken(env)
      const sessionId = await openSession(env, token)
      env.SESSION.evict(sessionId)

      expect((await mcp(env, token, sessionId, undefined, 'DELETE')).status).toBe(200)
      await flush()
      expect(env.SESSION.storage(sessionId).data.size).toBe(0)
      expect(env.SESSION.storage(sessionId).alarm).toBeNull()
    })

    it('does nothing on an alarm with no lastSeen and no progress rows', async () => {
      const env = makeEnv()
      const instance = env.SESSION.instance('empty')
      await instance.alarm!()
      expect(env.SESSION.storage('empty').data.size).toBe(0)
      expect(env.SESSION.storage('empty').alarm).toBeNull()
    })

    it('deletes an idle session on its alarm, but not before it is idle', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const env = makeEnv()
      const token = await issueToken(env)
      const sessionId = await openSession(env, token)
      const storage = env.SESSION.storage(sessionId)
      const start = Date.now()
      expect(storage.alarm).toBe(start + 30 * 60_000)

      vi.setSystemTime(start + 10 * 60_000)
      await env.SESSION.instance(sessionId).alarm!()
      expect(storage.data.size).toBeGreaterThan(0)
      expect(storage.alarm).toBe(start + 30 * 60_000)

      vi.setSystemTime(start + 31 * 60_000)
      await env.SESSION.instance(sessionId).alarm!()
      await flush()
      expect(storage.data.size).toBe(0)
      expect(storage.alarm).toBeNull()
      expect((await listTools(env, await issueToken(env), sessionId)).status).toBe(404)
    })

    it('keeps a session with a running task past the idle deadline', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const env = makeEnv()
      const token = await issueToken(env)
      const sessionId = await openSession(env, token)
      const storage = env.SESSION.storage(sessionId)
      await storage.put('progress:t1', { steps: 3, stepMs: 1000, doneText: 'x', step: 1, nextAt: Date.now() })
      await storage.put('task:t1', { task: { taskId: 't1', status: 'working', ttl: null, createdAt: new Date().toISOString(), lastUpdatedAt: new Date().toISOString() } })

      const now = Date.now() + 31 * 60_000
      vi.setSystemTime(now)
      await env.SESSION.instance(sessionId).alarm!()
      await flush()
      expect(storage.data.has('initBody')).toBe(true)
      // Re-armed for the task's next step, not the idle deadline (already past).
      expect(storage.alarm).toBe(now + 1000)
    })
  })
})

describe('demo tasks driven by the alarm', () => {
  const startTask = async (env: ReturnType<typeof makeEnv>, token: string, sessionId: string, args: Json, id: number) =>
    rpcResult(await mcp(env, token, sessionId, {
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'demo_long_task', arguments: args, task: { ttl: 600_000 } },
    }))

  it('advances each task only when its own step is due, then completes it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const fast = (await startTask(env, token, sessionId, { steps: 2, stepMs: 1000 }, 3)).result.task.taskId as string
    const slow = (await startTask(env, token, sessionId, { steps: 2, stepMs: 60_000 }, 4)).result.task.taskId as string
    const storage = env.SESSION.storage(sessionId)
    const status = (taskId: string) => (storage.data.get(`task:${taskId}`) as Json).task.status as string
    const alarm = () => env.SESSION.instance(sessionId).alarm!()

    // Fired early (shared alarm, idle deadline): nothing moves.
    await alarm()
    expect((storage.data.get(`progress:${fast}`) as Json).step).toBe(1)
    expect((storage.data.get(`progress:${slow}`) as Json).step).toBe(1)

    for (let i = 0; i < 3; i += 1) {
      vi.setSystemTime(Date.now() + 1000)
      await alarm()
    }
    expect(status(fast)).toBe('completed')
    expect(status(slow)).toBe('working')
    expect((storage.data.get(`progress:${slow}`) as Json).step).toBe(1)

    for (let i = 0; i < 2; i += 1) {
      vi.setSystemTime(Date.now() + 60_000)
      await alarm()
    }
    expect(status(slow)).toBe('completed')
  })

  it('stops advancing a cancelled task', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const taskId = (await startTask(env, token, sessionId, { steps: 3, stepMs: 1000 }, 3)).result.task.taskId as string
    const cancelled = await rpcResult(await mcp(env, token, sessionId, { jsonrpc: '2.0', id: 4, method: 'tasks/cancel', params: { taskId } }))
    expect(cancelled.result.status).toBe('cancelled')

    vi.setSystemTime(Date.now() + 1000)
    await env.SESSION.instance(sessionId).alarm!()
    const storage = env.SESSION.storage(sessionId)
    expect((storage.data.get(`task:${taskId}`) as Json).task.status).toBe('cancelled')
    expect(storage.data.has(`progress:${taskId}`)).toBe(false)
  })

  it('caps running tasks per session and floors the step length', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    for (let i = 0; i < 5; i += 1) expect((await startTask(env, token, sessionId, { stepMs: 1 }, 10 + i)).result.task).toBeTruthy()
    const plans = [...env.SESSION.storage(sessionId).data].filter(([k]) => k.startsWith('progress:')).map(([, v]) => v as Json)
    expect(plans.every(plan => plan.stepMs === 250)).toBe(true)

    const sixth = await startTask(env, token, sessionId, {}, 20)
    expect(sixth).toMatchObject({ id: 20, error: { code: -32000 } })
    expect(sixth.error.message).toMatch(/already runs 5 tasks/)
    expect([...env.SESSION.storage(sessionId).data.keys()].filter(k => k.startsWith('task:'))).toHaveLength(5)
  })
})

describe('hosted demo limits and flows', () => {
  const callTool = async (env: ReturnType<typeof makeEnv>, token: string, sessionId: string, name: string, id: number, extra: Json = {}) =>
    rpcResult(await mcp(env, token, sessionId, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {}, ...extra } }))

  it('refuses an initialize over 8 KiB and stores only what the replay needs', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const big = { ...INITIALIZE, params: { ...INITIALIZE.params, clientInfo: { name: 'spec', version: '1', pad: 'x'.repeat(9000) } } }
    expect((await mcp(env, token, undefined, big)).status).toBe(413)
    expect(env.SESSION.instances()).toEqual([])

    const padded = { ...INITIALIZE, params: { ...INITIALIZE.params, clientInfo: { name: 'spec', version: '1', pad: 'x'.repeat(4000) } } }
    const response = await mcp(env, token, undefined, padded)
    expect(response.status).toBe(200)
    await response.text()
    const stored = JSON.parse(env.SESSION.storage(response.headers.get('mcp-session-id')!).data.get('initBody') as string)
    expect(stored.params.clientInfo).toEqual({ name: 'spec', version: '1' })
  })

  it('answers 429 on /token and on a new session once the per-IP rate limit is hit', async () => {
    const keys: string[] = []
    let allow = true
    const env = makeEnv({ RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: allow } } } })
    const token = await issueToken(env)
    allow = false
    const denied = await call(env, '/token', {
      method: 'POST',
      headers: { authorization: basic(), 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.9' },
      body: 'grant_type=client_credentials',
    })
    expect(denied.status).toBe(429)
    expect((await mcp(env, token, undefined, INITIALIZE)).status).toBe(429)
    expect(env.SESSION.instances()).toEqual([])
    expect(keys).toContain('token:203.0.113.9')
    expect(keys.some(key => key.startsWith('session:'))).toBe(true)
    const complete = await call(env, '/connect/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: crypto.randomUUID() }) })
    expect(complete.status).toBe(429)
    expect(env.SESSION.instances()).toEqual([])
    expect(keys.some(key => key.startsWith('connect:'))).toBe(true)
  })

  it('frees a running slot as soon as a task is cancelled', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const ids: string[] = []
    for (let i = 0; i < 5; i += 1) {
      ids.push((await callTool(env, token, sessionId, 'demo_long_task', 10 + i, { arguments: { stepMs: 60_000 }, task: { ttl: 600_000 } })).result.task.taskId)
    }
    expect((await callTool(env, token, sessionId, 'demo_long_task', 20, { task: { ttl: 600_000 } })).error.message).toMatch(/already runs 5/)
    await rpcResult(await mcp(env, token, sessionId, { jsonrpc: '2.0', id: 21, method: 'tasks/cancel', params: { taskId: ids[0] } }))
    expect((await callTool(env, token, sessionId, 'demo_long_task', 22, { task: { ttl: 600_000 } })).result.task.taskId).toBeTruthy()
  })

  it('caps the tasks a session holds at 50', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const storage = env.SESSION.storage(sessionId)
    for (let i = 0; i < 50; i += 1) {
      await storage.put(`task:old${String(i).padStart(2, '0')}`, { task: { taskId: `old${i}`, status: 'completed', ttl: null, createdAt: new Date().toISOString() } })
    }
    const refused = await callTool(env, token, sessionId, 'demo_optional_task', 3, { task: { ttl: 60_000 } })
    expect(refused.error.message).toMatch(/already holds 50 tasks/)
  })

  it('refuses every task call in a batch that would pass the cap, with each request id', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    for (let i = 0; i < 4; i += 1) await callTool(env, token, sessionId, 'demo_long_task', 10 + i, { task: { ttl: 600_000 } })
    const batch = [5, 6].map(id => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'demo_long_task', arguments: {}, task: { ttl: 600_000 } } }))
    const response = await call(env, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION, 'mcp-session-id': sessionId,
      },
      body: JSON.stringify(batch),
    })
    const body = (await response.json()) as Json[]
    expect(body.map(entry => entry.id)).toEqual([5, 6])
    expect(body.every(entry => entry.error.code === -32000)).toBe(true)
    expect([...env.SESSION.storage(sessionId).data.keys()].filter(k => k.startsWith('progress:'))).toHaveLength(4)
  })

  it('answers every request in a batch refused at the cap, task calls or not', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    for (let i = 0; i < 5; i += 1) await callTool(env, token, sessionId, 'demo_long_task', 10 + i, { task: { ttl: 600_000 } })
    const batch = [
      { jsonrpc: '2.0', id: 'list', method: 'tools/list' },
      { jsonrpc: '2.0', id: 'task', method: 'tools/call', params: { name: 'demo_long_task', arguments: {}, task: { ttl: 600_000 } } },
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'x' } },
    ]
    const response = await call(env, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json',
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION, 'mcp-session-id': sessionId,
      },
      body: JSON.stringify(batch),
    })
    expect(((await response.json()) as Json[]).map(entry => entry.id)).toEqual(['list', 'task'])
  })

  it('admits only up to the cap when task calls interleave at storage awaits', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    for (let i = 0; i < 3; i += 1) await callTool(env, token, sessionId, 'demo_long_task', 10 + i, { arguments: { stepMs: 60_000 }, task: { ttl: 600_000 } })
    // Yield a macrotask inside every list(), as a real storage read can, so the checks of concurrent calls interleave.
    const storage = env.SESSION.storage(sessionId)
    const list = storage.list.bind(storage)
    vi.spyOn(storage, 'list').mockImplementation(async options => {
      await new Promise(resolve => setTimeout(resolve, 0))
      return list(options)
    })
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      callTool(env, token, sessionId, 'demo_long_task', 100 + i, { arguments: { stepMs: 60_000 }, task: { ttl: 600_000 } })))
    expect(results.filter(r => r.result?.task).length).toBe(2)
    // Refused up front with the readable error, not by the createTask backstop (an opaque -32602).
    expect(results.filter(r => !r.result?.task).every(r => r.error?.code === -32000)).toBe(true)
    expect([...storage.data.keys()].filter(k => k.startsWith('progress:'))).toHaveLength(5)
  })

  it('does not count tasks past their ttl against the 50-task cap', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const storage = env.SESSION.storage(sessionId)
    const longAgo = new Date(Date.now() - 10 * 60_000).toISOString()
    for (let i = 0; i < 50; i += 1) {
      await storage.put(`task:old${String(i).padStart(2, '0')}`, { task: { taskId: `old${i}`, status: 'completed', ttl: 1000, createdAt: longAgo } })
    }
    const created = await callTool(env, token, sessionId, 'demo_optional_task', 3, { task: { ttl: 60_000 } })
    expect(created.result.task.taskId).toBeTruthy()
  })

  it('takes no slot for a task-tool call that creates no task', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    // Not task-augmented: the SDK refuses it, so it must not hold a slot.
    for (let i = 0; i < 6; i += 1) {
      const refused = await callTool(env, token, sessionId, 'demo_long_task', 10 + i)
      expect(refused.error ?? refused.result?.isError).toBeTruthy()
    }
    expect((await callTool(env, token, sessionId, 'demo_long_task', 20, { task: { ttl: 600_000 } })).result.task.taskId).toBeTruthy()
  })

  it('frees a slot reserved by a failed task call after 30 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    // Task-augmented but with invalid arguments: admitted (a slot is reserved), then refused by the SDK.
    for (let i = 0; i < 5; i += 1) {
      expect((await callTool(env, token, sessionId, 'demo_long_task', 10 + i, { arguments: { steps: 'x' }, task: { ttl: 600_000 } })).error).toBeTruthy()
    }
    expect((await callTool(env, token, sessionId, 'demo_long_task', 20, { task: { ttl: 600_000 } })).error.message).toMatch(/already runs 5/)
    vi.setSystemTime(Date.now() + 31_000)
    expect((await callTool(env, token, sessionId, 'demo_long_task', 21, { task: { ttl: 600_000 } })).result.task.taskId).toBeTruthy()
  })

  it('leaves the Accept check to the transport before the cap', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    for (let i = 0; i < 5; i += 1) await callTool(env, token, sessionId, 'demo_long_task', 10 + i, { task: { ttl: 600_000 } })
    const response = await call(env, '/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`, accept: 'text/plain', 'content-type': 'application/json',
        'mcp-protocol-version': LATEST_PROTOCOL_VERSION, 'mcp-session-id': sessionId,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'demo_long_task', arguments: {}, task: { ttl: 600_000 } } }),
    })
    expect(response.status).toBe(406)
  })

  it('clears an object with no initBody on its alarm, as left by an older version', async () => {
    const env = makeEnv()
    const storage = env.SESSION.storage('legacy')
    await storage.put('task:t1', { task: { taskId: 't1', status: 'completed', ttl: null, createdAt: new Date().toISOString() } })
    await storage.put('origin', 'https://demo.test')
    await storage.setAlarm(Date.now())
    await env.SESSION.instance('legacy').alarm!()
    expect(storage.data.size).toBe(0)
    expect(storage.alarm).toBeNull()
  })

  it('signs with TOKEN_SECRET when it is set, and rejects tokens from the fallback key', async () => {
    const env = makeEnv({ TOKEN_SECRET: 'operator-secret' })
    const token = await issueToken(env)
    expect(await tokens.verifyToken({ TOKEN_SECRET: 'operator-secret' }, token)).toBeTruthy()
    expect(await tokens.verifyToken({}, token)).toBeUndefined()
    expect((await mcp(env, token, undefined, INITIALIZE)).status).toBe(200)
    expect((await mcp(env, await tokens.issueToken({}), undefined, INITIALIZE)).status).toBe(401)
  })

  it('runs demo_optional_task as a task when the call is task-augmented', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const created = await callTool(env, token, sessionId, 'demo_optional_task', 3, { task: { ttl: 60_000 } })
    const taskId = created.result.task.taskId as string
    expect((env.SESSION.storage(sessionId).data.get(`progress:${taskId}`) as Json).steps).toBe(1)
  })

  it('completes the out-of-band -32042 flow through /connect/complete', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const first = await callTool(env, token, sessionId, 'demo_oob_auth', 3)
    expect(first.error.code).toBe(-32042)
    const { url, elicitationId } = first.error.data.elicitations[0]
    expect(url).toContain(`session=${sessionId}`)

    const complete = await call(env, '/connect/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ elicitationId, sessionId }).toString(),
    })
    expect(complete.status).toBe(200)
    expect((await callTool(env, token, sessionId, 'demo_oob_auth', 4)).result.content[0].text).toBe('connected')
  })

  it('escapes the elicitation and session ids on the /connect page, which refuses framing', async () => {
    const env = makeEnv()
    const response = await call(env, `/connect?id=${encodeURIComponent('<script>x</script>')}&session=${encodeURIComponent('"><img>')}`)
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    const page = await response.text()
    expect(page).not.toContain('<script>x')
    expect(page).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(page).toContain('&quot;&gt;&lt;img&gt;')
  })

  it('echoes only a string or number request id', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const response = await mcp(env, token, undefined, { jsonrpc: '2.0', id: { a: 1 }, method: 'tools/list' })
    expect(response.status).toBe(400)
    expect(((await response.json()) as Json).id).toBeNull()
  })
  it('keeps the cap when calls arrive while earlier ones are still inside startTask', async () => {
    const longCall = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'demo_long_task', arguments: { stepMs: 60_000 }, task: { ttl: 600_000 } } })
    for (let trial = 0; trial < 4; trial += 1) {
      const env = makeEnv()
      const token = await issueToken(env)
      const sessionId = await openSession(env, token)
      const storage = env.SESSION.storage(sessionId) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
      // Storage ops stay in order but each yields a macrotask, so a new request can start between any two of them.
      let queue: Promise<unknown> = Promise.resolve()
      for (const method of ['list', 'get', 'put', 'delete']) {
        const original = storage[method].bind(storage)
        storage[method] = (...args: unknown[]) => {
          const run = queue.then(() => new Promise(resolve => setTimeout(resolve, 0))).then(() => original(...args))
          queue = run.catch(() => undefined)
          return run
        }
      }
      const pending: Promise<Json>[] = []
      for (let i = 0; i < 10; i += 1) {
        pending.push(mcp(env, token, sessionId, longCall(100 + i)).then(rpcResult))
        await new Promise(resolve => setTimeout(resolve, i % 3))
      }
      const results = await Promise.all(pending)
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(results.filter(r => r.result?.task).length).toBe(5)
      expect([...env.SESSION.storage(sessionId).data.keys()].filter(k => k.startsWith('progress:'))).toHaveLength(5)
    }
  }, 20_000)

  it('frees the slot at once when the transport refuses the request, and takes none for a notification', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const taskCall = (id?: number) => JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method: 'tools/call', params: { name: 'demo_optional_task', arguments: {} } })
    const headers = (extra: Record<string, string>) => ({
      authorization: `Bearer ${token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
      'mcp-session-id': sessionId,
      ...extra,
    })
    for (let i = 0; i < 5; i += 1) {
      expect((await call(env, '/mcp', { method: 'POST', headers: headers({ 'content-type': 'text/plain' }), body: taskCall(10 + i) })).status).toBe(415)
      expect((await call(env, '/mcp', { method: 'POST', headers: headers({ 'mcp-protocol-version': '1999-01-01' }), body: taskCall(20 + i) })).status).toBe(400)
      expect((await call(env, '/mcp', { method: 'POST', headers: headers({}), body: taskCall() })).status).toBe(202)
    }
    const created = await callTool(env, token, sessionId, 'demo_long_task', 30, { arguments: { stepMs: 60_000 }, task: { ttl: 600_000 } })
    expect(created.result.task.taskId).toBeTruthy()
  })

  it('gives a long task a ttl that outlasts its run', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const created = await callTool(env, token, sessionId, 'demo_long_task', 3, { arguments: { steps: 20, stepMs: 60_000 }, task: { ttl: 3_600_000 } })
    const taskId = created.result.task.taskId
    for (let i = 0; i < 20; i += 1) {
      vi.setSystemTime(Date.now() + 60_000)
      await env.SESSION.instance(sessionId).alarm!()
    }
    const got = await rpcResult(await mcp(env, await issueToken(env), sessionId, { jsonrpc: '2.0', id: 4, method: 'tasks/get', params: { taskId } }))
    expect(got.result.status).toBe('completed')
  })
})

describe('idle expiry and session lifetime', () => {
  it('ends an open GET stream when the idle alarm deletes the session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const stream = await mcp(env, token, sessionId, undefined, 'GET')
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    const reader = stream.body!.getReader()

    vi.setSystemTime(Date.now() + 31 * 60_000)
    await env.SESSION.instance(sessionId).alarm!()
    // The stream ends instead of outliving its deleted session.
    for (;;) if ((await reader.read()).done) break
    expect(env.SESSION.storage(sessionId).data.size).toBe(0)
  })

  it('deletes a session two hours after it opened, however active', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const storage = env.SESSION.storage(sessionId)
    const opened = storage.data.get('openedAt') as number
    expect(typeof opened).toBe('number')

    // Active right up to the limit: lastSeen is fresh, so only the lifetime ends it.
    vi.setSystemTime(opened + 2 * 60 * 60_000)
    await storage.put('lastSeen', Date.now())
    await env.SESSION.instance(sessionId).alarm!()
    await flush()
    expect(storage.data.size).toBe(0)
    expect((await listTools(env, await issueToken(env), sessionId)).status).toBe(404)
  })

  it('refuses a request past the lifetime even before the alarm fires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await openSession(env, token)
    const storage = env.SESSION.storage(sessionId)
    vi.setSystemTime((storage.data.get('openedAt') as number) + 2 * 60 * 60_000 + 5000)
    expect((await listTools(env, await issueToken(env), sessionId)).status).toBe(404)
    expect(storage.data.size).toBe(0)
  })
})

describe('notified on /connect/complete', () => {
  const urlCapable = { ...INITIALIZE, params: { ...INITIALIZE.params, capabilities: { elicitation: { form: {}, url: {} } } } }
  async function open(env: ReturnType<typeof makeEnv>, token: string) {
    const opened = await mcp(env, token, undefined, urlCapable)
    const sessionId = opened.headers.get('mcp-session-id')!
    await opened.text()
    await mcp(env, token, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' })
    return sessionId
  }
  const complete = (env: ReturnType<typeof makeEnv>, sessionId: string) =>
    call(env, '/connect/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ elicitationId: 'e1', sessionId }) })

  it('is false when the client has no GET stream open, even though it declared URL elicitation', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await open(env, token)
    expect(await (await complete(env, sessionId)).json()).toMatchObject({ ok: true, notified: false })
  })

  it('is true, and the notification arrives, when the GET stream is open', async () => {
    const env = makeEnv()
    const token = await issueToken(env)
    const sessionId = await open(env, token)
    const stream = await mcp(env, token, sessionId, undefined, 'GET')
    const reader = stream.body!.getReader()
    expect(await (await complete(env, sessionId)).json()).toMatchObject({ ok: true, notified: true })

    const decoder = new TextDecoder()
    let seen = ''
    while (!seen.includes('notifications/elicitation/complete')) seen += decoder.decode((await reader.read()).value)
    expect(seen).toContain('"elicitationId":"e1"')
    await reader.cancel()
  })
})

describe('rate-limit keys', () => {
  it('keys IPv4 by address and IPv6 by its /56', () => {
    expect(clientKey('203.0.113.9')).toBe('203.0.113.9')
    expect(clientKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:0::/56')
    expect(clientKey('2001:0DB8:0001:02ff:ffff:0:0:2')).toBe('2001:db8:1:200::/56')
    expect(clientKey('2001:db8:1:2ab::1')).toBe(clientKey('2001:db8:1:2cd::9'))
    expect(clientKey('2001:db8:1:3ab::1')).not.toBe(clientKey('2001:db8:1:2ab::1'))
    expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0::/56')
    expect(clientKey('::1')).toBe('0:0:0:0::/56')
    expect(clientKey('::ffff:198.51.100.7')).toBe('198.51.100.7')
  })
})

describe('StorageTaskStore ttl', () => {
  it('does not serve a result once the task is past its ttl', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const store = new StorageTaskStore(new FakeStorage())
    const { taskId } = await store.createTask({ ttl: 1000 })
    await store.storeTaskResult(taskId, 'completed', { content: [] })
    await expect(store.getTaskResult(taskId)).resolves.toBeTruthy()

    vi.setSystemTime(Date.now() + 2000)
    await expect(store.getTaskResult(taskId)).rejects.toThrow(/not found/)
  })
})

import { DurableObject } from 'cloudflare:workers'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { UrlElicitationRequiredError, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { InMemoryTaskMessageQueue } from '@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { z } from 'zod'
import { StorageTaskStore, isTerminal } from './task-store.js'

/** Every flat field type a form elicitation schema can express. */
const DEMO_FORM_SCHEMA = {
  type: 'object',
  required: ['name', 'email', 'seats', 'plan'],
  properties: {
    name: { type: 'string', title: 'Full name', description: 'Plain single-line text' },
    email: { type: 'string', format: 'email', title: 'Email', description: 'Email format', default: 'demo@example.com' },
    seats: { type: 'integer', title: 'Seats', description: 'Integer with bounds', minimum: 1, maximum: 50, default: 3 },
    newsletter: { type: 'boolean', title: 'Newsletter', description: 'Boolean toggle', default: true },
    plan: {
      type: 'string',
      title: 'Plan',
      description: 'Single select (oneOf)',
      oneOf: [
        { const: 'starter', title: 'Starter' },
        { const: 'growth', title: 'Growth' },
        { const: 'enterprise', title: 'Enterprise' },
      ],
      default: 'growth',
    },
    regions: {
      type: 'array',
      title: 'Regions',
      description: 'Multi select (anyOf)',
      minItems: 1,
      maxItems: 3,
      items: {
        anyOf: [
          { const: 'eu', title: 'Europe' },
          { const: 'us', title: 'Americas' },
          { const: 'af', title: 'Africa' },
          { const: 'asia', title: 'Asia' },
        ],
      },
      default: ['eu'],
    },
    startDate: { type: 'string', format: 'date', title: 'Start date', description: 'Date only' },
    kickoff: { type: 'string', format: 'date-time', title: 'Kickoff', description: 'Date and time' },
  },
}

/** A session with no request for this long is deleted, so abandoned sessions do not keep storage forever. */
const IDLE_MS = 30 * 60_000
/** `lastSeen` is rewritten at most this often; the idle alarm re-checks, so it may fire up to this early. */
const TOUCH_EVERY_MS = 60_000

const jsonRpcError = (status, id, code, message) =>
  Response.json({ jsonrpc: '2.0', error: { code, message }, id: id ?? null }, { status })

const text = value => ({ content: [{ type: 'text', text: value }] })
const errorMessage = error => (error instanceof Error ? error.message : String(error))

/**
 * One Durable Object per MCP session (`idFromName(mcp-session-id)`).
 *
 * The DO replaces the local script's single Node process: it owns the McpServer,
 * the transport, the task store and the out-of-band authorization flag. The
 * object itself is evicted when idle, and the SDK transport keeps its
 * "initialized" state only in memory, so the raw `initialize` request is stored
 * (`initBody`) and replayed into the rebuilt transport on the next request.
 * `initBody` also marks that the session exists: a request for an id that never
 * initialized writes nothing. Task progress runs on `alarm()` because a
 * `setTimeout` loop dies with its isolate; the same single alarm also carries
 * the idle deadline that deletes the session's storage.
 */
export class SessionDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.server = null
    this.transport = null
    /** Memoized build, so concurrent first requests build (and replay) once. */
    this.ready = null
    /** Set while an initialize is in flight, so a concurrent second one is refused before `initBody` is written. */
    this.initializing = false
    this.lastTouch = 0
    // Built eagerly: `alarm()` runs on fresh instances too, where no request
    // has been served yet, and it needs the task store to advance progress.
    this.taskStore = new StorageTaskStore(ctx.storage)
  }

  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/__authorize') {
      const { elicitationId } = await request.json()
      return Response.json(await this.authorize(elicitationId))
    }

    let raw = ''
    let isInitialize = false
    let id = null
    if (request.method === 'POST') {
      raw = await request.clone().text()
      try {
        const parsed = JSON.parse(raw)
        isInitialize = isInitializeRequest(parsed)
        if (parsed && !Array.isArray(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number')) id = parsed.id
      } catch {
        // Not JSON: the transport answers with its own parse error.
      }
    }

    const initBody = await this.ctx.storage.get('initBody')
    if (isInitialize && (initBody !== undefined || this.initializing)) {
      return jsonRpcError(400, id, -32000, 'Bad Request: session already initialized')
    }
    // Same answer as the local server: an unknown (or deleted) session is 404, which tells the client to start a new one.
    if (!isInitialize && initBody === undefined) return jsonRpcError(404, id, -32001, 'Session not found')

    if (isInitialize) this.initializing = true
    let transport
    let response
    try {
      transport = await this.ensure(request.headers.get('x-demo-session-id'), request.headers.get('x-demo-origin'), initBody)
      response = await transport.handleRequest(request)
      if (isInitialize && response.ok) {
        await this.ctx.storage.put({ initBody: raw, origin: request.headers.get('x-demo-origin') ?? '' })
      }
    } catch (error) {
      console.warn(`session request failed: ${errorMessage(error)}`)
      return jsonRpcError(500, id, -32603, 'Internal error')
    } finally {
      if (isInitialize) this.initializing = false
    }
    // A DELETE (or any close) tore the session down while handling the request:
    // touching now would write `lastSeen` and arm an alarm into the emptied storage.
    if (this.transport === transport && (initBody !== undefined || (isInitialize && response.ok))) await this.touch()
    return response
  }

  async authorize(elicitationId) {
    if ((await this.ctx.storage.get('initBody')) === undefined) return { ok: false, notified: false }
    await this.ctx.storage.put('oobAuthorized', true)
    let notified = false
    // An evicted object has no live stream to notify; the page still reports ok.
    if (elicitationId && this.server) {
      try {
        await this.server.server.notification({
          method: 'notifications/elicitation/complete',
          params: { elicitationId },
        })
        notified = true
      } catch (error) {
        console.warn(`notifications/elicitation/complete failed: ${errorMessage(error)}`)
      }
    }
    return { ok: true, notified }
  }

  ensure(sessionId, origin, initBody) {
    this.ready ??= this.build(sessionId, origin, initBody).catch(error => {
      this.ready = this.transport = this.server = null
      throw error
    })
    return this.ready
  }

  async build(sessionId, origin, initBody) {
    if (!sessionId) throw new Error('missing x-demo-session-id')
    this.origin = origin || (await this.ctx.storage.get('origin')) || ''

    this.server = new McpServer(
      { name: 'dsh-mcp-apps-demo', version: '1.0.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          tasks: { requests: { tools: { call: {} } } },
        },
        taskStore: this.taskStore,
        taskMessageQueue: new InMemoryTaskMessageQueue(),
        // Ajv (the SDK default) compiles schemas with `new Function`, which the
        // Workers runtime forbids; this provider validates without codegen.
        jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      },
    )
    this.registerTools()

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      enableJsonResponse: false,
    })
    transport.onclose = () => this.teardown()
    this.transport = transport
    await this.server.connect(transport)

    if (initBody !== undefined) {
      // Rebuilt after eviction: replay the stored initialize so the transport
      // (and the server's view of the client's capabilities) is initialized again.
      const replay = await transport.handleRequest(new Request('https://session/mcp', {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: initBody,
      }))
      await replay.body?.cancel()
    }
    return transport
  }

  /** Session over (DELETE, idle expiry): drop memory, storage and the alarm. */
  teardown() {
    this.transport = this.server = this.ready = null
    this.ctx.storage.deleteAlarm().catch(error => console.warn(`deleteAlarm failed: ${errorMessage(error)}`))
    this.ctx.storage.deleteAll().catch(error => console.warn(`deleteAll failed: ${errorMessage(error)}`))
  }

  /** Records activity for the idle deadline; throttled so it is not a write per request. */
  async touch() {
    const now = Date.now()
    if (now - this.lastTouch < TOUCH_EVERY_MS) return
    this.lastTouch = now
    await this.ctx.storage.put('lastSeen', now)
    if (this.transport) await this.armAlarm()
  }

  registerTools() {
    const server = this.server
    const storage = this.ctx.storage

    server.registerTool('demo_form_elicit', {
      description: 'Ask the human for a form covering every flat field type (string, email, integer, boolean, oneOf, anyOf, date, date-time).',
      inputSchema: {},
    }, async () => {
      try {
        const result = await server.server.elicitInput({
          mode: 'form',
          message: 'Fill in the demo form',
          requestedSchema: DEMO_FORM_SCHEMA,
        })
        return text(JSON.stringify({ action: result.action, content: result.content ?? null }))
      } catch (error) {
        return text(`elicit-error: ${errorMessage(error)}`)
      }
    })

    server.registerTool('demo_url_elicit', {
      description: 'Ask the human to open the demo /connect page in a browser (in-band URL elicitation).',
      inputSchema: {},
    }, async (_args, extra) => {
      const elicitationId = `demo-url-${crypto.randomUUID()}`
      try {
        const result = await server.server.elicitInput({
          mode: 'url',
          message: 'Authorize the demo account in your browser, then come back.',
          elicitationId,
          url: `${this.origin}/connect?id=${encodeURIComponent(elicitationId)}&session=${encodeURIComponent(extra.sessionId ?? 'unknown')}`,
        })
        return text(`action=${result.action} elicitationId=${elicitationId}`)
      } catch (error) {
        return text(`elicit-error: ${errorMessage(error)}`)
      }
    })

    server.registerTool('demo_oob_auth', {
      description: 'Fails with -32042 (URL elicitation required) until the /connect page authorizes this session.',
      inputSchema: {},
    }, async (_args, extra) => {
      if (!(await storage.get('oobAuthorized'))) {
        const elicitationId = `demo-oob-${crypto.randomUUID()}`
        throw new UrlElicitationRequiredError([{
          mode: 'url',
          message: 'Authorize the demo account to continue',
          elicitationId,
          url: `${this.origin}/connect?id=${encodeURIComponent(elicitationId)}&session=${encodeURIComponent(extra.sessionId ?? 'unknown')}`,
        }])
      }
      return text('connected')
    })

    server.registerTool('reset_oob_auth', {
      description: 'Mark this session unauthorized again so demo_oob_auth returns -32042 once more.',
      inputSchema: {},
    }, async () => {
      await storage.put('oobAuthorized', false)
      return text('oob auth reset')
    })

    server.registerTool('expire_token', {
      description: 'Revoke the access token used for this request so the next request gets 401 and DSH re-fetches one.',
      inputSchema: {},
    }, async (_args, extra) => {
      const token = /^Bearer\s+(.+)$/i.exec(String(extra.requestInfo?.headers?.authorization ?? '').trim())?.[1]
      if (!token) return { ...text('no bearer token on this request; nothing revoked'), isError: true }
      const auth = this.env.AUTH.get(this.env.AUTH.idFromName('demo-auth'))
      const { revoked } = await (await auth.fetch('https://auth/__revoke', {
        method: 'POST',
        body: JSON.stringify({ token }),
        headers: { 'content-type': 'application/json' },
      })).json()
      return text(`revoked ${revoked} token(s); the next request will receive 401`)
    })

    server.experimental.tasks.registerToolTask('demo_long_task', {
      description: 'Long-running task (default 5 x 2500ms) that reports statusMessage and can be cancelled.',
      inputSchema: { steps: z.number().optional(), stepMs: z.number().optional() },
      execution: { taskSupport: 'required' },
    }, {
      createTask: async (args, extra) => {
        const steps = Math.min(50, Math.max(1, Math.trunc(args.steps ?? 5)))
        const stepMs = Math.min(60_000, Math.max(10, Math.trunc(args.stepMs ?? 2500)))
        const task = await extra.taskStore.createTask({ ttl: 10 * 60_000 })
        await this.startTask(task.taskId, {
          steps,
          stepMs,
          doneText: `Demo task complete: ${steps} step(s) of ${stepMs}ms`,
        })
        return { task }
      },
      getTask: async (_args, extra) => extra.taskStore.getTask(extra.taskId),
      getTaskResult: async (_args, extra) => extra.taskStore.getTaskResult(extra.taskId),
    })

    server.experimental.tasks.registerToolTask('demo_optional_task', {
      description: 'Task-optional tool (1 x 1500ms): a task when the host sends task augmentation, a plain call otherwise.',
      inputSchema: {},
      execution: { taskSupport: 'optional' },
    }, {
      createTask: async (_args, extra) => {
        const task = await extra.taskStore.createTask({ ttl: 60_000 })
        await this.startTask(task.taskId, { steps: 1, stepMs: 1500, doneText: 'Optional task finished' })
        return { task }
      },
      getTask: async (_args, extra) => extra.taskStore.getTask(extra.taskId),
      getTaskResult: async (_args, extra) => extra.taskStore.getTaskResult(extra.taskId),
    })
  }

  /** Records the plan for a task and arms the alarm that drives it. */
  async startTask(taskId, { steps, stepMs, doneText }) {
    await this.taskStore.updateTaskStatus(taskId, 'working', `Step 1/${steps}...`)
    await this.ctx.storage.put(`progress:${taskId}`, { steps, stepMs, doneText, step: 1, nextAt: Date.now() + stepMs })
    await this.armAlarm()
  }

  /** One alarm per object: the earliest pending task step, or the idle deadline. */
  async armAlarm() {
    const progress = await this.ctx.storage.list({ prefix: 'progress:' })
    const due = [...progress.values()].map(plan => plan.nextAt)
    const lastSeen = await this.ctx.storage.get('lastSeen')
    if (typeof lastSeen === 'number') due.push(lastSeen + IDLE_MS)
    if (due.length === 0) await this.ctx.storage.deleteAlarm()
    else await this.ctx.storage.setAlarm(Math.min(...due))
  }

  async alarm() {
    await this.taskStore.sweepExpired()
    const progress = await this.ctx.storage.list({ prefix: 'progress:' })
    let nextAt = Infinity
    for (const [key, plan] of progress) {
      const taskId = key.slice('progress:'.length)
      const task = await this.taskStore.getTask(taskId)
      if (!task || isTerminal(task.status)) {
        await this.ctx.storage.delete(key)
        continue
      }
      if (plan.step < plan.steps) {
        plan.step += 1
        await this.taskStore.updateTaskStatus(taskId, 'working', `Step ${plan.step}/${plan.steps}...`)
      } else {
        await this.taskStore.storeTaskResult(taskId, 'completed', { content: [{ type: 'text', text: plan.doneText }] })
        await this.ctx.storage.delete(key)
        continue
      }
      plan.nextAt = Date.now() + plan.stepMs
      await this.ctx.storage.put(key, plan)
      nextAt = Math.min(nextAt, plan.nextAt)
    }
    // Running tasks keep the session alive; otherwise it ends at the idle deadline.
    if (nextAt !== Infinity) return this.ctx.storage.setAlarm(nextAt)
    const lastSeen = await this.ctx.storage.get('lastSeen')
    if (typeof lastSeen !== 'number') return
    if (lastSeen + IDLE_MS <= Date.now()) this.teardown()
    else await this.ctx.storage.setAlarm(lastSeen + IDLE_MS)
  }
}

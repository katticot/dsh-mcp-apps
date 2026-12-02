import { DurableObject } from 'cloudflare:workers'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { UrlElicitationRequiredError, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { InMemoryTaskMessageQueue } from '@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js'
import { z } from 'zod'
import { StorageTaskStore, isTerminal } from './task-store.js'
import { revocationFor, verifyToken } from './token.js'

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
/** Running tasks one session may hold; bounds the alarm's per-firing work. */
const MAX_RUNNING_TASKS = 5
/** Task rows (any status) one session may hold until their ttl removes them. */
const MAX_STORED_TASKS = 50
/** Tools that create a task, so their calls are checked against the caps before they run. */
const TASK_TOOLS = new Set(['demo_long_task', 'demo_optional_task'])
/** How long an admitted task call holds its slot before startTask() records it. */
const RESERVATION_MS = 30_000
/** A session is deleted this long after it was opened, however active, so pinging cannot keep one alive forever. */
const MAX_LIFETIME_MS = 2 * 60 * 60_000
/** Shortest task step, so a task cannot make the alarm fire every few milliseconds. */
const MIN_STEP_MS = 250

const jsonRpcError = (status, id, code, message) =>
  Response.json({ jsonrpc: '2.0', error: { code, message }, id: id ?? null }, { status })

/** A JSON-RPC id worth echoing: a string or a number, otherwise null. */
const rpcId = message => (typeof message?.id === 'string' || typeof message?.id === 'number' ? message.id : null)

/** The initialize request reduced to what the replay after eviction needs. */
function replayableInitialize(message) {
  const { protocolVersion, capabilities, clientInfo } = message.params
  return JSON.stringify({
    jsonrpc: '2.0',
    id: rpcId(message) ?? 0,
    method: 'initialize',
    params: { protocolVersion, capabilities, clientInfo: { name: clientInfo.name, version: clientInfo.version } },
  })
}

/** The Accept header the transport requires on a POST; anything else is left to it (406). */
function acceptsStreamableHttp(request) {
  const accept = request.headers.get('accept') ?? ''
  return accept.includes('application/json') && accept.includes('text/event-stream')
}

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
    /**
     * Expiry times of task calls admitted but not yet recorded as `progress:` rows.
     * Counted with the stored rows and taken synchronously after the check, so
     * concurrent calls that interleave at storage awaits cannot all pass the cap.
     * startTask() consumes one; a call that never starts a task frees its slot when
     * the reservation expires. (The transport answers before the tool handler runs,
     * so the request's own lifetime cannot release it.)
     */
    this.reservations = []
    this.lastTouch = 0
    // Built eagerly: `alarm()` runs on fresh instances too, where no request
    // has been served yet, and it needs the task store to advance progress.
    this.taskStore = new StorageTaskStore(ctx.storage)
    // A task that reaches a terminal status (completed, failed, cancelled) frees its running slot at once.
    for (const method of ['updateTaskStatus', 'storeTaskResult']) {
      const original = this.taskStore[method].bind(this.taskStore)
      this.taskStore[method] = async (taskId, status, ...rest) => {
        await original(taskId, status, ...rest)
        if (isTerminal(status)) await ctx.storage.delete(`progress:${taskId}`)
      }
    }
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
    let parsed
    if (request.method === 'POST') {
      raw = await request.clone().text()
      try {
        parsed = JSON.parse(raw)
        isInitialize = isInitializeRequest(parsed)
        if (parsed && !Array.isArray(parsed)) id = rpcId(parsed)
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
    // The lifetime holds even when a request arrives before the alarm that enforces it has fired.
    if (!isInitialize) {
      const openedAt = await this.ctx.storage.get('openedAt')
      if (typeof openedAt === 'number' && openedAt + MAX_LIFETIME_MS <= Date.now()) {
        await this.expire()
        return jsonRpcError(404, id, -32001, 'Session not found')
      }
    }

    // Checked here rather than in createTask: the SDK turns an error thrown there into an opaque -32602.
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    // Only calls that will create a task take a slot: a task-augmented call, or demo_optional_task
    // (a plain call to it is polled as a task). A notification (no id) creates nothing. The transport's
    // own Accept check comes first; a request it refuses for another reason frees its slots below.
    const taskCalls = messages.filter(message =>
      message?.method === 'tools/call' &&
      'id' in message &&
      TASK_TOOLS.has(message.params?.name) &&
      (message.params.task !== undefined || message.params.name === 'demo_optional_task'))
    let reserved = 0
    if (taskCalls.length > 0 && acceptsStreamableHttp(request)) {
      const full = await this.reserveTaskSlots(taskCalls.length)
      if (full) {
        // A batch is refused whole, with one error per request, so no request in it goes unanswered.
        const refuse = message => ({ jsonrpc: '2.0', id: rpcId(message), error: { code: -32000, message: full } })
        if (!Array.isArray(parsed)) return Response.json(refuse(parsed))
        return Response.json(parsed.filter(message => message && 'id' in message).map(refuse))
      }
      reserved = taskCalls.length
    }

    if (isInitialize) this.initializing = true
    let transport
    let response
    try {
      transport = await this.ensure(request.headers.get('x-demo-session-id'), request.headers.get('x-demo-origin'), initBody)
      response = await transport.handleRequest(request)
      // Refused by the transport (content type, protocol version, schema): no handler runs, so no task starts.
      if (!response.ok) this.releaseTaskSlots(reserved)
      if (isInitialize && response.ok) {
        // Only what the replay needs is kept, so an oversized clientInfo is not stored for 30 minutes.
        await this.ctx.storage.put({
          initBody: replayableInitialize(parsed),
          origin: request.headers.get('x-demo-origin') ?? '',
          openedAt: Date.now(),
        })
      }
    } catch (error) {
      this.releaseTaskSlots(reserved)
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
    // The transport drops a notification silently when no GET stream is open, so only
    // count it as delivered when one is. An evicted object has no stream at all.
    if (elicitationId && this.server && this.hasOpenStream()) {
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

  /** Whether the client holds the standalone GET (SSE) stream, the only path for an unsolicited notification. */
  hasOpenStream() {
    // SDK internal (WebStandardStreamableHTTPServerTransport); no public accessor exists.
    return this.transport?._streamMapping?.get(this.transport._standaloneSseStreamId) !== undefined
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
    transport.onclose = () => {
      // expire() tears down before closing; only a client-side close (DELETE) still needs it.
      if (this.transport === transport) void this.teardown()
    }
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
    return Promise.all([
      this.ctx.storage.deleteAlarm().catch(error => console.warn(`deleteAlarm failed: ${errorMessage(error)}`)),
      this.ctx.storage.deleteAll().catch(error => console.warn(`deleteAll failed: ${errorMessage(error)}`)),
    ])
  }

  /** Idle expiry: close the live transport too, so an open SSE stream does not outlive its session. */
  async expire() {
    const transport = this.transport
    await this.teardown()
    if (transport) await transport.close().catch(error => console.warn(`transport close failed: ${errorMessage(error)}`))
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
      const claims = token ? await verifyToken(this.env, token) : undefined
      if (!claims) return { ...text('no valid bearer token on this request; nothing revoked'), isError: true }
      const { revoked } = await (await revocationFor(this.env, claims.jti).fetch('https://auth/__revoke', {
        method: 'POST',
        body: JSON.stringify({ exp: claims.exp }),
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
        await this.assertTaskCapacity()
        const steps = Math.min(50, Math.max(1, Math.trunc(args.steps ?? 5)))
        const stepMs = Math.min(60_000, Math.max(MIN_STEP_MS, Math.trunc(args.stepMs ?? 2500)))
        // The ttl outlasts the run, so a long task can still be read when it finishes.
        const task = await extra.taskStore.createTask({ ttl: Math.max(10 * 60_000, steps * stepMs + 10 * 60_000) })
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
        await this.assertTaskCapacity()
        const task = await extra.taskStore.createTask({ ttl: 60_000 })
        await this.startTask(task.taskId, { steps: 1, stepMs: 1500, doneText: 'Optional task finished' })
        return { task }
      },
      getTask: async (_args, extra) => extra.taskStore.getTask(extra.taskId),
      getTaskResult: async (_args, extra) => extra.taskStore.getTaskResult(extra.taskId),
    })
  }

  /**
   * Reserves `count` task slots, or returns why the session cannot take them.
   * Both storage reads happen first; the check and the reservation then run with
   * no await between them, so interleaved calls cannot all see the same free slot.
   */
  async reserveTaskSlots(count) {
    // Rows past their ttl must not count against the cap; the alarm alone may not sweep them for hours.
    await this.taskStore.sweepExpired()
    const [running, stored] = await Promise.all([
      this.ctx.storage.list({ prefix: 'progress:', limit: MAX_RUNNING_TASKS }),
      this.ctx.storage.list({ prefix: 'task:', limit: MAX_STORED_TASKS }),
    ])
    const pending = this.pendingTasks()
    if (running.size + pending + count > MAX_RUNNING_TASKS) {
      return `this session already runs ${MAX_RUNNING_TASKS} tasks; wait for one to finish or cancel one`
    }
    if (stored.size + pending + count > MAX_STORED_TASKS) {
      return `this session already holds ${MAX_STORED_TASKS} tasks; they are removed when their ttl ends`
    }
    const expiresAt = Date.now() + RESERVATION_MS
    for (let i = 0; i < count; i += 1) this.reservations.push(expiresAt)
    return undefined
  }

  /** Frees slots reserved by a request whose calls will never start a task. */
  releaseTaskSlots(count) {
    if (count > 0) this.reservations.splice(-count, count)
  }

  /** Live reservations (expired ones are dropped). */
  pendingTasks() {
    const now = Date.now()
    this.reservations = this.reservations.filter(expiresAt => expiresAt > now)
    return this.reservations.length
  }

  /** Backstop for the check in fetch(); this call's own reservation is already counted there. */
  async assertTaskCapacity() {
    const running = await this.ctx.storage.list({ prefix: 'progress:', limit: MAX_RUNNING_TASKS })
    if (running.size >= MAX_RUNNING_TASKS) throw new Error(`this session already runs ${MAX_RUNNING_TASKS} tasks`)
  }

  /** Records the plan for a task and arms the alarm that drives it. */
  async startTask(taskId, { steps, stepMs, doneText }) {
    await this.taskStore.updateTaskStatus(taskId, 'working', `Step 1/${steps}...`)
    await this.ctx.storage.put(`progress:${taskId}`, { steps, stepMs, doneText, step: 1, nextAt: Date.now() + stepMs })
    // Released only once the progress row exists, so the slot is never uncounted in between.
    this.reservations.shift()
    await this.armAlarm()
  }

  /** One alarm per object: the earliest pending task step, or the idle deadline. */
  async armAlarm() {
    const progress = await this.ctx.storage.list({ prefix: 'progress:' })
    const due = [...progress.values()].map(plan => plan.nextAt)
    const lastSeen = await this.ctx.storage.get('lastSeen')
    if (typeof lastSeen === 'number') due.push(lastSeen + IDLE_MS)
    const openedAt = await this.ctx.storage.get('openedAt')
    if (typeof openedAt === 'number') due.push(openedAt + MAX_LIFETIME_MS)
    if (due.length === 0) await this.ctx.storage.deleteAlarm()
    else await this.ctx.storage.setAlarm(Math.min(...due))
  }

  async alarm() {
    // An object without initBody is not a live session (e.g. left from an older version): clear it.
    if ((await this.ctx.storage.get('initBody')) === undefined) {
      if (this.transport) return this.expire()
      return this.teardown()
    }
    const openedAt = await this.ctx.storage.get('openedAt')
    if (typeof openedAt === 'number' && openedAt + MAX_LIFETIME_MS <= Date.now()) return this.expire()
    await this.taskStore.sweepExpired()
    const progress = await this.ctx.storage.list({ prefix: 'progress:' })
    let nextAt = Infinity
    const now = Date.now()
    for (const [key, plan] of progress) {
      // The alarm is shared (other tasks, the idle deadline); only advance a task whose step is due.
      if (plan.nextAt > now) {
        nextAt = Math.min(nextAt, plan.nextAt)
        continue
      }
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
    // Running tasks keep the session alive (up to its lifetime); otherwise it ends at the idle deadline.
    const lifetimeEnd = typeof openedAt === 'number' ? openedAt + MAX_LIFETIME_MS : Infinity
    if (nextAt !== Infinity) return this.ctx.storage.setAlarm(Math.min(nextAt, lifetimeEnd))
    const lastSeen = await this.ctx.storage.get('lastSeen')
    if (typeof lastSeen !== 'number') return
    if (lastSeen + IDLE_MS <= Date.now()) await this.expire()
    else await this.ctx.storage.setAlarm(Math.min(lastSeen + IDLE_MS, lifetimeEnd))
  }
}

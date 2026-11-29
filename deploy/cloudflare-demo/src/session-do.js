import { DurableObject } from 'cloudflare:workers'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { UrlElicitationRequiredError } from '@modelcontextprotocol/sdk/types.js'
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

const text = value => ({ content: [{ type: 'text', text: value }] })
const errorMessage = error => (error instanceof Error ? error.message : String(error))

/**
 * One Durable Object per MCP session (`idFromName(mcp-session-id)`).
 *
 * The DO is what replaces the local script's single Node process: it owns the
 * McpServer, the transport, the token-consuming task store and the out-of-band
 * authorization flag, so all requests for a session hit the same instance and
 * survive isolate eviction. Task progress runs on `alarm()` because a
 * `setTimeout` loop dies with its isolate.
 */
export class SessionDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.server = null
    this.transport = null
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
    const sessionId = request.headers.get('x-demo-session-id')
    await this.ensure(sessionId, request.headers.get('x-demo-origin'))
    // The transport sets its own mcp-session-id header on initialize and
    // validates it on every later request.
    return this.transport.handleRequest(request)
  }

  async authorize(elicitationId) {
    await this.ctx.storage.put('oobAuthorized', true)
    let notified = false
    if (elicitationId) {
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

  async ensure(sessionId, origin) {
    if (this.transport) return
    if (!sessionId) throw new Error('missing x-demo-session-id')
    this.origin = origin || (await this.ctx.storage.get('origin')) || ''
    if (origin) await this.ctx.storage.put('origin', origin)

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

    this.transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      enableJsonResponse: false,
    })
    this.transport.onclose = () => {
      this.transport = null
      this.server = null
    }
    await this.server.connect(this.transport)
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
      description: 'Revoke every issued access token so the next request gets 401 and DSH re-fetches one.',
      inputSchema: {},
    }, async () => {
      const auth = this.env.AUTH.get(this.env.AUTH.idFromName('demo-auth'))
      const { revoked } = await (await auth.fetch('https://auth/__revoke', { method: 'POST' })).json()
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

  /** One alarm per object, so it is set to the earliest pending step. */
  async armAlarm() {
    const progress = await this.ctx.storage.list({ prefix: 'progress:' })
    const due = [...progress.values()].map(plan => plan.nextAt)
    if (due.length === 0) await this.ctx.storage.deleteAlarm()
    else await this.ctx.storage.setAlarm(Math.min(...due))
  }

  async alarm() {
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
    if (nextAt !== Infinity) await this.ctx.storage.setAlarm(nextAt)
  }
}

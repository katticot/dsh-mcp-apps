#!/usr/bin/env node
/**
 * All-in-one local demo MCP server for dsh-mcp-apps manual testing.
 *
 * One process, zero extra dependencies, covering all three phases end-to-end:
 *   Phase 3 - OAuth `client_credentials`: metadata, /token, bearer gate, revoke
 *   Phase 1 - form + URL elicitation, including the -32042 out-of-band flow
 *   Phase 2 - task-augmented tools with live statusMessage and cancellation
 *
 * Run: node scripts/demo-all-in-one-server.mjs
 * Env: PORT (default 4321), CLIENT_ID, CLIENT_SECRET
 */
import { createServer } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { UrlElicitationRequiredError, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { InMemoryTaskMessageQueue, InMemoryTaskStore } from '@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'

const DEFAULT_PORT = 4321
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_CLIENT_ID = 'demo-client'
const DEFAULT_CLIENT_SECRET = 'demo-secret'
const TOKEN_TTL_SECONDS = 300
const MAX_BODY_BYTES = 1024 * 1024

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function text(value) {
  return { content: [{ type: 'text', text: value }] }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Drives a demo task's progress. Returns as soon as the task is no longer
 * `working`, so a cancelled task stops on its next tick.
 */
async function runDemoTask(taskStore, taskId, { steps, stepMs, doneText }) {
  for (let step = 1; step <= steps; step++) {
    const current = await taskStore.getTask(taskId)
    if (!current || current.status !== 'working') return
    await taskStore.updateTaskStatus(taskId, 'working', `Step ${step}/${steps}...`)
    await sleep(stepMs)
  }
  const current = await taskStore.getTask(taskId)
  if (!current || current.status !== 'working') return
  await taskStore.storeTaskResult(taskId, 'completed', {
    content: [{ type: 'text', text: doneText }],
  })
}

export async function startDemoServer(options = {}) {
  const host = options.host ?? DEFAULT_HOST
  const clientId = options.clientId ?? DEFAULT_CLIENT_ID
  const clientSecret = options.clientSecret ?? DEFAULT_CLIENT_SECRET
  const port = options.port ?? DEFAULT_PORT

  /** `access_token` -> absolute expiry (epoch ms). */
  const tokens = new Map()
  /** `mcp-session-id` -> { server, transport, oobAuthorized }. */
  const sessions = new Map()
  const taskStore = new InMemoryTaskStore()
  let origin = ''

  function revokeAllTokens() {
    const count = tokens.size
    tokens.clear()
    return count
  }

  function sendJson(res, status, body, headers = {}) {
    res.writeHead(status, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...headers,
    }).end(JSON.stringify(body))
  }

  function sendJsonRpcError(res, status, id, code, message) {
    sendJson(res, status, { jsonrpc: '2.0', error: { code, message }, id: id ?? null })
  }

  function unauthorized(res) {
    sendJson(
      res,
      401,
      { error: 'invalid_token' },
      { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
    )
  }

  function methodNotAllowed(res, allow) {
    sendJson(res, 405, { error: 'method_not_allowed' }, { allow })
  }

  function readBody(req, limit = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', chunk => {
        size += chunk.length
        if (size > limit) {
          reject(new Error('request body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  function parseBasicAuth(header) {
    if (typeof header !== 'string') return undefined
    const space = header.indexOf(' ')
    if (space < 0 || header.slice(0, space).toLowerCase() !== 'basic') return undefined
    const decoded = Buffer.from(header.slice(space + 1), 'base64').toString('utf8')
    const separator = decoded.indexOf(':')
    if (separator < 0) return undefined
    return { clientId: decoded.slice(0, separator), clientSecret: decoded.slice(separator + 1) }
  }

  function isAuthorized(req) {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    const token = match?.[1]
    if (!token) return false
    const expiresAt = tokens.get(token)
    if (expiresAt === undefined) return false
    if (Date.now() >= expiresAt) {
      tokens.delete(token)
      return false
    }
    return true
  }

  function sessionFor(extra) {
    const session = sessions.get(extra.sessionId)
    if (!session) throw new Error('No stateful MCP session for this call')
    return session
  }

  function connectUrl(elicitationId, sessionId) {
    return `${origin}/connect?id=${encodeURIComponent(elicitationId)}&session=${encodeURIComponent(sessionId)}`
  }

  function createMcpServer() {
    const server = new McpServer(
      { name: 'dsh-mcp-apps-demo', version: '1.0.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          tasks: { requests: { tools: { call: {} } } },
        },
        taskStore,
        taskMessageQueue: new InMemoryTaskMessageQueue(),
      },
    )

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
      const elicitationId = `demo-url-${randomUUID()}`
      try {
        const result = await server.server.elicitInput({
          mode: 'url',
          message: 'Authorize the demo account in your browser, then come back.',
          elicitationId,
          url: connectUrl(elicitationId, extra.sessionId ?? 'unknown'),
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
      const session = sessionFor(extra)
      if (!session.oobAuthorized) {
        const elicitationId = `demo-oob-${randomUUID()}`
        throw new UrlElicitationRequiredError([{
          mode: 'url',
          message: 'Authorize the demo account to continue',
          elicitationId,
          url: connectUrl(elicitationId, extra.sessionId ?? 'unknown'),
        }])
      }
      return text('connected')
    })

    server.registerTool('reset_oob_auth', {
      description: 'Mark this session unauthorized again so demo_oob_auth returns -32042 once more.',
      inputSchema: {},
    }, async (_args, extra) => {
      sessionFor(extra).oobAuthorized = false
      return text('oob auth reset')
    })

    server.registerTool('expire_token', {
      description: 'Revoke every issued access token so the next request gets 401 and DSH re-fetches one.',
      inputSchema: {},
    }, async () => {
      const count = revokeAllTokens()
      return text(`revoked ${count} token(s); the next request will receive 401`)
    })

    server.experimental.tasks.registerToolTask('demo_long_task', {
      description: 'Long-running task (default 5 x 2500ms) that reports statusMessage and can be cancelled.',
      inputSchema: {
        steps: z.number().optional(),
        stepMs: z.number().optional(),
      },
      execution: { taskSupport: 'required' },
    }, {
      createTask: async (args, extra) => {
        const steps = Math.min(50, Math.max(1, Math.trunc(args.steps ?? 5)))
        const stepMs = Math.min(60_000, Math.max(10, Math.trunc(args.stepMs ?? 2500)))
        const task = await extra.taskStore.createTask({ ttl: 10 * 60_000 })
        void runDemoTask(taskStore, task.taskId, {
          steps,
          stepMs,
          doneText: `Demo task complete: ${steps} step(s) of ${stepMs}ms`,
        }).catch(error => {
          console.error(`demo_long_task ${task.taskId} failed:`, error)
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
        void runDemoTask(taskStore, task.taskId, {
          steps: 1,
          stepMs: 1500,
          doneText: 'Optional task finished',
        }).catch(error => {
          console.error(`demo_optional_task ${task.taskId} failed:`, error)
        })
        return { task }
      },
      getTask: async (_args, extra) => extra.taskStore.getTask(extra.taskId),
      getTaskResult: async (_args, extra) => extra.taskStore.getTaskResult(extra.taskId),
    })

    return server
  }

  async function handleToken(req, res) {
    const body = await readBody(req)
    const params = new URLSearchParams(body)
    const credentials = parseBasicAuth(req.headers.authorization)
    if (!credentials || credentials.clientId !== clientId || credentials.clientSecret !== clientSecret) {
      return sendJson(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="demo"' })
    }
    if (params.get('grant_type') !== 'client_credentials') {
      return sendJson(res, 400, { error: 'unsupported_grant_type' })
    }
    const accessToken = randomBytes(32).toString('base64url')
    tokens.set(accessToken, Date.now() + TOKEN_TTL_SECONDS * 1000)
    sendJson(res, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: TOKEN_TTL_SECONDS })
  }

  async function handleMcpPost(req, res) {
    const raw = await readBody(req)
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return sendJsonRpcError(res, 400, null, -32700, 'Parse error')
    }

    const sessionId = req.headers['mcp-session-id']
    if (typeof sessionId === 'string') {
      const session = sessions.get(sessionId)
      if (!session) return sendJsonRpcError(res, 404, parsed?.id, -32001, 'Session not found')
      return session.transport.handleRequest(req, res, parsed)
    }
    if (!isInitializeRequest(parsed)) {
      return sendJsonRpcError(res, 400, parsed?.id, -32000, 'Bad Request: No valid session ID provided')
    }

    const server = createMcpServer()
    const session = { server, transport: undefined, oobAuthorized: false }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => { sessions.set(id, session) },
    })
    session.transport = transport
    transport.onclose = () => {
      const id = transport.sessionId
      if (id) sessions.delete(id)
      void server.close().catch(() => {})
    }
    await server.connect(transport)
    await transport.handleRequest(req, res, parsed)
  }

  async function handleMcpSessionRequest(req, res) {
    const sessionId = req.headers['mcp-session-id']
    const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined
    if (!session) return sendJsonRpcError(res, 400, null, -32000, 'Bad Request: No valid session ID provided')
    await session.transport.handleRequest(req, res)
  }

  async function handleConnectComplete(req, res) {
    const raw = await readBody(req, 64 * 1024)
    const contentType = String(req.headers['content-type'] ?? '')
    let elicitationId = ''
    let sessionId = ''
    if (contentType.includes('application/json')) {
      let parsed = {}
      try {
        parsed = raw ? JSON.parse(raw) : {}
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid_json' })
      }
      elicitationId = String(parsed.elicitationId ?? parsed.id ?? '')
      sessionId = String(parsed.sessionId ?? parsed.session ?? '')
    } else {
      const params = new URLSearchParams(raw)
      elicitationId = params.get('elicitationId') ?? params.get('id') ?? ''
      sessionId = params.get('sessionId') ?? params.get('session') ?? ''
    }

    const session = sessions.get(sessionId)
    if (!session) return sendJson(res, 404, { ok: false, error: 'unknown or expired session' })

    session.oobAuthorized = true
    let notified = false
    if (elicitationId) {
      try {
        await session.server.server.notification({
          method: 'notifications/elicitation/complete',
          params: { elicitationId },
        })
        notified = true
      } catch (error) {
        // No GET SSE stream open, or the client did not advertise URL support.
        console.warn(`notifications/elicitation/complete failed: ${errorMessage(error)}`)
      }
    }
    sendJson(res, 200, { ok: true, sessionId, elicitationId, notified })
  }

  async function handleHttp(req, res) {
    const url = new URL(req.url ?? '/', origin || `http://${host}`)
    const path = url.pathname

    if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      return sendJson(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] })
    }

    if (path === '/.well-known/oauth-authorization-server') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      return sendJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['client_credentials'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      })
    }

    if (path === '/token') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      return handleToken(req, res)
    }

    if (path === '/admin/revoke-tokens') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      return sendJson(res, 200, { revoked: revokeAllTokens() })
    }

    if (path === '/connect') {
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const elicitationId = url.searchParams.get('id') ?? ''
      const sessionId = url.searchParams.get('session') ?? ''
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(connectPage(elicitationId, sessionId))
      return
    }

    if (path === '/connect/complete') {
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      return handleConnectComplete(req, res)
    }

    if (path === '/mcp') {
      if (!isAuthorized(req)) return unauthorized(res)
      if (req.method === 'POST') return handleMcpPost(req, res)
      if (req.method === 'GET' || req.method === 'DELETE') return handleMcpSessionRequest(req, res)
      return methodNotAllowed(res, 'POST, GET, DELETE')
    }

    sendJson(res, 404, { error: 'not_found' })
  }

  const httpServer = createServer((req, res) => {
    void handleHttp(req, res).catch(error => {
      console.error(`request failed: ${req.method} ${req.url}:`, error)
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' })
      else res.end()
    })
  })

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(port, host, resolve)
  })
  const address = httpServer.address()
  const actualPort = typeof address === 'object' && address !== null ? address.port : port
  origin = `http://${host}:${actualPort}`

  async function close() {
    for (const session of sessions.values()) {
      try {
        await session.transport.close()
      } catch {
        // Already closed.
      }
    }
    sessions.clear()
    tokens.clear()
    taskStore.cleanup()
    httpServer.closeAllConnections?.()
    await new Promise(resolve => httpServer.close(() => resolve()))
  }

  return { url: origin, port: actualPort, clientId, clientSecret, close }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character])
}

function connectPage(elicitationId, sessionId) {
  const id = escapeHtml(elicitationId)
  const session = escapeHtml(sessionId)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize demo account</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: #0b1020; color: #e7ecff; }
  main { width: min(30rem, 90vw); padding: 2rem; border-radius: 1rem; background: #151c33; box-shadow: 0 1rem 3rem rgba(0,0,0,.45); }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { color: #aab4d4; margin: 0 0 1.25rem; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: .35rem 1rem; font-size: .8rem; margin: 0 0 1.5rem; }
  dt { color: #7d89ad; }
  dd { margin: 0; word-break: break-all; }
  button { width: 100%; padding: .75rem 1rem; border: 0; border-radius: .5rem; background: #5b8cff; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  button:hover { background: #719cff; }
</style>
</head>
<body>
<main>
  <h1>Authorize demo account</h1>
  <p>This page completes the dsh-mcp-apps demo server's out-of-band URL elicitation.</p>
  <dl>
    <dt>elicitationId</dt><dd><code>${id}</code></dd>
    <dt>session</dt><dd><code>${session}</code></dd>
  </dl>
  <form method="post" action="/connect/complete">
    <input type="hidden" name="elicitationId" value="${id}">
    <input type="hidden" name="sessionId" value="${session}">
    <button type="submit">Authorize Demo Account</button>
  </form>
</main>
</body>
</html>
`
}

function printBanner({ url, clientId, clientSecret }) {
  const mcpUrl = `${url}/mcp`
  console.log(`
dsh-mcp-apps all-in-one demo server
  MCP endpoint      ${mcpUrl}
  OAuth issuer      ${url}
  Client id/secret  ${clientId} / ${clientSecret}
  Tokens            opaque, 300s TTL, revoked by expire_token or POST /admin/revoke-tokens

Add this to your DSH config:

  servers:
    demo-all-in-one:
      transport: streamable-http
      url: '${mcpUrl}'
      elicitation: all
      enableTasks: true
      oauth:
        grantType: client_credentials
        clientId: '${clientId}'
        clientSecret: '${clientSecret}'

Quick tests:
  demo_form_elicit     form overlay with string, email, integer, boolean, oneOf, anyOf, date, date-time
  demo_url_elicit      URL overlay; click "Authorize Demo Account" to close it and return accept
  demo_oob_auth        -32042 URL-required error; authorize at ${url}/connect, then Retry
  reset_oob_auth       make demo_oob_auth fail with -32042 again
  expire_token         revoke all tokens; the next call gets 401 and DSH re-fetches one
  demo_long_task       5 x 2500ms task with live statusMessage; Cancel works in McpAppsStatusSection
  demo_optional_task   1 x 1500ms optional-task routing

Press Ctrl+C to stop.
`)
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const port = process.env.PORT ? Number(process.env.PORT) : DEFAULT_PORT
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid PORT: ${process.env.PORT}`)
    process.exit(1)
  }
  const server = await startDemoServer({
    port,
    clientId: process.env.CLIENT_ID || DEFAULT_CLIENT_ID,
    clientSecret: process.env.CLIENT_SECRET || DEFAULT_CLIENT_SECRET,
  })
  printBanner(server)
  const shutdown = () => {
    console.log('\nShutting down...')
    void server.close().then(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

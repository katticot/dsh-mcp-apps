/**
 * Cloudflare Worker port of scripts/demo-all-in-one-server.mjs.
 *
 * Same three 0.2.7 demos as the local server — OAuth `client_credentials`,
 * form/URL/-32042 elicitation, and task-augmented tools — but the state that the
 * Node script kept in module scope now lives in Durable Objects:
 *
 *   AUTH     one instance per token id (`revoked:<jti>`), holding only whether that
 *            token was revoked; every /mcp request asks its token's instance, and
 *            only a revoked one stores anything. Tokens are stateless HMAC-signed
 *            values (token.js)
 *   SESSION  one instance per `mcp-session-id`: McpServer + transport, the
 *            out-of-band authorization flag, and storage-backed task progress
 *
 * Run locally: npx wrangler dev --port 8787   (then point DSH at http://127.0.0.1:8787/mcp)
 * Deploy:      npx wrangler secret put TOKEN_SECRET, then npx wrangler deploy
 *
 * Env: TOKEN_SECRET signs access tokens (token.js; a public fallback is used, with a
 *      warning, when it is unset). CLIENT_ID / CLIENT_SECRET (default demo-client /
 *      demo-secret — demo only). RATE_LIMITER (wrangler.jsonc binding, optional):
 *      per-IP limit on /token and on opening a session.
 * Unlike the local server there is no POST /admin/revoke-tokens: with public
 * credentials it would let any visitor revoke everyone's token.
 */
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { AuthDO } from './auth-do.js'
import { SessionDO } from './session-do.js'
import { TOKEN_TTL_SECONDS, issueToken, revocationFor, verifyToken } from './token.js'

export { AuthDO, SessionDO }

const DEFAULT_CLIENT_ID = 'demo-client'
const DEFAULT_CLIENT_SECRET = 'demo-secret'
const MAX_BODY_BYTES = 1024 * 1024
/** An initialize request larger than this is refused; real clients send well under 1 KiB. */
const MAX_INITIALIZE_BYTES = 8 * 1024
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const sendJson = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  })

const sendJsonRpcError = (status, id, code, message) =>
  sendJson(status, { jsonrpc: '2.0', error: { code, message }, id: id ?? null })

const unauthorized = origin =>
  sendJson(401, { error: 'invalid_token' }, {
    'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
  })

const methodNotAllowed = allow => sendJson(405, { error: 'method_not_allowed' }, { allow })

function parseBasicAuth(header) {
  if (typeof header !== 'string') return undefined
  const match = /^Basic\s+(.+)$/i.exec(header.trim())
  if (!match) return undefined
  let decoded
  try {
    decoded = atob(match[1])
  } catch {
    return undefined
  }
  const separator = decoded.indexOf(':')
  if (separator < 0) return undefined
  return { clientId: decoded.slice(0, separator), clientSecret: decoded.slice(separator + 1) }
}

function parseBearer(header) {
  if (typeof header !== 'string') return undefined
  return /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]
}

class BodyTooLarge extends Error {}

/** Reads the body as text, stopping as soon as MAX_BODY_BYTES is passed (chunked bodies included). */
async function readCapped(request) {
  if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) throw new BodyTooLarge('request body too large')
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let raw = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel()
      throw new BodyTooLarge('request body too large')
    }
    raw += decoder.decode(value, { stream: true })
  }
  return raw + decoder.decode()
}

/** Compares SHA-256 digests in constant time, so timing reveals neither length nor prefix. */
async function digestEqual(a, b) {
  const encoder = new TextEncoder()
  const [x, y] = await Promise.all([a, b].map(value => crypto.subtle.digest('SHA-256', encoder.encode(value))))
  const left = new Uint8Array(x)
  const right = new Uint8Array(y)
  let diff = 0
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i]
  return diff === 0
}

/** True when the request carries the configured client credentials (HTTP Basic). */
async function hasClientCredentials(request, env) {
  const credentials = parseBasicAuth(request.headers.get('authorization')) ?? { clientId: '', clientSecret: '' }
  // Both fields are always compared, so a wrong id and a wrong secret take the same time.
  const [idOk, secretOk] = await Promise.all([
    digestEqual(credentials.clientId, env.CLIENT_ID || DEFAULT_CLIENT_ID),
    digestEqual(credentials.clientSecret, env.CLIENT_SECRET || DEFAULT_CLIENT_SECRET),
  ])
  return idOk && secretOk
}

/**
 * Optional per-IP limit (the `RATE_LIMITER` binding in wrangler.jsonc) on the
 * calls that cost the operator something: minting a token, opening a session, and
 * `/connect/complete` (unauthenticated, and it addresses a session Durable Object).
 */
async function rateLimited(request, env, action) {
  if (!env.RATE_LIMITER) return false
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
  const { success } = await env.RATE_LIMITER.limit({ key: `${action}:${clientKey(ip)}` })
  return !success
}

/** IPv4 as is; IPv6 by its /56 prefix, the block an ISP usually delegates to one customer. */
export function clientKey(ip) {
  if (!ip.includes(':')) return ip
  // IPv4-mapped IPv6 (::ffff:1.2.3.4) is an IPv4 client.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return mapped[1]
  const [head, tail = ''] = ip.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  const prefix = groups.slice(0, 4).map(group => parseInt(group, 16) || 0)
  prefix[3] &= 0xff00
  return `${prefix.map(group => group.toString(16)).join(':')}::/56`
}

const tooManyRequests = () => sendJson(429, { error: 'rate_limited' }, { 'retry-after': '60' })

const basicChallenge = () => sendJson(401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic realm="demo"' })

/** Headers copied onto a request forwarded to a Durable Object (the body is re-sent, so its framing headers are not). */
function forwardedHeaders(request, extra) {
  const headers = new Headers(request.headers)
  headers.delete('content-length')
  headers.delete('transfer-encoding')
  for (const [key, value] of Object.entries(extra)) headers.set(key, value)
  return headers
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env)
    } catch (error) {
      if (error instanceof BodyTooLarge) return sendJson(413, { error: 'payload_too_large' })
      throw error
    }
  },
}

async function route(request, env) {
  const url = new URL(request.url)
  const origin = url.origin
  const path = url.pathname

  if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    return sendJson(200, { resource: `${origin}/mcp`, authorization_servers: [origin] })
  }

  if (path === '/.well-known/oauth-authorization-server') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    return sendJson(200, {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['client_credentials'],
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
    })
  }

  if (path === '/token') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    if (!(await hasClientCredentials(request, env))) return basicChallenge()
    if (await rateLimited(request, env, 'token')) return tooManyRequests()
    const params = new URLSearchParams(await readCapped(request))
    if (params.get('grant_type') !== 'client_credentials') {
      return sendJson(400, { error: 'unsupported_grant_type' })
    }
    return sendJson(200, { access_token: await issueToken(env), token_type: 'Bearer', expires_in: TOKEN_TTL_SECONDS })
  }

  // No admin revoke route here: the client credentials are public, so anyone
  // could use it to log every visitor out. `expire_token` revokes the caller's token.

  if (path === '/connect') {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    const elicitationId = url.searchParams.get('id') ?? ''
    const sessionId = url.searchParams.get('session') ?? ''
    return new Response(connectPage(elicitationId, sessionId), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // The page has one button that authorizes a session; it must not be framed.
        'content-security-policy': "frame-ancestors 'none'",
        'x-frame-options': 'DENY',
      },
    })
  }

  if (path === '/connect/complete') {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    const raw = await readCapped(request)
    const contentType = request.headers.get('content-type') ?? ''
    let elicitationId = ''
    let sessionId = ''
    if (contentType.includes('application/json')) {
      let parsed = {}
      try {
        parsed = raw ? JSON.parse(raw) : {}
      } catch {
        return sendJson(400, { ok: false, error: 'invalid_json' })
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return sendJson(400, { ok: false, error: 'invalid_json' })
      }
      elicitationId = String(parsed.elicitationId ?? parsed.id ?? '')
      sessionId = String(parsed.sessionId ?? parsed.session ?? '')
    } else {
      const params = new URLSearchParams(raw)
      elicitationId = params.get('elicitationId') ?? params.get('id') ?? ''
      sessionId = params.get('sessionId') ?? params.get('session') ?? ''
    }
    if (!SESSION_ID.test(sessionId)) return sendJson(404, { ok: false, error: 'unknown or expired session' })
    // Unauthenticated, and each id addresses a Durable Object: limited like the other calls that cost one.
    if (await rateLimited(request, env, 'connect')) return tooManyRequests()
    const session = env.SESSION.get(env.SESSION.idFromName(sessionId))
    const authorized = await session.fetch('https://session/__authorize', {
      method: 'POST',
      body: JSON.stringify({ elicitationId }),
      headers: { 'content-type': 'application/json' },
    })
    const { ok, notified } = await authorized.json()
    return sendJson(ok ? 200 : 404, { ok, sessionId, elicitationId, notified })
  }

  if (path === '/mcp') {
    const token = parseBearer(request.headers.get('authorization'))
    if (!token) return unauthorized(origin)
    const claims = await verifyToken(env, token)
    if (!claims) return unauthorized(origin)
    const { revoked } = await (await revocationFor(env, claims.jti).fetch('https://auth/__check')).json()
    if (revoked) return unauthorized(origin)

    if (request.method !== 'POST' && request.method !== 'GET' && request.method !== 'DELETE') {
      return methodNotAllowed('POST, GET, DELETE')
    }

    const sessionId = request.headers.get('mcp-session-id')
    if (sessionId) {
      const body = request.method === 'GET' ? undefined : await readCapped(request)
      let id = null
      let isInitialize = false
      try {
        const parsed = body ? JSON.parse(body) : undefined
        isInitialize = isInitializeRequest(parsed)
        if (typeof parsed?.id === 'string' || typeof parsed?.id === 'number') id = parsed.id
      } catch {
        // Not JSON: the session's transport answers with its own parse error.
      }
      // The server assigns session ids; a client-chosen id on initialize is refused.
      if (isInitialize) return sendJsonRpcError(400, id, -32600, 'Invalid Request: initialize must not carry mcp-session-id')
      // Every id this server hands out is a UUID; anything else is unknown without addressing a session Durable Object.
      if (!SESSION_ID.test(sessionId)) return sendJsonRpcError(404, id, -32001, 'Session not found')
      const session = env.SESSION.get(env.SESSION.idFromName(sessionId))
      return session.fetch(new Request(request.url, {
        method: request.method,
        headers: forwardedHeaders(request, { 'x-demo-session-id': sessionId, 'x-demo-origin': origin }),
        body,
      }))
    }

    if (request.method !== 'POST') return sendJsonRpcError(400, null, -32000, 'Bad Request: No valid session ID provided')
    let parsed
    const raw = await readCapped(request)
    try {
      parsed = JSON.parse(raw)
    } catch {
      return sendJsonRpcError(400, null, -32700, 'Parse error')
    }
    const id = typeof parsed?.id === 'string' || typeof parsed?.id === 'number' ? parsed.id : null
    if (!isInitializeRequest(parsed)) {
      return sendJsonRpcError(400, id, -32000, 'Bad Request: No valid session ID provided')
    }
    if (new TextEncoder().encode(raw).byteLength > MAX_INITIALIZE_BYTES) return sendJson(413, { error: 'payload_too_large' })
    if (await rateLimited(request, env, 'session')) return tooManyRequests()
    const newSessionId = crypto.randomUUID()
    const session = env.SESSION.get(env.SESSION.idFromName(newSessionId))
    return session.fetch(new Request(request.url, {
      method: 'POST',
      headers: forwardedHeaders(request, { 'x-demo-session-id': newSessionId, 'x-demo-origin': origin }),
      body: raw,
    }))
  }

  return sendJson(404, { error: 'not_found' })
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

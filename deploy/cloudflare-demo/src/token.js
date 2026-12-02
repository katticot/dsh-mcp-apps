/**
 * Stateless access tokens: `base64url(JSON {jti, exp}).base64url(HMAC-SHA256)`.
 *
 * Nothing is stored when a token is issued, so `/token` has no store to fill
 * and no global cap for one visitor to exhaust. Only a revoked token is stored
 * (see AuthDO), in its own Durable Object, until it would have expired anyway.
 *
 * The signing key is `env.TOKEN_SECRET` (set it with `wrangler secret put
 * TOKEN_SECRET`). The fallback key is public, so without the secret anyone can
 * mint tokens offline: that skips the `/token` rate limit, though a token still
 * cannot claim a lifetime past TOKEN_TTL_SECONDS. The worker logs a warning.
 */

/** Access-token TTL, matching the local demo server. */
export const TOKEN_TTL_SECONDS = 300
const DEFAULT_TOKEN_SECRET = 'dsh-mcp-apps-demo-token-key'

const encoder = new TextEncoder()
const keys = new Map()

const toBase64Url = bytes =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

function fromBase64Url(value) {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (value.length % 4)) % 4)
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0))
}

let warned = false

function signingKey(env) {
  if (!env.TOKEN_SECRET && !warned) {
    warned = true
    console.warn('TOKEN_SECRET is not set: tokens are signed with the public fallback key, so anyone can mint them offline and skip the /token rate limit')
  }
  const secret = env.TOKEN_SECRET || DEFAULT_TOKEN_SECRET
  let key = keys.get(secret)
  if (!key) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
    // A failed import is not cached, so the next request retries it.
    key.catch(() => keys.delete(secret))
    keys.set(secret, key)
  }
  return key
}

export async function issueToken(env, now = Date.now()) {
  const jti = toBase64Url(crypto.getRandomValues(new Uint8Array(16)))
  const payload = toBase64Url(encoder.encode(JSON.stringify({ jti, exp: now + TOKEN_TTL_SECONDS * 1000 })))
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await signingKey(env), encoder.encode(payload)))
  return `${payload}.${toBase64Url(signature)}`
}

/** The token's claims when its signature is valid and it is unexpired, otherwise undefined. */
export async function verifyToken(env, token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 512) return undefined
  const [payload, signature, extra] = token.split('.')
  if (!payload || !signature || extra !== undefined) return undefined
  let claims
  try {
    // crypto.subtle.verify compares the MAC in constant time.
    const valid = await crypto.subtle.verify('HMAC', await signingKey(env), fromBase64Url(signature), encoder.encode(payload))
    if (!valid) return undefined
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)))
  } catch {
    return undefined
  }
  if (typeof claims?.jti !== 'string' || typeof claims.exp !== 'number') return undefined
  if (now >= claims.exp || claims.exp > now + TOKEN_TTL_SECONDS * 1000) return undefined
  return { jti: claims.jti, exp: claims.exp }
}

/** The Durable Object that holds one token's revocation, if it has one. */
export const revocationFor = (env, jti) => env.AUTH.get(env.AUTH.idFromName(`revoked:${jti}`))

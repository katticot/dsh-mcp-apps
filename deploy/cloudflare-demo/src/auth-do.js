import { DurableObject } from 'cloudflare:workers'

/** Access-token TTL, matching the local demo server. */
const TOKEN_TTL_SECONDS = 300

/**
 * Every issued access token, in one Durable Object.
 *
 * Workers isolates are evicted and duplicated, so a token minted in one isolate
 * is invisible to the next request unless it lives in a single object's storage.
 * One instance (`idFromName('demo-auth')`) is the entire token store.
 */
export class AuthDO extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url)
    switch (url.pathname) {
      case '/__issue':
        return Response.json(await this.issue())
      case '/__validate':
        return Response.json(await this.validate(((await request.json()) ?? {}).token))
      case '/__revoke': {
        const body = await request.json().catch(() => null)
        return Response.json(await this.revoke(body?.token))
      }
      default:
        return new Response('not found', { status: 404 })
    }
  }

  async issue() {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    const token = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
    const now = Date.now()
    await this.purgeExpired(now)
    const expiresAt = now + TOKEN_TTL_SECONDS * 1000
    await this.ctx.storage.put(`tok:${token}`, expiresAt)
    return { access_token: token, token_type: 'Bearer', expires_in: TOKEN_TTL_SECONDS }
  }

  async validate(token) {
    if (typeof token !== 'string' || token.length === 0) return { ok: false }
    const expiresAt = await this.ctx.storage.get(`tok:${token}`)
    if (typeof expiresAt !== 'number') return { ok: false }
    if (Date.now() >= expiresAt) {
      await this.ctx.storage.delete(`tok:${token}`)
      return { ok: false }
    }
    return { ok: true }
  }

  /** Tokens nobody validates again would otherwise sit in storage forever. */
  async purgeExpired(now) {
    const issued = await this.ctx.storage.list({ prefix: 'tok:' })
    const expired = [...issued].filter(([, expiresAt]) => now >= expiresAt).map(([key]) => key)
    if (expired.length > 0) await this.ctx.storage.delete(expired)
  }

  /** Revokes one token when given, every token otherwise. */
  async revoke(token) {
    if (typeof token === 'string' && token.length > 0) {
      return { revoked: (await this.ctx.storage.delete(`tok:${token}`)) ? 1 : 0 }
    }
    const issued = await this.ctx.storage.list({ prefix: 'tok:' })
    if (issued.size > 0) await this.ctx.storage.delete([...issued.keys()])
    return { revoked: issued.size }
  }
}

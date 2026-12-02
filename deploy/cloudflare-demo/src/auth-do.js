import { DurableObject } from 'cloudflare:workers'

/** Access-token TTL, matching the local demo server. */
const TOKEN_TTL_SECONDS = 300
/** Live tokens the store holds before `/token` answers 503; bounds storage and the purge scan. */
const MAX_LIVE_TOKENS = 1000
/** Expired tokens are swept by the alarm this often, never on the `/token` path. */
const PURGE_EVERY_MS = 60_000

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
      case '/__issue': {
        const issued = await this.issue()
        return Response.json(issued, { status: issued.error ? 503 : 200 })
      }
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
    const live = (await this.ctx.storage.get('live')) ?? 0
    if (live >= MAX_LIVE_TOKENS) return { error: 'temporarily_unavailable' }
    const expiresAt = Date.now() + TOKEN_TTL_SECONDS * 1000
    await this.ctx.storage.put({ [`tok:${token}`]: expiresAt, live: live + 1 })
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + PURGE_EVERY_MS)
    return { access_token: token, token_type: 'Bearer', expires_in: TOKEN_TTL_SECONDS }
  }

  async validate(token) {
    if (typeof token !== 'string' || token.length === 0) return { ok: false }
    const expiresAt = await this.ctx.storage.get(`tok:${token}`)
    if (typeof expiresAt !== 'number') return { ok: false }
    if (Date.now() >= expiresAt) {
      await this.forget(`tok:${token}`)
      return { ok: false }
    }
    return { ok: true }
  }

  /**
   * Sweeps tokens nobody validates again, and resets the live count from what is
   * actually stored. Runs on the alarm so `/token` never scans the store.
   */
  async alarm() {
    const now = Date.now()
    const issued = await this.ctx.storage.list({ prefix: 'tok:' })
    const expired = [...issued].filter(([, expiresAt]) => now >= expiresAt).map(([key]) => key)
    if (expired.length > 0) await this.ctx.storage.delete(expired)
    const live = issued.size - expired.length
    await this.ctx.storage.put('live', live)
    if (live > 0) await this.ctx.storage.setAlarm(now + PURGE_EVERY_MS)
  }

  /** Revokes exactly one token; there is no revoke-all. */
  async revoke(token) {
    if (typeof token !== 'string' || token.length === 0) return { revoked: 0 }
    return { revoked: (await this.forget(`tok:${token}`)) ? 1 : 0 }
  }

  async forget(key) {
    const removed = await this.ctx.storage.delete(key)
    if (removed) await this.ctx.storage.put('live', Math.max(0, ((await this.ctx.storage.get('live')) ?? 1) - 1))
    return removed
  }
}

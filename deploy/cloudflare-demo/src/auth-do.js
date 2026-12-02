import { DurableObject } from 'cloudflare:workers'

/**
 * One token's revocation record (`idFromName('revoked:<jti>')`).
 *
 * Tokens are stateless (see token.js), so the only token state is "this one was
 * revoked". Each record lives in its own object, so there is no shared store or
 * cap for one visitor to fill, and every record deletes itself once the token
 * would have expired anyway.
 */
export class AuthDO extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url)
    switch (url.pathname) {
      case '/__check':
        return Response.json({ revoked: (await this.ctx.storage.get('revokedUntil')) !== undefined })
      case '/__revoke': {
        const { exp } = (await request.json().catch(() => null)) ?? {}
        if (typeof exp !== 'number') return Response.json({ revoked: 0 }, { status: 400 })
        const already = (await this.ctx.storage.get('revokedUntil')) !== undefined
        await this.ctx.storage.put('revokedUntil', exp)
        await this.ctx.storage.setAlarm(exp)
        return Response.json({ revoked: already ? 0 : 1 })
      }
      default:
        return new Response('not found', { status: 404 })
    }
  }

  /** The token has expired, so its revocation no longer matters. */
  async alarm() {
    await this.ctx.storage.deleteAll()
  }
}

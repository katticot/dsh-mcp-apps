import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { OAuthLoopback, OAUTH_CALLBACK_PATH } from '../src/transports/oauth-loopback'

describe('OAuthLoopback', () => {
  const open: OAuthLoopback[] = []
  afterEach(async () => { await Promise.all(open.splice(0).map(l => l.close())) })

  const make = (handler?: (u: string) => Promise<{ status: number; html: string }>, port = 0) => {
    const l = new OAuthLoopback(() => handler, port)
    open.push(l)
    return l
  }

  it('binds loopback only and serves the callback through the handler', async () => {
    const seen: string[] = []
    const l = make(async u => { seen.push(u); return { status: 200, html: 'ok' } })
    const base = await l.ensure()
    expect(base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const res = await fetch(`${base}${OAUTH_CALLBACK_PATH}?server=s&code=c&state=x`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    expect(seen[0]).toContain('code=c')
  })

  it('close() releases the port and leaves no stale base behind', async () => {
    const l = make(async () => ({ status: 200, html: '' }))
    const base = await l.ensure()
    await l.close()
    await expect(fetch(`${base}${OAUTH_CALLBACK_PATH}?server=s&code=c&state=x`)).rejects.toThrow()
    // A later ensure() binds a fresh listener rather than reusing the dead base.
    const again = await l.ensure()
    expect(again).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect((await fetch(`${again}${OAUTH_CALLBACK_PATH}?server=s&code=c&state=x`)).status).toBe(200)
  })

  it('refuses to publish a bind that close() invalidated mid-flight', async () => {
    const l = make(async () => ({ status: 200, html: '' }))
    const pending = l.ensure()
    await l.close()
    // The bind was closed while it was starting: it must not resolve with an
    // address nobody can reach, and it must not leave the listener bound.
    await expect(pending).rejects.toThrow(/closed while starting/)
    expect((l as any).server).toBeUndefined()
    expect((l as any).baseUrl).toBeUndefined()
    expect(await l.ensure()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  it('drains overlapping ensure() calls so close() leaves nothing bound', async () => {
    const l = make(async () => ({ status: 200, html: '' }))
    const first = l.ensure()
    const second = l.ensure()
    // An ensure() that lands in the microtask the invalidated bind rejects in —
    // i.e. while close() is still awaiting — must not publish a listener that
    // survives close().
    const late = first.catch(() => l.ensure())
    await l.close()
    await expect(late).rejects.toThrow(/closed while starting/)
    // Both joined the same bind, and it was invalidated: neither may resolve.
    await expect(first).rejects.toThrow(/closed while starting/)
    await expect(second).rejects.toThrow(/closed while starting/)
    expect((l as any).server).toBeUndefined()
    expect((l as any).baseUrl).toBeUndefined()
    expect((l as any).starting).toBeUndefined()
    // ...and the port is genuinely free, not silently held.
    expect(await l.ensure()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  it('frees its port so a second listener can take it after close()', async () => {
    const first = make(async () => ({ status: 200, html: '' }), 0)
    const base = await first.ensure()
    const port = Number(new URL(base).port)
    await first.close()
    const second = new OAuthLoopback(() => async () => ({ status: 200, html: '' }), port)
    open.push(second)
    await expect(second.ensure()).resolves.toBe(base)
  })

  it('returns the same address on repeated ensure()', async () => {
    const l = make(async () => ({ status: 200, html: '' }))
    expect(await l.ensure()).toBe(await l.ensure())
  })

  it('404s other paths, 405s non-GET, 503s with no handler', async () => {
    const l = make(async () => ({ status: 200, html: '' }))
    const base = await l.ensure()
    expect((await fetch(`${base}/other`)).status).toBe(404)
    expect((await fetch(`${base}${OAUTH_CALLBACK_PATH}`, { method: 'POST' })).status).toBe(405)
    const none = make(undefined)
    expect((await fetch(`${await none.ensure()}${OAUTH_CALLBACK_PATH}`)).status).toBe(503)
  })

  it('falls back to an ephemeral port when the preferred one is taken', async () => {
    const blocker = createServer()
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', () => r()))
    const taken = (blocker.address() as { port: number }).port
    try {
      const l = make(async () => ({ status: 200, html: '' }), taken)
      const base = await l.ensure()
      expect(base).not.toBe(`http://127.0.0.1:${taken}`)
    } finally {
      await new Promise<void>(r => blocker.close(() => r()))
    }
  })

  it('rejects a foreign Host header (DNS rebinding)', async () => {
    const l = make(async () => ({ status: 200, html: '' }))
    const base = await l.ensure()
    const port = new URL(base).port
    const status = await new Promise<number>(resolve => {
      const http = require('node:http') as typeof import('node:http')
      http.get({ host: '127.0.0.1', port, path: OAUTH_CALLBACK_PATH, headers: { host: 'evil.example.com' } }, r => resolve(r.statusCode ?? 0))
    })
    expect(status).toBe(404)
  })
})

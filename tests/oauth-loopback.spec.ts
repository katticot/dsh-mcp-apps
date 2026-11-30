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

  it('close() waits for an in-flight bind and leaves no listener behind', async () => {
    const l = make(async () => ({ status: 200, html: '' }))
    const pending = l.ensure()
    await l.close()
    const base = await pending
    await expect(fetch(`${base}${OAUTH_CALLBACK_PATH}?server=s&code=c&state=x`)).rejects.toThrow()
    // A later ensure() starts a fresh listener rather than reusing a stale base.
    const again = await l.ensure()
    expect(again).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect((await fetch(`${again}${OAUTH_CALLBACK_PATH}?server=s&code=c&state=x`)).status).toBe(200)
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

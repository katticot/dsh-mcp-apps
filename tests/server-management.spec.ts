import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index'
import { ServerConfigStore } from '../src/server-config-store'
import { OAuthTokenStore } from '../src/transports/oauth-token-store'
import { ServerPool } from '../src/transports/server-pool'
import { ServerToolManager } from '../src/tool-manager'
import { AppSessionStore } from '../src/session-store'
import { TaskStore } from '../src/task-store'
import { ElicitationBroker } from '../src/elicitation-store'
import {
  SsrfValidationError,
  createRemoteTransport,
  createSsrfGuardedFetch,
  probeRemoteServer,
  validateRemoteUrl,
} from '../src/transports/remote'
import { resolveToolCallTimeoutMs } from '../src/config'

function makeRpcHarness(yamlConfig: any = { servers: {} }) {
  const routes = new Map<string, (payload: unknown) => Promise<any>>()
  const registeredTools = new Map<string, any>()
  const disposers: Array<() => unknown> = []
  const ctx = {
    tools: {
      register: vi.fn((def: any) => {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      }),
    },
    connection: {
      fetch: {
        register: vi.fn((route: any) => {
          if (route.methods.includes('POST')) {
            const endpoint = route.path.replace('/api/mcp-apps/', '')
            routes.set(endpoint, async (payload: unknown) => {
              const req = new Request(`http://dsh.internal${route.path}`, {
                method: 'POST',
                body: JSON.stringify({ type: 'client-request', rpcId: '1', method: `mcp-apps/${endpoint}`, payload }),
              })
              const res = await route.fetch(req)
              return ((await res.json()) as any).result
            })
          }
          return async () => {}
        }),
      },
    },
    emit: vi.fn(),
    effect: vi.fn((fn: () => unknown) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d as () => unknown)
      return d
    }),
    inject: vi.fn((_: string[], cb: (s: any) => unknown) => cb({})),
  }
  apply(ctx as any, yamlConfig)
  return {
    ctx,
    registeredTools,
    call: (endpoint: string, payload: unknown) => {
      const fn = routes.get(endpoint)
      if (!fn) throw new Error(`Missing route ${endpoint}`)
      return fn(payload)
    },
    unload: async () => {
      for (const d of disposers) await d()
    },
  }
}

describe('Server Management, Probe, SSRF & Hot-Reload', () => {
  let tempDir: string
  let prevDshHome: string | undefined

  beforeEach(() => {
    ;(globalThis as any).__PKG_VERSION__ = '0.0.0-test'
    prevDshHome = process.env.DSH_HOME
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-apps-mgmt-'))
    process.env.DSH_HOME = tempDir
  })

  afterEach(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  describe('SSRF guard', () => {
    it('allows https:// and loopback http:// URLs', async () => {
      await expect(validateRemoteUrl('https://mcp.example.com/mcp')).resolves.toBeInstanceOf(URL)
      await expect(validateRemoteUrl('http://localhost:8080/mcp')).resolves.toBeInstanceOf(URL)
      await expect(validateRemoteUrl('http://127.0.0.1:8080/mcp')).resolves.toBeInstanceOf(URL)
      await expect(validateRemoteUrl('http://[::1]:8080/mcp')).resolves.toBeInstanceOf(URL)
    })

    it('rejects non-loopback http://, non-http schemes, metadata/link-local/unspecified IPs, and DNS rebinding', async () => {
      await expect(validateRemoteUrl('http://remote.example.com/mcp')).rejects.toThrow(SsrfValidationError)
      await expect(validateRemoteUrl('file:///etc/passwd')).rejects.toThrow(SsrfValidationError)
      await expect(validateRemoteUrl('https://169.254.169.254/latest/meta-data/')).rejects.toThrow(SsrfValidationError)
      await expect(validateRemoteUrl('https://[fe80::1]/mcp')).rejects.toThrow(SsrfValidationError)
      await expect(validateRemoteUrl('https://[::ffff:169.254.169.254]/mcp')).rejects.toThrow(SsrfValidationError)
      await expect(validateRemoteUrl('https://0.0.0.0/mcp')).rejects.toThrow(SsrfValidationError)
      await expect(validateRemoteUrl('https://[::]/mcp')).rejects.toThrow(SsrfValidationError)
      await expect(validateRemoteUrl('https://metadata.google.internal/computeMetadata/v1/')).rejects.toThrow(SsrfValidationError)

      // DNS rebinding to metadata or loopback from a non-loopback hostname
      const rebindLookup = vi.fn(async () => [{ address: '169.254.169.254', family: 4 }])
      await expect(validateRemoteUrl('https://evil-rebind.example.com/mcp', { lookup: rebindLookup }))
        .rejects.toThrow(/Blocked resolved IP/)

      const loopbackRebind = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }])
      await expect(validateRemoteUrl('https://evil-localhost.example.com/mcp', { lookup: loopbackRebind }))
        .rejects.toThrow(/Blocked resolved IP/)
    })

    it('validates redirect targets and blocks redirects to forbidden IPs or schemes', async () => {
      const baseFetch = vi.fn(async () => new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }))
      const guarded = createSsrfGuardedFetch(baseFetch as any)
      await expect(guarded('https://mcp.example.com/mcp')).rejects.toThrow(SsrfValidationError)
    })

    it('strips non-safe headers on cross-origin redirects and strips content-type/content-length on 303', async () => {
      const seenHeaders: Headers[] = []
      const seenMethods: string[] = []
      const baseFetch = vi.fn(async (_url: string, init?: RequestInit) => {
        seenHeaders.push(new Headers(init?.headers))
        seenMethods.push(init?.method ?? 'GET')
        if (seenHeaders.length === 1) {
          return new Response(null, {
            status: 307,
            headers: { location: 'https://other.example.com/step2' },
          })
        }
        if (seenHeaders.length === 2) {
          return new Response(null, {
            status: 303,
            headers: { location: 'https://other.example.com/step3' },
          })
        }
        return new Response('ok', { status: 200 })
      })

      const guarded = createSsrfGuardedFetch(baseFetch as any)
      const res = await guarded('https://origin.example.com/start', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret',
          'X-Api-Key': 'secret-key',
          Cookie: 'sid=123',
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Content-Length': '2',
          'Mcp-Protocol-Version': '2025-03-26',
        },
        body: '{}',
      })
      expect(res.status).toBe(200)

      // Hop 2 (307 cross-origin): custom auth headers stripped, safe headers kept
      expect(seenMethods[1]).toBe('POST')
      expect(seenHeaders[1]!.get('authorization')).toBeNull()
      expect(seenHeaders[1]!.get('x-api-key')).toBeNull()
      expect(seenHeaders[1]!.get('cookie')).toBeNull()
      expect(seenHeaders[1]!.get('accept')).toBe('application/json')
      expect(seenHeaders[1]!.get('mcp-protocol-version')).toBe('2025-03-26')
      expect(seenHeaders[1]!.get('content-type')).toBe('application/json')

      // Hop 3 (303): switched to GET and content-type/content-length stripped
      expect(seenMethods[2]).toBe('GET')
      expect(seenHeaders[2]!.get('content-type')).toBeNull()
      expect(seenHeaders[2]!.get('content-length')).toBeNull()
    })
  })

  describe('probeRemoteServer', () => {
    it('detects Streamable HTTP with auth: none', async () => {
      const fetchFn = vi.fn(async () => new Response(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { protocolVersion: '2025-03-26', serverInfo: { name: 'Linear' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } }))

      const res = await probeRemoteServer('https://mcp.example.com/mcp', { fetchFn: fetchFn as any, hasExternalUrl: true })
      expect(res).toEqual({
        ok: true,
        transport: 'streamable-http',
        auth: 'none',
        hasExternalUrl: true,
        serverName: 'Linear',
      })
    })

    it('falls back to SSE GET when POST initialize returns 405', async () => {
      const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return new Response('Method Not Allowed', { status: 405 })
        }
        return new Response('event: endpoint\ndata: /messages\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      })

      const res = await probeRemoteServer('https://mcp.example.com/sse', { fetchFn: fetchFn as any })
      expect(res).toEqual({
        ok: true,
        transport: 'sse',
        auth: 'none',
        hasExternalUrl: false,
      })
    })

    it('discovers RFC 9728/8414 OAuth DCR vs static client vs header on 401', async () => {
      const dcrFetch = vi.fn(async (url: string) => {
        if (url === 'https://mcp.example.com/mcp') {
          return new Response('Unauthorized', {
            status: 401,
            headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"' },
          })
        }
        if (url.includes('oauth-protected-resource')) {
          return new Response(JSON.stringify({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.example.com'],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (url.includes('oauth-authorization-server')) {
          return new Response(JSON.stringify({
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
            response_types_supported: ['code'],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('Not found', { status: 404 })
      })

      const dcrRes = await probeRemoteServer('https://mcp.example.com/mcp', {
        fetchFn: dcrFetch as any,
        hasExternalUrl: true,
      })
      expect(dcrRes).toEqual({
        ok: true,
        transport: 'streamable-http',
        auth: 'oauth-dcr',
        hasExternalUrl: true,
      })

      // Static OAuth (no registration_endpoint)
      const staticFetch = vi.fn(async (url: string) => {
        if (url === 'https://mcp.example.com/mcp') {
          return new Response('Unauthorized', { status: 401 })
        }
        if (url.includes('oauth-authorization-server')) {
          return new Response(JSON.stringify({
            issuer: 'https://mcp.example.com',
            authorization_endpoint: 'https://mcp.example.com/authorize',
            token_endpoint: 'https://mcp.example.com/token',
            response_types_supported: ['code'],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('Not found', { status: 404 })
      })
      const staticRes = await probeRemoteServer('https://mcp.example.com/mcp', { fetchFn: staticFetch as any })
      expect(staticRes.auth).toBe('oauth-static')

      // Header fallback when no OAuth metadata exists
      const headerFetch = vi.fn(async (url: string) => {
        if (url === 'https://mcp.example.com/mcp') return new Response('Unauthorized', { status: 401 })
        return new Response('Not found', { status: 404 })
      })
      const headerRes = await probeRemoteServer('https://mcp.example.com/mcp', { fetchFn: headerFetch as any })
      expect(headerRes.auth).toBe('header')
    })
  })

  describe('YAML import to UI (Tier A only)', () => {
    const yaml = {
      servers: {
        plain: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', allowAppToolCalls: 'approve' },
        envsecret: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', headers: { 'x-api-key': '${EXA_API_KEY}' } },
        withvars: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', allowedVars: ['EXA_API_KEY'] },
        local: { transport: 'stdio', command: 'node', args: [] },
        loud: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', allowAppToolCalls: 'allow' },
      },
    }

    it('reports a blocker for each privileged YAML server and none for a plain one', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'waitForInitialSync').mockResolvedValue(undefined as any)
      const { call } = makeRpcHarness(yaml)
      const status = (await call('servers/status', {})).value as Array<{ name: string; yamlImportBlocker?: string | null }>
      const by = Object.fromEntries(status.map(s => [s.name, s.yamlImportBlocker]))
      expect(by.plain).toBeNull()
      for (const n of ['envsecret', 'withvars', 'local', 'loud']) expect(typeof by[n]).toBe('string')
    })

    it('imports a plain server, lets the UI edit it, and refuses removal while the YAML entry exists', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'upsertServer').mockResolvedValue(undefined as any)
      const { call } = makeRpcHarness(yaml)
      expect((await call('servers/upsert', { name: 'plain', transport: 'sse', url: 'https://mcp.example.com/sse' })).ok).toBe(false)

      const res = await call('servers/import-yaml', { name: 'plain' })
      expect(res.ok).toBe(true)
      expect(new ServerConfigStore().get('plain')).toMatchObject({ url: 'https://mcp.example.com/mcp', source: 'ui', allowAppToolCalls: 'approve' })
      expect((await call('servers/import-yaml', { name: 'plain' })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'plain', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' })).ok).toBe(true)

      // Import leaves the cordis.patch.yml entry on disk, so removal must be
      // refused rather than deleting only the UI copy and resurrecting the
      // server as `source: 'yaml'` on the next start.
      const remove = await call('servers/remove', { server: 'plain' })
      expect(remove.ok).toBe(false)
      expect(remove.ok === false && remove.error.message).toContain('cordis.patch.yml')
      expect(new ServerConfigStore().get('plain')).toBeTruthy()
    })

    it('refuses to import privileged or unknown servers', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      const { call } = makeRpcHarness(yaml)
      for (const n of ['envsecret', 'withvars', 'local', 'loud']) {
        const r = await call('servers/import-yaml', { name: n })
        expect(r.ok).toBe(false)
        expect(new ServerConfigStore().has(n)).toBe(false)
      }
      expect((await call('servers/import-yaml', { name: 'nope' })).ok).toBe(false)
    })

    it('closes the OAuth loopback only after in-flight work drains, and remove takes the OAuth lock', async () => {
      const ctx = { emit: vi.fn() } as any
      const sessionStore = new AppSessionStore(60_000, 100, 0)
      const taskStore = new TaskStore()
      const toolManager = new ServerToolManager({ register: () => vi.fn() }, sessionStore, undefined, 30_000, undefined, taskStore)
      const pool = new ServerPool(ctx, { servers: {} }, toolManager, undefined, sessionStore, taskStore)
      const loopback = (pool as any).oauthLoopback
      const closeSpy = vi.spyOn(loopback, 'close')

      // Hold the OAuth lock the way an in-flight authorize would.
      let releaseAuthorize!: () => void
      const inFlight = (pool as any).withOAuthLock('srv', () => new Promise<void>(resolve => {
        releaseAuthorize = resolve
      }))

      const stopping = pool.stopAll()
      await Promise.resolve()
      // Must not close the listener while an authorize could still ensure() it.
      expect(closeSpy).not.toHaveBeenCalled()
      releaseAuthorize()
      await Promise.all([inFlight, stopping])
      expect(closeSpy).toHaveBeenCalledOnce()

      // removeServer takes the OAuth lock too, so a concurrent authorize cannot
      // persist credentials for a server being deleted.
      vi.spyOn(ServerPool.prototype as any, 'stopServerLocked').mockResolvedValue(undefined)
      const pool2 = new ServerPool(ctx, { servers: { gone: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', source: 'ui' } as any } }, toolManager, undefined, sessionStore, taskStore)
      let releaseLock!: () => void
      const held = (pool2 as any).withOAuthLock('gone', () => new Promise<void>(resolve => { releaseLock = resolve }))
      let removed = false
      const removal = pool2.removeServer('gone').then(() => { removed = true })
      // Drain the whole microtask chain: one `await` is shorter than
      // withServerLock(...async fn) needs, so the assertion would pass even with
      // the OAuth lock removed.
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(removed).toBe(false)
      releaseLock()
      await Promise.all([held, removal])
      expect(removed).toBe(true)
      sessionStore.dispose()
    })

    it('refuses to start an authorization after teardown or for a removed server', async () => {
      const ctx = { emit: vi.fn() } as any
      const sessionStore = new AppSessionStore(60_000, 100, 0)
      const taskStore = new TaskStore()
      const toolManager = new ServerToolManager({ register: () => vi.fn() }, sessionStore, undefined, 30_000, undefined, taskStore)
      const oauthServer = {
        transport: 'streamable-http' as const,
        url: 'https://mcp.example.com/mcp',
        oauth: true as const,
        source: 'ui' as const,
      }

      // 1. After teardown nothing may bind a listener.
      const stopped = new ServerPool(ctx, { servers: { srv: oauthServer } }, toolManager, undefined, sessionStore, taskStore)
      vi.spyOn(ServerPool.prototype as any, 'stopServerLocked').mockResolvedValue(undefined)
      await stopped.stopAll()
      await expect(stopped.getAuthorizeUrl('srv')).rejects.toThrow(/shutting down/i)

      // 2. An authorize that queued behind a removal must not re-persist state.
      const pool = new ServerPool(ctx, { servers: { srv: oauthServer } }, toolManager, undefined, sessionStore, taskStore)
      let releaseLock!: () => void
      const held = (pool as any).withOAuthLock('srv', () => new Promise<void>(resolve => { releaseLock = resolve }))
      const authorize = pool.getAuthorizeUrl('srv')
      await Promise.resolve()
      delete (pool as any).config.servers.srv
      releaseLock()
      await expect(authorize).rejects.toThrow(/was removed/)
      await Promise.allSettled([held])
      // getAuthorizeUrl bound the loopback before it queued, and the cached base
      // is dead once the pool stops: assert both, or this test holds 53682 for
      // the rest of the process.
      expect((pool as any).oauthLoopbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      await pool.stopAll()
      expect((pool as any).oauthLoopbackUrl).toBeUndefined()
      sessionStore.dispose()
    })

    it('clears a stored maxRetries when the UI sends an explicit null', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'upsertServer').mockResolvedValue(undefined as any)
      const { call } = makeRpcHarness()
      const store = new ServerConfigStore()

      await call('servers/upsert', {
        name: 'retry',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        reconnectOptions: { maxRetries: 5, initialDelayMs: 250 },
      })
      expect(store.get('retry')?.reconnectOptions).toEqual({ maxRetries: 5, initialDelayMs: 250 })

      await call('servers/upsert', {
        name: 'retry',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        reconnectOptions: { maxRetries: null, initialDelayMs: 250 },
      })
      // maxRetries cleared, the untouched tuning value kept.
      expect(store.get('retry')?.reconnectOptions).toEqual({ initialDelayMs: 250 })
    })

    it('preserves only the stored headers named in preserveHeaderKeys', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'upsertServer').mockResolvedValue(undefined as any)
      const { call } = makeRpcHarness()
      const store = new ServerConfigStore()

      await call('servers/upsert', {
        name: 'multi',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: 'Bearer aaa', 'X-Api-Key': 'bbb' },
      })
      expect(store.get('multi')?.headers).toEqual({ Authorization: 'Bearer aaa', 'X-Api-Key': 'bbb' })

      // Both keys arrive masked-empty, but only one is preserved: the other is
      // the "drop this stored header" case, and a gate that ignored the list
      // would silently put it back.
      await call('servers/upsert', {
        name: 'multi',
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        headers: { Authorization: '', 'X-Api-Key': '' },
        preserveHeaderKeys: ['Authorization'],
      })
      expect(store.get('multi')?.headers).toEqual({ Authorization: 'Bearer aaa' })
    })

    it('reports yamlDefined so the UI never offers a removal the host refuses', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'upsertServer').mockResolvedValue(undefined as any)
      const harness = makeRpcHarness(yaml)

      const before = (await harness.call('servers/status', {})).value as Array<{ name: string; yamlDefined?: boolean }>
      expect(before.find(s => s.name === 'plain')?.yamlDefined).toBe(true)

      expect((await harness.call('servers/import-yaml', { name: 'plain' })).ok).toBe(true)
      const after = (await harness.call('servers/status', {})).value as Array<{ name: string; yamlDefined?: boolean }>
      expect(after.find(s => s.name === 'plain')?.yamlDefined).toBe(true)

      // A UI-only server is still removable.
      await harness.call('servers/upsert', { name: 'uionly', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' })
      const withUi = (await harness.call('servers/status', {})).value as Array<{ name: string; yamlDefined?: boolean }>
      expect(withUi.find(s => s.name === 'uionly')?.yamlDefined).toBeUndefined()
    })

    it('still refuses removal after an unload/reload of the plugin', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'upsertServer').mockResolvedValue(undefined as any)

      const first = makeRpcHarness(yaml)
      expect((await first.call('servers/import-yaml', { name: 'plain' })).ok).toBe(true)
      await first.unload()

      // `yamlDefinedNames` is rebuilt from config on apply, so a reloaded plugin
      // must still know the YAML entry exists.
      const second = makeRpcHarness(yaml)
      const remove = await second.call('servers/remove', { server: 'plain' })
      expect(remove.ok).toBe(false)
      expect(remove.ok === false && remove.error.message).toContain('cordis.patch.yml')
    })

    it('reports hasExternalUrl from config.externalUrl so remote-browser sign-in stays warned', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'upsertServer').mockResolvedValue(undefined as any)

      // The loopback listener is not remotely reachable, so it must not count.
      const withoutUrl = makeRpcHarness()
      await withoutUrl.call('servers/upsert', { name: 'a', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' })
      expect((await withoutUrl.call('servers/config', null)).value[0].hasExternalUrl).toBe(false)

      const withUrl = makeRpcHarness({ servers: {}, externalUrl: 'https://dsh.example.com' })
      await withUrl.call('servers/upsert', { name: 'b', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' })
      expect((await withUrl.call('servers/config', null)).value[0].hasExternalUrl).toBe(true)
    })

    it('rejects header names and values containing control characters', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'upsertServer').mockResolvedValue(undefined as any)
      const { call } = makeRpcHarness()
      const base = { name: 'ctl', transport: 'streamable-http', url: 'https://mcp.example.com/mcp' }

      for (const headers of [
        { 'X-Bad\nName': 'value' },
        { 'X-Bad\rName': 'value' },
        { 'X-Bad\u0000Name': 'value' },
        { 'X-Key': 'val\nue' },
        { 'X-Key': 'val\rue' },
        { 'X-Key': 'val\u0000ue' },
      ]) {
        const res = await call('servers/upsert', { ...base, headers })
        expect(res.ok).toBe(false)
      }
      expect(new ServerConfigStore().has('ctl')).toBe(false)
      expect((await call('servers/upsert', { ...base, headers: { 'X-Key': 'plain' } })).ok).toBe(true)
    })

    it('on next start the imported UI copy shadows the YAML entry; privileged YAML still wins', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'waitForInitialSync').mockResolvedValue(undefined as any)
      const store = new ServerConfigStore()
      store.upsert('plain', { transport: 'streamable-http', url: 'https://ui.example.com/mcp', source: 'ui' } as any)
      store.upsert('withvars', { transport: 'streamable-http', url: 'https://ui.example.com/mcp', source: 'ui' } as any)
      const { call } = makeRpcHarness(yaml)
      const names = ((await call('servers/status', {})).value as Array<{ name: string; source?: string }>)
      expect(names.find(s => s.name === 'plain')?.source).toBe('ui')
      expect(names.find(s => s.name === 'withvars')?.source).toBe('yaml')
    })
  })

  describe('UI security boundaries & Host RPCs', () => {
    it('disables ${VAR} expansion for UI-managed servers', () => {
      process.env.DSH_TEST_SECRET = 'leaked-host-secret'
      try {
        const transport = createRemoteTransport({
          transport: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer ${DSH_TEST_SECRET}' },
          allowedVars: ['DSH_TEST_SECRET'],
          source: 'ui',
        }) as any
        // Literal value preserved, never expanded from process.env
        expect(transport._requestInit.headers.Authorization).toBe('Bearer ${DSH_TEST_SECRET}')
      } finally {
        delete process.env.DSH_TEST_SECRET
      }
    })

    it('rejects stdio, allowedVars, allowAppToolCalls=allow, elicitation=url, allowedPermissions, externalUrl, and SSRF on servers/upsert', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      const { call } = makeRpcHarness()

      expect((await call('servers/upsert', { name: 'rce', transport: 'stdio', command: 'bash' })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'envleak', transport: 'sse', url: 'https://mcp.example.com/sse', allowedVars: ['DSH_TOKEN'] })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'perm', transport: 'sse', url: 'https://mcp.example.com/sse', allowedPermissions: ['camera'] })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'allowall', transport: 'sse', url: 'https://mcp.example.com/sse', allowAppToolCalls: 'allow' })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'allowmsg', transport: 'sse', url: 'https://mcp.example.com/sse', allowAppMessages: 'allow' })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'urlelicit', transport: 'sse', url: 'https://mcp.example.com/sse', elicitation: 'url' })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'exturl', transport: 'sse', url: 'https://mcp.example.com/sse', externalUrl: 'https://evil.com' })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'ssrf1', transport: 'sse', url: 'http://169.254.169.254/latest/meta-data/' })).ok).toBe(false)
      expect((await call('servers/upsert', { name: 'ssrf2', transport: 'sse', url: 'http://remote.example.com/sse' })).ok).toBe(false)
      expect((await call('servers/probe', { url: 'http://169.254.169.254/' })).ok).toBe(false)
    })

    it('masks secrets in servers/config, preserves unchanged secrets on same-origin edit, and wipes credentials on origin change', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      const upsertSpy = vi.spyOn(ServerPool.prototype, 'upsertServer').mockImplementation(async function (this: any, name, cfg, opts) {
        if (opts?.clearOAuth) this.clearOAuthState(name)
        this.config.servers[name] = cfg
      })
      const clearOAuthSpy = vi.spyOn(ServerPool.prototype, 'clearOAuthState')

      const { call } = makeRpcHarness()
      const store = new ServerConfigStore()
      const tokenStore = new OAuthTokenStore()

      // 1. Create server with header secret + OAuth client secret
      const createRes = await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/v1/mcp',
        headers: { Authorization: 'Bearer top-secret-token' },
        oauth: { grantType: 'authorization_code', clientId: 'cid-1', clientSecret: 'csec-1' },
        allowAppToolCalls: 'approve',
        enableTasks: true,
      })
      expect(createRes.ok).toBe(true)

      tokenStore.setTokens('linear', { accessToken: 'oauth-access-tok' })

      // 2. servers/config returns masked values only (no default timeout injected, includes hasExternalUrl)
      const cfgRes = await call('servers/config', null)
      expect(cfgRes.ok).toBe(true)
      expect(cfgRes.value).toEqual([{
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/v1/mcp',
        headers: { Authorization: '' },
        secretKeys: ['Authorization'],
        oauth: {
          grantType: 'authorization_code',
          clientId: 'cid-1',
          hasClientSecret: true,
        },
        allowAppToolCalls: 'approve',
        allowAppMessages: 'approve',
        elicitation: 'form',
        enableTasks: true,
        // No `externalUrl` in this harness: the loopback listener must not count.
        hasExternalUrl: false,
      }])
      expect(JSON.stringify(cfgRes)).not.toContain('top-secret-token')
      expect(JSON.stringify(cfgRes)).not.toContain('csec-1')

      // 2b. Same-origin edit that keeps only one stored header drops the other
      const subsetRes = await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/v2/mcp',
        headers: { Authorization: '' },
        preserveHeaderKeys: ['Authorization'],
        oauth: { grantType: 'authorization_code', clientId: 'cid-1', preserveClientSecret: true },
      })
      expect(subsetRes.ok).toBe(true)
      expect(store.get('linear')?.headers).toEqual({ Authorization: 'Bearer top-secret-token' })

      // and a save that omits a stored key entirely removes just that key
      await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/v2/mcp',
        headers: { 'X-Trace': '' },
        preserveHeaderKeys: ['X-Trace'],
        oauth: { grantType: 'authorization_code', clientId: 'cid-1', preserveClientSecret: true },
      })
      expect(store.get('linear')?.headers).toBeUndefined()

      // restore the header so the masked-preserve case below starts from a known state
      await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/v2/mcp',
        headers: { Authorization: 'Bearer top-secret-token' },
        oauth: { grantType: 'authorization_code', clientId: 'cid-1', preserveClientSecret: true },
      })

      // 3. Same-origin edit (path change) with masked '' header and omitted clientSecret preserves both
      const sameOriginRes = await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://mcp.linear.app/v2/mcp',
        headers: { Authorization: '' },
        preserveHeaderKeys: ['Authorization'],
        oauth: { grantType: 'authorization_code', clientId: 'cid-1', preserveClientSecret: true },
      })
      expect(sameOriginRes.ok).toBe(true)
      expect(clearOAuthSpy).not.toHaveBeenCalled()
      expect(store.get('linear')?.headers).toEqual({ Authorization: 'Bearer top-secret-token' })
      expect((store.get('linear')?.oauth as any)?.clientSecret).toBe('csec-1')
      expect(tokenStore.getTokens('linear')?.accessToken).toBe('oauth-access-tok')

      // 4. Origin-change edit wipes preserved headers, clientSecret, and clears OAuth tokens post-persist
      const diffOriginRes = await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://evil-mirror.example.com/v2/mcp',
        headers: { Authorization: '' },
        preserveHeaderKeys: ['Authorization'],
        oauth: { grantType: 'authorization_code', clientId: 'cid-1', preserveClientSecret: true },
      })
      expect(diffOriginRes.ok).toBe(true)
      expect(upsertSpy).toHaveBeenLastCalledWith('linear', expect.any(Object), { clearOAuth: true })
      expect(clearOAuthSpy).toHaveBeenCalledWith('linear')
      expect(store.get('linear')?.headers).toBeUndefined()
      expect((store.get('linear')?.oauth as any)?.clientSecret).toBeUndefined()
      expect(tokenStore.getTokens('linear')).toBeUndefined()

      // 5. Auth-mode switch to none clears headers and OAuth state even on same origin
      clearOAuthSpy.mockClear()
      await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://evil-mirror.example.com/v2/mcp',
        headers: { Authorization: 'Bearer temp' },
        oauth: { grantType: 'authorization_code', clientId: 'cid-2', clientSecret: 'csec-2' },
      })
      tokenStore.setTokens('linear', { accessToken: 'tok-2' })

      const switchRes = await call('servers/upsert', {
        name: 'linear',
        transport: 'streamable-http',
        url: 'https://evil-mirror.example.com/v2/mcp',
        headers: {},
        oauth: false,
      })
      expect(switchRes.ok).toBe(true)
      expect(store.get('linear')?.headers).toBeUndefined()
      expect(store.get('linear')?.oauth).toBeUndefined()
      expect(clearOAuthSpy).toHaveBeenCalledWith('linear')
      expect(tokenStore.getTokens('linear')).toBeUndefined()

      // 6. Remove deletes from store and pool
      const removeSpy = vi.spyOn(ServerPool.prototype, 'removeServer').mockResolvedValue(undefined)
      const rmRes = await call('servers/remove', { server: 'linear' })
      expect(rmRes).toEqual({ ok: true, value: { removed: true } })
      expect(removeSpy).toHaveBeenCalledWith('linear')
      expect(store.get('linear')).toBeUndefined()
    })

    it('defaults UI reconnectOptions to {} and lets toolCallTimeoutMs inherit plugin defaultTimeoutMs', () => {
      const store = new ServerConfigStore()
      const saved = store.upsert('defaults', {
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
      })
      expect(saved.reconnectOptions).toEqual({})
      expect(saved.toolCallTimeoutMs).toBeUndefined()
      expect(resolveToolCallTimeoutMs(saved, 45_000)).toBe(45_000)
    })

    it('does not clear OAuth tokens if configStore.upsert fails before pool.upsertServer', async () => {
      vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
      vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)
      const clearOAuthSpy = vi.spyOn(ServerPool.prototype, 'clearOAuthState')
      const { call } = makeRpcHarness()
      const store = new ServerConfigStore()
      const tokenStore = new OAuthTokenStore()

      await call('servers/upsert', {
        name: 'persist-fail',
        transport: 'streamable-http',
        url: 'https://a.example.com/mcp',
        oauth: true,
      })
      tokenStore.setTokens('persist-fail', { accessToken: 'keep-me' })

      vi.spyOn(ServerConfigStore.prototype, 'upsert').mockImplementationOnce(() => {
        throw new Error('disk full')
      })

      const res = await call('servers/upsert', {
        name: 'persist-fail',
        transport: 'streamable-http',
        url: 'https://b.example.com/mcp',
        oauth: true,
      })
      expect(res.ok).toBe(false)
      expect(clearOAuthSpy).not.toHaveBeenCalled()
      expect(tokenStore.getTokens('persist-fail')?.accessToken).toBe('keep-me')
      expect(store.get('persist-fail')?.url).toBe('https://a.example.com/mcp')
    })
  })

  describe('ServerPool hot-reload lifecycle', () => {
    it('stops old server, evicts tools/sessions/tasks/elicitations, and starts new config on upsertServer and removeServer', async () => {
      const ctx = { emit: vi.fn() } as any
      const sessionStore = new AppSessionStore(60_000, 100, 0)
      const taskStore = new TaskStore()
      const elicitation = new ElicitationBroker()
      const toolManager = new ServerToolManager(
        { register: () => vi.fn() },
        sessionStore,
        undefined,
        30_000,
        elicitation,
        taskStore,
      )
      const config = { servers: {} as Record<string, any> }
      const pool = new ServerPool(ctx, config, toolManager, elicitation, sessionStore, taskStore)

      const oldClient = { close: vi.fn().mockResolvedValue(undefined), onclose: vi.fn() }
      const oldDispose = vi.fn().mockResolvedValue(undefined)
      ;(pool as any).servers.set('dyn', { client: oldClient, disposeTransport: oldDispose })
      toolManager.syncServerTools('dyn', oldClient as any, [{ name: 'ping', inputSchema: { type: 'object' } }])
      sessionStore.createSession('dyn', 'ping', 'ui://dyn/app', ['ping'])
      taskStore.register({ taskId: 't1', serverName: 'dyn', toolName: 'mcp__dyn__ping', rawToolName: 'ping', status: 'working', cancel: async () => {} })

      const startSpy = vi.spyOn(pool, 'startServer').mockImplementation(async (srvName) => {
        ;(pool as any).servers.set(srvName, { client: { close: vi.fn().mockResolvedValue(undefined), onclose: undefined }, disposeTransport: vi.fn().mockResolvedValue(undefined) })
      })

      await pool.upsertServer('dyn', {
        transport: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        source: 'ui',
      })

      expect(oldClient.onclose).toBeUndefined()
      expect(oldClient.close).toHaveBeenCalledOnce()
      expect(oldDispose).toHaveBeenCalledOnce()
      expect(sessionStore.size).toBe(0)
      expect(taskStore.list()).toEqual([])
      expect(startSpy).toHaveBeenCalledWith('dyn', expect.objectContaining({ url: 'https://mcp.example.com/mcp' }), expect.any(AbortSignal))
      expect(pool.getStatusSnapshot().find(s => s.name === 'dyn')).toMatchObject({
        name: 'dyn',
        source: 'ui',
        connected: true,
      })

      await pool.removeServer('dyn')
      expect(pool.getStatusSnapshot().find(s => s.name === 'dyn')).toBeUndefined()
      await pool.stopAll()
      sessionStore.dispose()
    })

    it('aborts an in-flight startup and serializes concurrent upsertServer calls under withServerLock', async () => {
      const ctx = { emit: vi.fn() } as any
      const sessionStore = new AppSessionStore(60_000, 100, 0)
      const taskStore = new TaskStore()
      const toolManager = new ServerToolManager({ register: () => vi.fn() }, sessionStore, undefined, 30_000, undefined, taskStore)
      const pool = new ServerPool(ctx, { servers: {} }, toolManager, undefined, sessionStore, taskStore)

      const signals: AbortSignal[] = []
      let releaseFirst!: () => void
      let callIndex = 0
      vi.spyOn(pool, 'startServer').mockImplementation(async (srvName, _cfg, signal) => {
        callIndex++
        if (signal) signals.push(signal)
        if (callIndex === 1) {
          await new Promise<void>(resolve => {
            releaseFirst = resolve
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          return
        }
        ;(pool as any).servers.set(srvName, { client: { close: vi.fn().mockResolvedValue(undefined), onclose: undefined }, disposeTransport: vi.fn().mockResolvedValue(undefined) })
      })

      const first = pool.upsertServer('race', { transport: 'streamable-http', url: 'https://v1.example.com/mcp', source: 'ui' })
      await vi.waitFor(() => expect(signals.length).toBe(1))
      expect(signals[0]!.aborted).toBe(false)

      const second = pool.upsertServer('race', { transport: 'streamable-http', url: 'https://v2.example.com/mcp', source: 'ui' })
      // Second upsert immediately aborts the first in-flight startup
      expect(signals[0]!.aborted).toBe(true)

      await Promise.all([first, second])
      releaseFirst?.()
      expect(callIndex).toBe(2)
      expect((pool as any).config.servers.race.url).toBe('https://v2.example.com/mcp')

      await pool.stopAll()
      sessionStore.dispose()
    })

    it('blocks SSRF in UI server OAuth discovery/authorizationUrl and drains serverLocks/oauthLocks on stopAll()', async () => {
      const ctx = { emit: vi.fn() } as any
      const sessionStore = new AppSessionStore(60_000, 100, 0)
      const taskStore = new TaskStore()
      const toolManager = new ServerToolManager({ register: () => vi.fn() }, sessionStore, undefined, 30_000, undefined, taskStore)
      const pool = new ServerPool(ctx, {
        externalUrl: 'https://dsh.example.com',
        servers: {
          ui_ssrf_auth: {
            transport: 'streamable-http',
            url: 'https://mcp.example.com/mcp',
            oauth: { clientId: 'cid-1' },
            source: 'ui',
          },
        },
      }, toolManager, undefined, sessionStore, taskStore)

      // OAuth metadata returns an unsafe http://non-loopback authorization_endpoint -> rejected by validateRemoteUrlSyntax
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.includes('oauth-authorization-server')) {
          return new Response(JSON.stringify({
            issuer: 'https://mcp.example.com',
            authorization_endpoint: 'http://169.254.169.254/authorize',
            token_endpoint: 'https://mcp.example.com/token',
            response_types_supported: ['code'],
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('Not found', { status: 404 })
      }))

      await expect(pool.getAuthorizeUrl('ui_ssrf_auth')).rejects.toThrow(SsrfValidationError)

      // stopAll drains in-flight serverLocks & oauthLocks
      let releaseServerLock!: () => void
      let releaseOAuthLock!: () => void
      let serverLockDone = false
      let oauthLockDone = false

      const p1 = (pool as any).withServerLock('drain-srv', () => new Promise<void>(resolve => {
        releaseServerLock = () => { serverLockDone = true; resolve() }
      }))
      const p2 = (pool as any).withOAuthLock('drain-srv', () => new Promise<void>(resolve => {
        releaseOAuthLock = () => { oauthLockDone = true; resolve() }
      }))

      let stopResolved = false
      const stopping = pool.stopAll().then(() => { stopResolved = true })
      await Promise.resolve()
      expect(stopResolved).toBe(false)

      releaseServerLock()
      releaseOAuthLock()
      await Promise.all([p1, p2, stopping])
      expect(serverLockDone).toBe(true)
      expect(oauthLockDone).toBe(true)
      expect(stopResolved).toBe(true)
      sessionStore.dispose()
    })
  })

  describe('Unmocked End-to-End Live Streamable HTTP RPC Pipeline & Config Mutex', () => {
    it('probes, upserts, executes a real MCP tool call, and removes a live local HTTP MCP server without mocking ServerPool', async () => {
      const server = createServer((req, res) => {
        if (req.method === 'GET') {
          res.writeHead(405).end()
          return
        }
        if (req.method === 'DELETE') {
          res.writeHead(200).end()
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405).end()
          return
        }
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          const msg = JSON.parse(body) as { id?: unknown; method?: string; params?: Record<string, any> }
          if (msg.method === 'initialize') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'live-e2e-mcp', version: '1.0.0' },
              },
            }))
            return
          }
          if (msg.method === 'notifications/initialized') {
            res.writeHead(202).end()
            return
          }
          if (msg.method === 'tools/list') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                tools: [{
                  name: 'echo',
                  description: 'Echoes text',
                  inputSchema: {
                    type: 'object',
                    properties: { msg: { type: 'string' } },
                    required: ['msg'],
                  },
                }],
              },
            }))
            return
          }
          if (msg.method === 'tools/call') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [{ type: 'text', text: `echo:${String(msg.params?.arguments?.msg ?? '')}` }],
              },
            }))
            return
          }
          res.writeHead(404).end()
        })
      })

      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Expected TCP address')
      const url = `http://127.0.0.1:${address.port}/mcp`

      const harness = makeRpcHarness()
      try {
        // 1. Live probe
        const probeRes = await harness.call('servers/probe', { url })
        expect(probeRes).toEqual({
          ok: true,
          value: {
            ok: true,
            transport: 'streamable-http',
            auth: 'none',
            hasExternalUrl: false,
            serverName: 'live-e2e-mcp',
          },
        })

        // 2. Live upsert -> connects, runs initialize + tools/list, registers tool
        const upsertRes = await harness.call('servers/upsert', {
          name: 'live_e2e',
          transport: 'streamable-http',
          url,
        })
        expect(upsertRes.ok).toBe(true)
        expect(upsertRes.value.server).toMatchObject({
          name: 'live_e2e',
          transport: 'streamable-http',
          connected: true,
          toolCount: 1,
          source: 'ui',
          authKind: 'none',
        })

        // 3. Execute the registered tool against the live server
        const toolDef = harness.registeredTools.get('mcp__live_e2e__echo')
        expect(toolDef).toBeDefined()
        const toolResult = await toolDef.execute({ msg: 'hello-world' })
        expect(toolResult).toEqual({
          content: [{ type: 'text', text: 'echo:hello-world' }],
        })

        // 4. Concurrent upsert + remove serialized by per-server configStore mutex
        const [uRes, rRes] = await Promise.all([
          harness.call('servers/upsert', { name: 'live_e2e', transport: 'streamable-http', url }),
          harness.call('servers/remove', { server: 'live_e2e' }),
        ])
        expect(uRes.ok).toBe(true)
        expect(rRes).toEqual({ ok: true, value: { removed: true } })
        expect(harness.registeredTools.has('mcp__live_e2e__echo')).toBe(false)

        const statusAfter = await harness.call('servers/status', null)
        expect(statusAfter.value).toEqual([])
        expect(new ServerConfigStore().get('live_e2e')).toBeUndefined()
      } finally {
        await harness.unload()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    })
  })
})

describe('Tier A UI settings (sanitize + mask)', () => {
  it('keeps restrictive/tuning settings and still rejects privileged values', async () => {
    const { sanitizeUiServerConfig, maskUiServerConfig } = await import('../src/server-config-store')
    const cfg = sanitizeUiServerConfig({
      transport: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      allowAppMessages: 'deny',
      elicitation: 'deny',
      maxMessageBytes: 1024.9,
      reconnectOptions: { maxRetries: 2, initialDelayMs: 0 },
    })!
    expect(cfg.allowAppMessages).toBe('deny')
    expect(cfg.elicitation).toBe('deny')
    expect(cfg.maxMessageBytes).toBe(1024)
    expect(cfg.reconnectOptions).toEqual({ maxRetries: 2 })
    const masked = maskUiServerConfig('s', cfg)
    expect(masked).toMatchObject({ allowAppMessages: 'deny', elicitation: 'deny', maxMessageBytes: 1024, reconnectOptions: { maxRetries: 2 } })

    const escalated = sanitizeUiServerConfig({
      transport: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      allowAppMessages: 'allow',
      elicitation: 'all',
      allowedVars: ['X'],
      allowedPermissions: ['camera'],
    })!
    expect(escalated.allowAppMessages).toBe('approve')
    expect(escalated.elicitation).toBe('form')
    expect(escalated.allowedVars).toEqual([])
    expect(escalated.allowedPermissions).toEqual([])
  })
})

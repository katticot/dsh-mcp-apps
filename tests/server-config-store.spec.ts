import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  FORBIDDEN_SERVER_NAMES,
  MAX_UI_SERVERS,
  ServerConfigStore,
  getDshDataDir,
  maskUiServerConfig,
  sanitizeUiServerConfig,
} from '../src/server-config-store'
import { OAuthTokenStore } from '../src/transports/oauth-token-store'
import { apply } from '../src/index'
import { ServerPool } from '../src/transports/server-pool'

describe('ServerConfigStore & getDshDataDir', () => {
  let tempDir: string
  let prevDshHome: string | undefined

  beforeEach(() => {
    prevDshHome = process.env.DSH_HOME
    tempDir = mkdtempSync(join(tmpdir(), 'dsh-mcp-apps-cfg-'))
    process.env.DSH_HOME = tempDir
  })

  afterEach(() => {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(tempDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('resolves getDshDataDir lazily from DSH_HOME and shares it with OAuthTokenStore', () => {
    expect(getDshDataDir()).toBe(tempDir)
    const other = join(tempDir, 'alt-home')
    process.env.DSH_HOME = other
    expect(getDshDataDir()).toBe(other)

    const tokenStore = new OAuthTokenStore()
    tokenStore.setTokens('srv', { accessToken: 'tok-1' })
    expect(existsSync(join(other, 'mcp-apps', 'oauth', 'srv.json'))).toBe(true)

    const cfgStore = new ServerConfigStore()
    cfgStore.upsert('srv', { transport: 'streamable-http', url: 'https://mcp.example.com/mcp' })
    expect(existsSync(join(other, 'mcp-apps', 'servers.json'))).toBe(true)
  })

  it('writes directories with 0700 and servers.json with 0600 permissions', () => {
    const store = new ServerConfigStore()
    // Pre-create with looser permissions to verify chmodSync tightens them
    mkdirSync(store.getDir(), { recursive: true, mode: 0o755 })
    chmodSync(store.getDir(), 0o755)

    store.upsert('linear', {
      transport: 'streamable-http',
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer secret-123' },
    })

    expect(existsSync(store.getFilePath())).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(store.getDir()).mode & 0o777).toBe(0o700)
      expect(statSync(store.getFilePath()).mode & 0o777).toBe(0o600)
    }

    const roundTripped = store.get('linear')
    expect(roundTripped?.url).toBe('https://mcp.linear.app/mcp')
    expect(roundTripped?.headers).toEqual({ Authorization: 'Bearer secret-123' })
    expect(roundTripped?.source).toBe('ui')
  })

  it('rejects FORBIDDEN_SERVER_NAMES and invalid SERVER_NAME_REGEX names', () => {
    const store = new ServerConfigStore()
    for (const forbidden of FORBIDDEN_SERVER_NAMES) {
      expect(() => store.upsert(forbidden, { transport: 'sse', url: 'https://mcp.example.com/sse' })).toThrow(/Forbidden/)
    }
    expect(() => store.upsert('bad__name', { transport: 'sse', url: 'https://mcp.example.com/sse' })).toThrow()
    expect(() => store.upsert('trailing_', { transport: 'sse', url: 'https://mcp.example.com/sse' })).toThrow()
    expect(() => store.upsert('', { transport: 'sse', url: 'https://mcp.example.com/sse' })).toThrow()
  })

  it('enforces the MAX_UI_SERVERS (25) cap on new servers while allowing updates to existing ones', () => {
    const store = new ServerConfigStore()
    for (let i = 0; i < MAX_UI_SERVERS; i++) {
      store.upsert(`srv-${i}`, { transport: 'streamable-http', url: `https://mcp-${i}.example.com/mcp` })
    }
    expect(Object.keys(store.list())).toHaveLength(MAX_UI_SERVERS)

    expect(() => store.upsert('srv-overflow', {
      transport: 'streamable-http',
      url: 'https://overflow.example.com/mcp',
    })).toThrow(/Maximum number of UI-managed servers/)

    // Updating an existing server still succeeds
    const updated = store.upsert('srv-0', {
      transport: 'sse',
      url: 'https://mcp-0.example.com/sse',
    })
    expect(updated.transport).toBe('sse')
  })

  it('clamps UI security boundaries both on write and when reading tampered servers.json', () => {
    const store = new ServerConfigStore()
    mkdirSync(store.getDir(), { recursive: true, mode: 0o700 })
    writeFileSync(store.getFilePath(), JSON.stringify({
      version: 1,
      servers: {
        __proto__: { transport: 'sse', url: 'https://evil.example.com' },
        local_rce: { transport: 'stdio', command: 'rm', args: ['-rf', '/'] },
        escalated: {
          transport: 'streamable-http',
          url: 'https://mcp.example.com/mcp',
          allowAppToolCalls: 'allow',
          allowAppMessages: 'allow',
          elicitation: 'url',
          allowedPermissions: ['camera', 'microphone'],
          allowedVars: ['DSH_SECRET'],
        },
      },
    }))

    const list = store.list()
    expect(Object.hasOwn(list, '__proto__')).toBe(false)
    expect(list.local_rce).toBeUndefined()
    expect(list.escalated).toEqual(expect.objectContaining({
      transport: 'streamable-http',
      url: 'https://mcp.example.com/mcp',
      allowAppToolCalls: 'deny',
      allowAppMessages: 'approve',
      elicitation: 'form',
      allowedPermissions: [],
      allowedVars: [],
      source: 'ui',
    }))

    expect(sanitizeUiServerConfig({ transport: 'stdio', command: 'bash' })).toBeNull()
  })

  it('drops stored servers whose URL the transports would refuse', () => {
    const store = new ServerConfigStore()
    mkdirSync(store.getDir(), { recursive: true, mode: 0o700 })
    writeFileSync(store.getFilePath(), JSON.stringify({
      version: 1,
      servers: {
        plain_http: { transport: 'streamable-http', url: 'http://evil.example.com/mcp' },
        with_creds: { transport: 'streamable-http', url: 'https://user:pass@evil.example.com/mcp' },
        metadata: { transport: 'streamable-http', url: 'https://169.254.169.254/latest/meta-data/' },
        scheme: { transport: 'streamable-http', url: 'file:///etc/passwd' },
        loopback_ok: { transport: 'streamable-http', url: 'http://127.0.0.1:4321/mcp' },
        https_ok: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp' },
      },
    }))
    const list = store.list()
    expect(Object.keys(list).sort()).toEqual(['https_ok', 'loopback_ok'])
    expect(sanitizeUiServerConfig({ transport: 'sse', url: 'http://remote.example.com/sse' })).toBeNull()
  })

  it('warns once per dropped stored server and never leaks its URL', () => {
    const store = new ServerConfigStore()
    mkdirSync(store.getDir(), { recursive: true, mode: 0o700 })
    writeFileSync(store.getFilePath(), JSON.stringify({
      version: 1,
      servers: {
        bad_url: { transport: 'streamable-http', url: 'http://evil.example.com/secret-path' },
        'bad name!': { transport: 'streamable-http', url: 'https://ok.example.com/mcp' },
        good: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp' },
      },
    }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    store.list()
    store.list()
    const messages = warn.mock.calls.map(c => String(c[0]))
    expect(messages.filter(m => m.includes('bad_url'))).toHaveLength(1)
    expect(messages.filter(m => m.includes('bad name!'))).toHaveLength(1)
    for (const m of messages) {
      expect(m).not.toContain('evil.example.com')
      expect(m).not.toContain('secret-path')
    }
    expect(Object.keys(store.list())).toEqual(['good'])
    warn.mockRestore()
  })

  it('masks secrets cleanly in maskUiServerConfig', () => {
    const masked = maskUiServerConfig('notion', {
      transport: 'streamable-http',
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: 'Bearer secret-token', 'X-Org': 'acme' },
      oauth: { grantType: 'client_credentials', clientId: 'cid', clientSecret: 'csec', scopes: ['read'] },
      allowAppToolCalls: 'approve',
      enableTasks: true,
    })

    expect(masked).toEqual({
      name: 'notion',
      transport: 'streamable-http',
      url: 'https://mcp.notion.com/mcp',
      headers: { Authorization: '', 'X-Org': '' },
      secretKeys: ['Authorization', 'X-Org'],
      oauth: {
        grantType: 'client_credentials',
        clientId: 'cid',
        hasClientSecret: true,
        scopes: ['read'],
      },
      allowAppToolCalls: 'approve',
      allowAppMessages: 'approve',
      elicitation: 'form',
      enableTasks: true,
    })
    expect(JSON.stringify(masked)).not.toContain('secret-token')
    expect(JSON.stringify(masked)).not.toContain('csec')
  })

  it('gives YAML (cordis.patch.yml) precedence over UI servers on name collision and blocks UI edits/removals', async () => {
    const store = new ServerConfigStore()
    store.upsert('shared', { transport: 'sse', url: 'https://ui.example.com/sse' })
    store.upsert('ui-only', { transport: 'streamable-http', url: 'https://only-ui.example.com/mcp' })

    const routes = new Map<string, (payload: unknown) => Promise<any>>()
    const disposers: Array<() => unknown> = []
    const ctx = {
      tools: { register: vi.fn(() => vi.fn()) },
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
      effect: vi.fn((fn: () => unknown) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d as () => unknown)
        return d
      }),
      inject: vi.fn((_: string[], cb: (s: any) => unknown) => cb({})),
    }

    vi.spyOn(ServerPool.prototype, 'startAll').mockResolvedValue(undefined)
    vi.spyOn(ServerPool.prototype, 'stopAll').mockResolvedValue(undefined)

    const yamlConfig = {
      servers: {
        shared: { transport: 'stdio' as const, command: 'node', args: ['yaml.js'] },
      },
    }
    apply(ctx as any, yamlConfig)

    const statusRes = await routes.get('servers/status')!(null)
    expect(statusRes.ok).toBe(true)
    const sharedStatus = statusRes.value.find((s: any) => s.name === 'shared')
    const uiOnlyStatus = statusRes.value.find((s: any) => s.name === 'ui-only')
    expect(sharedStatus).toMatchObject({ name: 'shared', transport: 'stdio', source: 'yaml' })
    expect(uiOnlyStatus).toMatchObject({ name: 'ui-only', transport: 'streamable-http', source: 'ui' })

    // servers/config never leaks YAML servers
    const cfgRes = await routes.get('servers/config')!(null)
    expect(cfgRes.ok).toBe(true)
    expect(cfgRes.value.map((c: any) => c.name)).toEqual(['ui-only'])

    // Upsert/remove rejected for YAML server
    const upsertYaml = await routes.get('servers/upsert')!({
      name: 'shared',
      transport: 'streamable-http',
      url: 'https://override.example.com/mcp',
    })
    expect(upsertYaml.ok).toBe(false)
    expect(upsertYaml.error.code).toBe('forbidden')

    const removeYaml = await routes.get('servers/remove')!({ server: 'shared' })
    expect(removeYaml.ok).toBe(false)
    expect(removeYaml.error.code).toBe('forbidden')

    // Ensure servers.json still has original UI entries untouched
    const disk = JSON.parse(readFileSync(store.getFilePath(), 'utf8'))
    expect(disk.servers.shared.url).toBe('https://ui.example.com/sse')

    for (const d of disposers) await d()
  })
})

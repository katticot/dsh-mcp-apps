import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** Stable default so a dynamically registered redirect URI survives DSH restarts. */
export const DEFAULT_OAUTH_LOOPBACK_PORT = 53682
export const OAUTH_CALLBACK_PATH = '/api/mcp-apps/oauth/callback'

export type OAuthCallbackHandler = (rawUrl: string) => Promise<{ status: number; html: string }>

/**
 * Host-owned loopback listener for the OAuth redirect. It binds 127.0.0.1 only
 * and the redirect URI it yields comes from this process, never from a
 * request, so it keeps the anti-spoofing rule that `externalUrl` enforces
 * without making the user edit YAML. `state`/PKCE are validated by the handler.
 */
export class OAuthLoopback {
  private server: Server | undefined
  private starting: Promise<string> | undefined
  private baseUrl: string | undefined
  /** Bumped by `close()` so a bind that was already in flight cannot publish. */
  private generation = 0
  /** True while `close()` is draining binds; a start during it must not publish. */
  private closing = false

  constructor(
    private readonly handler: () => OAuthCallbackHandler | undefined,
    private readonly preferredPort: number = DEFAULT_OAUTH_LOOPBACK_PORT
  ) {}

  /** Starts the listener if needed and returns `http://127.0.0.1:<port>`. */
  ensure(): Promise<string> {
    if (this.baseUrl) return Promise.resolve(this.baseUrl)
    this.starting ??= this.start().catch(err => {
      this.starting = undefined
      throw err
    })
    return this.starting
  }

  private async start(): Promise<string> {
    const generation = ++this.generation
    const ports = this.preferredPort === 0 ? [0] : [this.preferredPort, 0]
    let server: Server | undefined
    let lastError: unknown
    // Bind first, decide after: an invalidation must not send the loop round
    // once more and leave a second, immediately closed, listener behind.
    for (const port of ports) {
      try {
        server = await this.listen(port)
        break
      } catch (err) {
        lastError = err
      }
    }
    if (!server) {
      throw new Error(`Could not start the OAuth callback listener: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
    }
    // `close()` may have landed while this bind was in flight; publishing the
    // listener now would leave it bound with no way to reach it again.
    if (this.closing || generation !== this.generation) {
      await new Promise<void>(resolve => server!.close(() => resolve()))
      throw new Error('OAuth callback listener was closed while starting')
    }
    this.server = server
    const { port: bound } = server.address() as AddressInfo
    this.baseUrl = `http://127.0.0.1:${bound}`
    return this.baseUrl
  }

  private listen(port: number): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => { void this.handle(req, res) })
      server.once('error', reject)
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject)
        server.unref()
        resolve(server)
      })
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = req.headers.host ?? ''
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    // Host check blocks DNS-rebinding; only the exact callback path is served.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) || url.pathname !== OAUTH_CALLBACK_PATH) {
      res.writeHead(404).end()
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(405).end()
      return
    }
    const handler = this.handler()
    if (!handler) {
      res.writeHead(503).end()
      return
    }
    try {
      const { status, html } = await handler(req.url ?? '/')
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
    } catch {
      res.writeHead(500).end()
    }
  }

  async close(): Promise<void> {
    // Invalidate any bind in flight first: `start()` checks `closing`/generation
    // after its listen() resolves and closes itself instead of publishing.
    this.generation++
    this.closing = true
    try {
      // Drain every bind, not just the first: an `ensure()` can land in the same
      // microtask one rejects in, and publishing that one would survive close().
      // shortcut: capped at 8 drains, upgrade if concurrent ensure() during close
      // becomes reachable from more than the single guarded caller it has today.
      for (let guard = 0; guard < 8 && this.starting; guard++) {
        const current = this.starting
        await current.catch(() => void 0)
        if (this.starting === current) this.starting = undefined
      }
      this.baseUrl = undefined
      const server = this.server
      this.server = undefined
      if (server) await new Promise<void>(resolve => server.close(() => resolve()))
    } finally {
      this.closing = false
    }
  }
}

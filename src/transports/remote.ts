import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { discoverOAuthServerInfo } from '@modelcontextprotocol/sdk/client/auth.js'
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { expandEnvVars, type RemoteServerConfig } from '../config'
import { DEFAULT_MAX_MESSAGE_BYTES } from '../constants'

export { DEFAULT_MAX_MESSAGE_BYTES }

const LF = 0x0a
const CR = 0x0d
const PROBE_TIMEOUT_MS = 5000
const MAX_PROBE_BODY_BYTES = 1024 * 1024
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const CROSS_ORIGIN_SAFE_HEADERS = new Set(['accept', 'content-type', 'content-length', 'user-agent', 'mcp-protocol-version'])
const BLOCKED_METADATA_HOSTS = new Set(['metadata.google.internal', 'metadata.goog'])
const BENIGN_DNS_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'])

export type LookupFn = (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>

export type ProbeAuthKind = 'none' | 'oauth-dcr' | 'oauth-static' | 'header'

export interface ProbeRemoteServerOptions {
  signal?: AbortSignal
  hasExternalUrl?: boolean
  fetchFn?: FetchLike
  lookup?: LookupFn
}

export interface ProbeRemoteServerResult {
  ok: boolean
  transport?: 'streamable-http' | 'sse'
  auth: ProbeAuthKind
  hasExternalUrl: boolean
  serverName?: string
  error?: string
}

export class SsrfValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SsrfValidationError'
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    octets.push(num)
  }
  return octets as [number, number, number, number]
}

function isForbiddenIpv4(octets: [number, number, number, number], allowLoopback: boolean): boolean {
  const [a, b] = octets
  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return true
  // 127.0.0.0/8 (loopback)
  if (a === 127 && !allowLoopback) return true
  return false
}

function expandIpv6Groups(ip: string): number[] | null {
  const zoneIndex = ip.indexOf('%')
  const clean = (zoneIndex === -1 ? ip : ip.slice(0, zoneIndex)).toLowerCase()
  const halves = clean.split('::')
  if (halves.length > 2) return null

  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const v4 = parseIpv4Octets(token)
        if (!v4) return null
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }

  const left = parseSide(halves[0] ?? '')
  if (!left) return null
  if (halves.length === 1) {
    return left.length === 8 ? left : null
  }
  const right = parseSide(halves[1] ?? '')
  if (!right) return null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

export function isForbiddenIp(ip: string, options?: { allowLoopback?: boolean }): boolean {
  const allowLoopback = options?.allowLoopback === true
  const bare = ip.replace(/^\[|\]$/g, '').toLowerCase()
  const zoneStripped = bare.split('%')[0] ?? bare
  const family = isIP(zoneStripped)
  if (family === 4) {
    const octets = parseIpv4Octets(zoneStripped)
    return octets ? isForbiddenIpv4(octets, allowLoopback) : true
  }
  if (family === 6) {
    const groups = expandIpv6Groups(bare)
    if (!groups) return true
    const isAllZero = groups.every(g => g === 0)
    if (isAllZero) return true
    const isLoopbackV6 = groups.slice(0, 7).every(g => g === 0) && groups[7] === 1
    if (isLoopbackV6) return !allowLoopback
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    const isV4Mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
    if (isV4Mapped) {
      const octets: [number, number, number, number] = [
        (groups[6]! >> 8) & 0xff,
        groups[6]! & 0xff,
        (groups[7]! >> 8) & 0xff,
        groups[7]! & 0xff,
      ]
      return isForbiddenIpv4(octets, allowLoopback)
    }
    // fe80::/10 (link-local)
    if (groups[0]! >= 0xfe80 && groups[0]! <= 0xfebf) return true
    // ff00::/8 (multicast)
    if (groups[0]! >= 0xff00) return true
    // fd00:ec2::254 (AWS EC2 IPv6 metadata)
    if (groups[0] === 0xfd00 && groups[1] === 0x0ec2 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && groups[6] === 0 && groups[7] === 0x0254) {
      return true
    }
    return false
  }
  return true
}

export function validateRemoteUrlSyntax(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new SsrfValidationError('Invalid remote server URL')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SsrfValidationError(`Unsupported URL scheme "${url.protocol}" (only https:// or loopback http:// is allowed)`)
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const loopback = isLoopbackHostname(hostname)
  if (url.protocol === 'http:' && !loopback) {
    throw new SsrfValidationError(`Insecure transport: http:// is forbidden except on loopback (${url.hostname})`)
  }
  if (url.username || url.password) {
    throw new SsrfValidationError('URLs with embedded credentials are not allowed')
  }
  if (BLOCKED_METADATA_HOSTS.has(hostname)) {
    throw new SsrfValidationError(`Blocked metadata hostname (${url.hostname})`)
  }
  if (isIP(hostname) !== 0 && isForbiddenIp(hostname, { allowLoopback: loopback })) {
    throw new SsrfValidationError(`Blocked IP address (${hostname})`)
  }
  return url
}

export async function validateRemoteUrl(rawUrl: string, options?: { lookup?: LookupFn }): Promise<URL> {
  const url = validateRemoteUrlSyntax(rawUrl)
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const loopback = isLoopbackHostname(hostname)

  if (isIP(hostname) === 0 && !loopback) {
    const lookupFn = options?.lookup ?? (dnsLookup as unknown as LookupFn)
    try {
      const addresses = await lookupFn(hostname, { all: true })
      for (const entry of addresses) {
        if (isForbiddenIp(entry.address, { allowLoopback: false })) {
          throw new SsrfValidationError(`Blocked resolved IP address (${entry.address}) for host "${hostname}"`)
        }
      }
    } catch (err) {
      if (err instanceof SsrfValidationError) throw err
      const code = (err as { code?: string })?.code
      if (!code || !BENIGN_DNS_ERROR_CODES.has(code)) {
        throw err
      }
    }
  }
  return url
}

export function createSsrfGuardedFetch(
  baseFetch: FetchLike = fetch,
  options?: { lookup?: LookupFn; maxRedirects?: number }
): FetchLike {
  const maxRedirects = options?.maxRedirects ?? MAX_REDIRECTS
  return async (input, init) => {
    let currentUrl = typeof input === 'string' ? input : input.toString()
    let currentInit: RequestInit = { ...(init ?? {}), redirect: 'manual' }
    const initialOrigin = (await validateRemoteUrl(currentUrl, options)).origin

    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      const response = await baseFetch(currentUrl, currentInit)
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response
      }
      const location = response.headers.get('location')
      if (!location) {
        return response
      }
      if (redirects >= maxRedirects) {
        throw new SsrfValidationError(`Too many redirects (>${maxRedirects})`)
      }
      await response.body?.cancel().catch(() => void 0)
      const nextUrl = new URL(location, currentUrl).toString()
      const validatedNext = await validateRemoteUrl(nextUrl, options)

      const method = (currentInit.method ?? 'GET').toUpperCase()
      const switchToGet = response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')
      const nextHeaders = new Headers(currentInit.headers)
      if (validatedNext.origin !== initialOrigin) {
        for (const key of [...nextHeaders.keys()]) {
          if (!CROSS_ORIGIN_SAFE_HEADERS.has(key.toLowerCase())) {
            nextHeaders.delete(key)
          }
        }
      }
      if (switchToGet) {
        nextHeaders.delete('content-type')
        nextHeaders.delete('content-length')
      }
      currentUrl = validatedNext.toString()
      currentInit = {
        ...currentInit,
        method: switchToGet ? 'GET' : method,
        body: switchToGet ? undefined : currentInit.body,
        headers: nextHeaders,
        redirect: 'manual',
      }
    }
    throw new SsrfValidationError(`Too many redirects (>${maxRedirects})`)
  }
}

/**
 * Wraps a `fetch` implementation so that response bodies are read through a
 * byte-counting stream that errors once a single "message" exceeds
 * `maxMessageBytes`. Counts actual bytes (not string length).
 *
 * For a plain (non-streaming) response, the whole body is one message, so
 * the running count is never reset. For `text/event-stream` responses the
 * stream never ends for the lifetime of the connection, so instead of
 * capping the total stream we cap the size of each individual SSE event:
 * the byte count resets every time a blank-line event boundary (`\n\n` /
 * `\r\n\r\n`) is seen.
 */
export function createByteCappedFetch(baseFetch: FetchLike, maxMessageBytes: number): FetchLike {
  return async (url, init) => {
    const response = await baseFetch(url, init)
    if (!response.body) return response

    const contentType = response.headers.get('content-type') ?? ''
    const isEventStream = contentType.includes('text/event-stream')
    const reader = response.body.getReader()

    let messageBytes = 0
    let consecutiveNewlines = 0

    const capped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let result: ReadableStreamReadResult<Uint8Array>
        try {
          result = await reader.read()
        } catch (err) {
          controller.error(err)
          return
        }
        if (result.done) {
          controller.close()
          return
        }
        const value = result.value

        if (!isEventStream) {
          messageBytes += value.byteLength
          if (messageBytes > maxMessageBytes) {
            const err = new Error(`Response body exceeded maximum message size of ${maxMessageBytes} bytes`)
            controller.error(err)
            await reader.cancel(err).catch(() => void 0)
            return
          }
          controller.enqueue(value)
          return
        }

        for (let i = 0; i < value.length; i++) {
          const byte = value[i]
          messageBytes++
          if (byte === LF) {
            consecutiveNewlines++
            if (consecutiveNewlines >= 2) {
              messageBytes = 0
            }
          } else if (byte !== CR) {
            consecutiveNewlines = 0
          }
          if (messageBytes > maxMessageBytes) {
            const err = new Error(`SSE event exceeded maximum message size of ${maxMessageBytes} bytes`)
            controller.error(err)
            await reader.cancel(err).catch(() => void 0)
            return
          }
        }
        controller.enqueue(value)
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    })

    return new Response(capped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}

function extractResourceMetadataUrl(wwwAuthenticate: string | null): URL | undefined {
  if (!wwwAuthenticate) return undefined
  const match = wwwAuthenticate.match(/resource_metadata="([^"]+)"/i)
  if (!match?.[1]) return undefined
  try {
    return validateRemoteUrlSyntax(match[1])
  } catch {
    return undefined
  }
}

async function detectAuthFromUnauthorized(
  serverUrl: string,
  response: Response,
  guardedFetch: FetchLike,
  lookup?: LookupFn
): Promise<ProbeAuthKind> {
  const resourceMetadataUrl = extractResourceMetadataUrl(response.headers.get('www-authenticate'))
  if (resourceMetadataUrl) {
    try {
      await validateRemoteUrl(resourceMetadataUrl.toString(), { lookup })
    } catch (err) {
      if (err instanceof SsrfValidationError) throw err
    }
  }
  try {
    const info = await discoverOAuthServerInfo(serverUrl, {
      resourceMetadataUrl,
      fetchFn: guardedFetch,
    })
    if (info.authorizationServerMetadata) {
      return info.authorizationServerMetadata.registration_endpoint ? 'oauth-dcr' : 'oauth-static'
    }
  } catch (err) {
    if (err instanceof SsrfValidationError) throw err
  }
  return 'header'
}

async function parseInitializeServerName(response: Response): Promise<{ valid: boolean; serverName?: string }> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!response.body) {
    return { valid: true }
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < MAX_PROBE_BODY_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (contentType.includes('text/event-stream')) {
        if (text.includes('\n\n') || text.includes('\r\n\r\n')) {
          break
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => void 0)
  }

  let jsonText = text.trim()
  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trim())
    jsonText = dataLines.join('\n').trim()
  }
  if (!jsonText) return { valid: true }
  try {
    const parsed = JSON.parse(jsonText) as { result?: { serverInfo?: { name?: unknown } } }
    if (parsed && typeof parsed === 'object' && 'result' in parsed) {
      const serverName = typeof parsed.result?.serverInfo?.name === 'string'
        ? parsed.result.serverInfo.name
        : undefined
      return { valid: true, serverName }
    }
  } catch {
    // Non-JSON 200 response shouldn't claim streamable-http if it wasn't MCP JSON-RPC
    return { valid: false }
  }
  return { valid: false }
}

/**
 * Probes a remote MCP server URL to determine transport (`streamable-http` vs
 * `sse`) and authentication requirements (`none`, `oauth-dcr`, `oauth-static`,
 * or `header`), enforcing SSRF rules and a 5s timeout.
 */
export async function probeRemoteServer(
  rawUrl: string,
  signalOrOptions?: AbortSignal | ProbeRemoteServerOptions
): Promise<ProbeRemoteServerResult> {
  const opts: ProbeRemoteServerOptions = signalOrOptions instanceof AbortSignal
    ? { signal: signalOrOptions }
    : (signalOrOptions ?? {})
  const hasExternalUrl = opts.hasExternalUrl === true
  const baseFetch = opts.fetchFn ?? fetch

  await validateRemoteUrl(rawUrl, { lookup: opts.lookup })

  const timeoutSignal = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal
  const guardedFetch = createSsrfGuardedFetch(baseFetch, { lookup: opts.lookup })
  const version = typeof __PKG_VERSION__ !== 'undefined' ? __PKG_VERSION__ : '0.0.0'

  let lastError: string | undefined

  try {
    const initResponse = await guardedFetch(rawUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'dsh-mcp-apps', version },
        },
      }),
      signal,
    })

    if (initResponse.status === 401 || initResponse.status === 403) {
      await initResponse.body?.cancel().catch(() => void 0)
      const auth = await detectAuthFromUnauthorized(rawUrl, initResponse, guardedFetch, opts.lookup)
      return { ok: true, transport: 'streamable-http', auth, hasExternalUrl }
    }

    if (initResponse.ok) {
      const parsed = await parseInitializeServerName(initResponse)
      if (parsed.valid) {
        return {
          ok: true,
          transport: 'streamable-http',
          auth: 'none',
          hasExternalUrl,
          ...(parsed.serverName ? { serverName: parsed.serverName } : {}),
        }
      }
      lastError = 'Server responded with unexpected content for Streamable HTTP initialize'
    } else {
      await initResponse.body?.cancel().catch(() => void 0)
      lastError = `HTTP ${initResponse.status}`
    }
  } catch (err) {
    if (err instanceof SsrfValidationError) throw err
    lastError = err instanceof Error ? err.message : String(err)
  }

  // Fallback: legacy SSE endpoint (GET with Accept: text/event-stream)
  try {
    const sseResponse = await guardedFetch(rawUrl, {
      method: 'GET',
      headers: { accept: 'text/event-stream' },
      signal,
    })

    if (sseResponse.status === 401 || sseResponse.status === 403) {
      await sseResponse.body?.cancel().catch(() => void 0)
      const auth = await detectAuthFromUnauthorized(rawUrl, sseResponse, guardedFetch, opts.lookup)
      return { ok: true, transport: 'sse', auth, hasExternalUrl }
    }

    const contentType = (sseResponse.headers.get('content-type') ?? '').toLowerCase()
    await sseResponse.body?.cancel().catch(() => void 0)
    if (sseResponse.ok && contentType.includes('text/event-stream')) {
      return { ok: true, transport: 'sse', auth: 'none', hasExternalUrl }
    }
    lastError = lastError ?? `HTTP ${sseResponse.status}`
  } catch (err) {
    if (err instanceof SsrfValidationError) throw err
    lastError = err instanceof Error ? err.message : String(err)
  }

  return {
    ok: false,
    auth: 'none',
    hasExternalUrl,
    error: lastError ?? 'Could not reach MCP server',
  }
}

export function createRemoteTransport(config: RemoteServerConfig, authProvider?: OAuthClientProvider, signal?: AbortSignal): Transport {
  const isUi = config.source === 'ui'
  const url = isUi ? validateRemoteUrlSyntax(config.url) : new URL(config.url)
  // URL.hostname keeps the brackets around an IPv6 literal (e.g. "[::1]");
  // strip them so bare-host comparisons work.
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const isLoopback = isLoopbackHostname(hostname)

  if (url.protocol === 'http:' && !isLoopback) {
    throw new Error(`Insecure transport: http:// is forbidden except on loopback (${url.hostname})`)
  }

  // UI-managed servers never perform ${VAR} expansion on headers.
  const expandedHeaders = isUi
    ? { ...(config.headers ?? {}) }
    : expandEnvVars(config.headers, process.env, new Set(config.allowedVars))
  const maxMessageBytes = config.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES
  const baseFetch = isUi ? createSsrfGuardedFetch(fetch) : fetch
  const cappedFetch = createByteCappedFetch(baseFetch, maxMessageBytes)
  const requestInit = {
    headers: expandedHeaders,
    signal,
  }

  switch (config.transport) {
    case 'streamable-http':
      return new StreamableHTTPClientTransport(url, {
        requestInit,
        fetch: cappedFetch,
        authProvider,
      })

    case 'sse':
      return new SSEClientTransport(url, {
        requestInit,
        eventSourceInit: {
          fetch: cappedFetch,
        },
        fetch: cappedFetch,
        authProvider,
      })

    default:
      throw new Error(`Unsupported remote transport: ${(config as { transport: string }).transport}`)
  }
}

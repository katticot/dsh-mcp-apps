import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  FORBIDDEN_SERVER_NAMES,
  SERVER_NAME_REGEX,
  type OAuthOptions,
  type ReconnectOptions,
  type RemoteServerConfig,
} from './config'
import { validateRemoteUrlSyntax } from './transports/remote'

export { FORBIDDEN_SERVER_NAMES, SERVER_NAME_REGEX }

export const MAX_UI_SERVERS = 25

export type ServerSource = 'yaml' | 'ui'

export interface MaskedOAuthConfig {
  grantType: 'authorization_code' | 'client_credentials'
  clientId?: string
  hasClientSecret: boolean
  scopes?: string[]
}

export interface MaskedUiServerConfig {
  name: string
  transport: 'sse' | 'streamable-http'
  url: string
  headers: Record<string, string>
  secretKeys: string[]
  oauth?: true | MaskedOAuthConfig
  toolCallTimeoutMs?: number
  allowAppToolCalls: 'deny' | 'approve'
  allowAppMessages: 'deny' | 'approve'
  elicitation: 'deny' | 'form'
  enableTasks: boolean
  maxMessageBytes?: number
  reconnectOptions?: ReconnectOptions
  hasExternalUrl?: boolean
}

interface StoredConfigFile {
  version: 1
  servers: Record<string, RemoteServerConfig>
}

/**
 * Resolves the DSH data directory lazily on every call (not at module load)
 * so tests and callers can override `DSH_HOME` or `homedir()` dynamically.
 */
export function getDshDataDir(): string {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function validateServerName(name: string): void {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Server name is required')
  }
  if (FORBIDDEN_SERVER_NAMES.has(name)) {
    throw new Error(`Forbidden server name: "${name}"`)
  }
  if (!SERVER_NAME_REGEX.test(name)) {
    throw new Error('Server name must contain only letters, digits, "-" or "_", with no "__" or trailing "_"')
  }
}

function sanitizeHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || FORBIDDEN_SERVER_NAMES.has(key)) continue
    if (typeof value !== 'string') continue
    if (/[\r\n\0]/.test(key) || /[\r\n\0]/.test(value)) continue
    out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeOAuth(raw: unknown): true | OAuthOptions | undefined {
  if (raw === undefined || raw === false) return undefined
  if (raw === true) return true
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const grantType = obj.grantType === 'client_credentials' ? 'client_credentials' : 'authorization_code'
  const clientId = typeof obj.clientId === 'string' && obj.clientId.trim() ? obj.clientId.trim() : undefined
  const clientSecret = typeof obj.clientSecret === 'string' && obj.clientSecret.length > 0 ? obj.clientSecret : undefined
  const scopes = Array.isArray(obj.scopes)
    ? obj.scopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map(s => s.trim())
    : undefined
  if (!clientId && !clientSecret && (!scopes || scopes.length === 0) && grantType === 'authorization_code') {
    return true
  }
  return {
    grantType,
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(scopes && scopes.length > 0 ? { scopes } : {}),
  }
}

function sanitizeReconnectOptions(raw: unknown): ReconnectOptions | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const out: ReconnectOptions = {}
  if (typeof obj.maxRetries === 'number' && Number.isFinite(obj.maxRetries) && obj.maxRetries >= 0) {
    out.maxRetries = obj.maxRetries
  }
  if (typeof obj.initialDelayMs === 'number' && Number.isFinite(obj.initialDelayMs) && obj.initialDelayMs >= 1) {
    out.initialDelayMs = obj.initialDelayMs
  }
  if (typeof obj.maxDelayMs === 'number' && Number.isFinite(obj.maxDelayMs) && obj.maxDelayMs >= 1) {
    out.maxDelayMs = obj.maxDelayMs
  }
  if (typeof obj.backoffFactor === 'number' && Number.isFinite(obj.backoffFactor) && obj.backoffFactor >= 1) {
    out.backoffFactor = obj.backoffFactor
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Normalizes and enforces UI security boundaries on a remote server config.
 * Used on both writes (`upsert`) and reads from disk so a hand-edited
 * `servers.json` cannot escalate privileges (no `stdio`, no `allowedVars`,
 * no `allowAppToolCalls: 'allow'`, no `allowAppMessages: 'allow'`, no URL
 * elicitation, no `allowedPermissions`). Tier A settings that only restrict or
 * tune (`deny`/`approve`/`form`, timeouts, reconnect, message size) are kept.
 */
export function sanitizeUiServerConfig(raw: unknown): RemoteServerConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.transport !== 'sse' && obj.transport !== 'streamable-http') return null
  if (typeof obj.url !== 'string' || obj.url.trim().length === 0) return null
  // Same rule the import path and every transport apply, enforced on the read
  // path too: a hand-edited servers.json must not smuggle in `http://` off
  // loopback, embedded credentials, or a cloud-metadata host.
  try {
    validateRemoteUrlSyntax(obj.url.trim())
  } catch {
    return null
  }

  const headers = sanitizeHeaders(obj.headers)
  const oauth = sanitizeOAuth(obj.oauth)
  const toolCallTimeoutMs = typeof obj.toolCallTimeoutMs === 'number' && Number.isFinite(obj.toolCallTimeoutMs) && obj.toolCallTimeoutMs >= 1
    ? Math.floor(obj.toolCallTimeoutMs)
    : undefined
  const allowAppToolCalls: 'deny' | 'approve' = obj.allowAppToolCalls === 'approve' ? 'approve' : 'deny'
  const allowAppMessages: 'deny' | 'approve' = obj.allowAppMessages === 'deny' ? 'deny' : 'approve'
  const elicitation: 'deny' | 'form' = obj.elicitation === 'deny' ? 'deny' : 'form'
  const maxMessageBytes = typeof obj.maxMessageBytes === 'number' && Number.isFinite(obj.maxMessageBytes) && obj.maxMessageBytes >= 1
    ? Math.floor(obj.maxMessageBytes)
    : undefined
  const reconnectOptions = sanitizeReconnectOptions(obj.reconnectOptions)

  return {
    transport: obj.transport,
    url: obj.url.trim(),
    ...(headers ? { headers } : {}),
    ...(oauth !== undefined ? { oauth } : {}),
    ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
    allowAppToolCalls,
    allowAppMessages,
    elicitation,
    ...(maxMessageBytes !== undefined ? { maxMessageBytes } : {}),
    enableTasks: obj.enableTasks === true,
    allowedPermissions: [],
    allowedVars: [],
    reconnectOptions: reconnectOptions ?? {},
    source: 'ui',
  }
}

export function maskUiServerConfig(name: string, config: RemoteServerConfig): MaskedUiServerConfig {
  const headers: Record<string, string> = {}
  const secretKeys: string[] = []
  if (config.headers) {
    for (const key of Object.keys(config.headers)) {
      if (FORBIDDEN_SERVER_NAMES.has(key)) continue
      headers[key] = ''
      secretKeys.push(key)
    }
  }

  let oauth: MaskedUiServerConfig['oauth']
  if (config.oauth === true) {
    oauth = true
  } else if (config.oauth && typeof config.oauth === 'object') {
    oauth = {
      grantType: config.oauth.grantType === 'client_credentials' ? 'client_credentials' : 'authorization_code',
      ...(config.oauth.clientId ? { clientId: config.oauth.clientId } : {}),
      hasClientSecret: Boolean(config.oauth.clientSecret),
      ...(config.oauth.scopes && config.oauth.scopes.length > 0 ? { scopes: [...config.oauth.scopes] } : {}),
    }
  }

  return {
    name,
    transport: config.transport,
    url: config.url,
    headers,
    secretKeys,
    ...(oauth !== undefined ? { oauth } : {}),
    ...(config.toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs: config.toolCallTimeoutMs } : {}),
    allowAppToolCalls: config.allowAppToolCalls === 'approve' ? 'approve' : 'deny',
    allowAppMessages: config.allowAppMessages === 'deny' ? 'deny' : 'approve',
    elicitation: config.elicitation === 'deny' ? 'deny' : 'form',
    enableTasks: config.enableTasks === true,
    ...(config.maxMessageBytes !== undefined ? { maxMessageBytes: config.maxMessageBytes } : {}),
    ...(config.reconnectOptions && Object.keys(config.reconnectOptions).length > 0 ? { reconnectOptions: { ...config.reconnectOptions } } : {}),
  }
}

export class ServerConfigStore {
  getDir(): string {
    return join(getDshDataDir(), 'mcp-apps')
  }

  getFilePath(): string {
    return join(this.getDir(), 'servers.json')
  }

  /** Names already reported, so a poll loop does not re-log the same drop. */
  private readonly reportedDrops = new Set<string>()

  /** Names the entry, never the URL or a secret, and only once per process. */
  private warnDropped(name: string, reason: string): void {
    if (this.reportedDrops.has(name)) return
    this.reportedDrops.add(name)
    console.warn(`mcp-apps: ignoring stored server "${name}" — ${reason}`)
  }

  private ensureDir(): void {
    const dir = this.getDir()
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }

  private readAll(): Record<string, RemoteServerConfig> {
    try {
      const raw = readFileSync(this.getFilePath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<StoredConfigFile>
      const rawServers = parsed && typeof parsed === 'object' && parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)
        ? parsed.servers
        : {}
      const result: Record<string, RemoteServerConfig> = {}
      for (const [name, entry] of Object.entries(rawServers)) {
        if (FORBIDDEN_SERVER_NAMES.has(name) || !SERVER_NAME_REGEX.test(name)) {
          this.warnDropped(name, 'invalid server name')
          continue
        }
        const sanitized = sanitizeUiServerConfig(entry)
        if (sanitized) result[name] = sanitized
        else this.warnDropped(name, 'violates the UI-managed server rules (transport, URL or privileged setting)')
      }
      return result
    } catch {
      return {}
    }
  }

  private writeAll(servers: Record<string, RemoteServerConfig>): void {
    this.ensureDir()
    const finalPath = this.getFilePath()
    const tmpPath = `${finalPath}.tmp-${randomUUID()}`
    const payload: StoredConfigFile = { version: 1, servers }
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, finalPath)
  }

  list(): Record<string, RemoteServerConfig> {
    return this.readAll()
  }

  get(name: string): RemoteServerConfig | undefined {
    if (FORBIDDEN_SERVER_NAMES.has(name) || !SERVER_NAME_REGEX.test(name)) return undefined
    const all = this.readAll()
    return Object.hasOwn(all, name) ? all[name] : undefined
  }

  has(name: string): boolean {
    return this.get(name) !== undefined
  }

  upsert(name: string, config: RemoteServerConfig): RemoteServerConfig {
    validateServerName(name)
    const sanitized = sanitizeUiServerConfig(config)
    if (!sanitized) {
      throw new Error(`Invalid remote server configuration for "${name}"`)
    }
    const current = this.readAll()
    if (!Object.hasOwn(current, name) && Object.keys(current).length >= MAX_UI_SERVERS) {
      throw new Error(`Maximum number of UI-managed servers (${MAX_UI_SERVERS}) reached`)
    }
    current[name] = sanitized
    this.writeAll(current)
    return sanitized
  }

  remove(name: string): boolean {
    if (FORBIDDEN_SERVER_NAMES.has(name) || !SERVER_NAME_REGEX.test(name)) {
      throw new Error(`Invalid server name "${name}"`)
    }
    const current = this.readAll()
    if (!Object.hasOwn(current, name)) return false
    delete current[name]
    this.writeAll(current)
    return true
  }
}

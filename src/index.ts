import type { Context } from '@deepseek-ai/cordis'
import { clientRequestSchema } from '@deepseek-ai/dsh-client-connection'
import type { ConnectionRpcResult, HostConnectionFetch } from '@deepseek-ai/dsh-client-connection'
import type { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ApprovalService, ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import { Config, normalizeAppMessagesSetting, type RemoteServerConfig, type ServerConfig } from './config'
import { validateAppMessageContent, appMessageProvenancePrefix, sanitizeProvenanceName } from './app-message'
import { APP_MESSAGE_WINDOW_MS, MAX_APP_MESSAGES_PER_WINDOW } from './constants'
import { ElicitationBroker } from './elicitation-store'
import { TaskStore } from './task-store'
import { AppSessionStore } from './session-store'
import { ServerToolManager, type ToolsService } from './tool-manager'
import { ServerPool } from './transports/server-pool'
import {
  FORBIDDEN_SERVER_NAMES,
  MAX_UI_SERVERS,
  ServerConfigStore,
  maskUiServerConfig,
  validateServerName,
} from './server-config-store'
import { yamlImportBlocker } from './yaml-import'
import { SsrfValidationError, validateRemoteUrl } from './transports/remote'

export const name = 'mcp-apps'
export const inject = ['tools', 'connection']
export { Config }

declare module '@deepseek-ai/cordis' {
  interface Events {
    'ui-tools/changed': () => void
    'elicitation/changed': () => void
    'tasks/changed': () => void
  }
  interface Context {
    tools: ToolsService
  }
}

export function apply(ctx: Context, config: Config) {
  const configStore = new ServerConfigStore()
  const yamlConfigs = config.servers ?? {}
  // Every name defined in cordis.patch.yml, immutable for the life of the
  // process. `yamlServerNames` below is narrowed when a server is imported, but
  // the YAML entry itself is never deleted from disk, so removal must keep
  // testing against this set or the next start re-materialises the server.
  const yamlDefinedNames = new Set(Object.keys(yamlConfigs))
  const storedServers = configStore.list()
  // A YAML server whose settings fit the UI and that was imported (same name in the store) is shadowed by the UI copy.
  const yamlServerNames = new Set(
    Object.keys(yamlConfigs).filter(n => !(Object.hasOwn(storedServers, n) && yamlImportBlocker(yamlConfigs[n]) === null))
  )
  const mergedServers: Record<string, ServerConfig> = {}
  for (const [srvName, srvCfg] of Object.entries(storedServers)) {
    if (!yamlServerNames.has(srvName)) {
      mergedServers[srvName] = { ...srvCfg, source: 'ui' }
    }
  }
  for (const srvName of yamlServerNames) {
    const srvCfg = yamlConfigs[srvName]!
    mergedServers[srvName] = srvCfg.transport === 'stdio' ? srvCfg : { ...srvCfg, source: 'yaml' }
  }
  const effectiveConfig: Config = { ...config, servers: mergedServers }

  const sessionStore = new AppSessionStore()
  let approvalService: ApprovalService | undefined
  let agentsService: AgentRegistry | undefined
  if (typeof ctx.inject === 'function') {
    ctx.inject(['approval'], serviceCtx => {
      const service = serviceCtx?.approval
      if (!service) return
      approvalService = service
      return () => {
        if (approvalService === service) approvalService = undefined
      }
    })
    ctx.inject(['agents'], serviceCtx => {
      const service = serviceCtx?.agents
      if (!service) return
      agentsService = service
      return () => {
        if (agentsService === service) agentsService = undefined
      }
    })
  }
  const notifyUiToolsChanged = () => {
    try {
      ctx.emit('ui-tools/changed')
    } catch {
      // Ignored
    }
  }
  const notifyElicitationChanged = () => {
    try {
      ctx.emit('elicitation/changed')
    } catch {
      // Ignored
    }
  }
  const notifyTasksChanged = () => {
    try {
      ctx.emit('tasks/changed')
    } catch {
      // Ignored
    }
  }
  const elicitationBroker = new ElicitationBroker({
    policyFor: serverName => effectiveConfig.servers[serverName]?.elicitation,
    onChanged: notifyElicitationChanged,
  })
  const taskStore = new TaskStore({ onChanged: notifyTasksChanged })
  const toolManager = new ServerToolManager(ctx.tools, sessionStore, notifyUiToolsChanged, effectiveConfig.defaultTimeoutMs, elicitationBroker, taskStore)
  const pool = new ServerPool(ctx, effectiveConfig, toolManager, elicitationBroker, sessionStore, taskStore)
  const serverConfigLocks = new Map<string, Promise<unknown>>()
  const withServerConfigLock = <T>(serverName: string, fn: () => Promise<T>): Promise<T> => {
    const prior = serverConfigLocks.get(serverName)
    let run: Promise<T>
    if (prior) {
      run = prior.then(fn, fn)
    } else {
      try {
        run = fn()
      } catch (err) {
        run = Promise.reject(err)
      }
    }
    const tail = run.then(
      () => { if (serverConfigLocks.get(serverName) === tail) serverConfigLocks.delete(serverName) },
      () => { if (serverConfigLocks.get(serverName) === tail) serverConfigLocks.delete(serverName) }
    )
    serverConfigLocks.set(serverName, tail)
    return run
  }

  // Single coordinated effect: manages RPC routing, server lifecycle, and in-flight draining
  ctx.effect(() => {
    let isDraining = false
    const inFlight = new Set<Promise<unknown>>()

    type SessionResult =
      | { session: import('./session-store').AppSession }
      | { error: ReturnType<typeof failure> }

    const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
    const OAUTH_CALLBACK_HTML = (body: string) => `<!doctype html><html><body>${escapeHtml(body)}<script>window.close()</script></body></html>`

    const requireSession = (params: Record<string, unknown>): SessionResult => {
      const sessionToken = typeof params.sessionToken === 'string' ? params.sessionToken : undefined
      if (!sessionToken) {
        return { error: failure('unauthorized', 'Missing session token') }
      }
      const session = sessionStore.get(sessionToken)
      if (!session) {
        return { error: failure('unauthorized', 'Invalid or expired session token') }
      }
      if (params.server && typeof params.server === 'string' && params.server !== session.serverName) {
        return { error: failure('forbidden', 'Resource belongs to a different server') }
      }
      return { session }
    }

    const connectionFetch: HostConnectionFetch = ctx.connection.fetch
    const handleEndpoint = async (endpoint: string, payload: unknown, signal: AbortSignal): Promise<ConnectionRpcResult<unknown>> => {
      if (isDraining) {
        return failure('unavailable', 'Host plugin is unloading')
      }

      const params = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>

      const task = (async () => {
        try {
          switch (endpoint) {
            case 'tools/list-ui': {
              await pool.waitForInitialSync()
              return { ok: true as const, value: pool.getUiToolsSnapshot() }
            }

            case 'servers/status': {
              // Read-only, no session token: connection status is not
              // session-scoped and carries no secrets (see ServerStatus).
              await pool.waitForInitialSync()
              return {
                ok: true as const,
                value: pool.getStatusSnapshot().map(item => ({
                  ...item,
                  // Reported from the immutable set: an imported server is
                  // `source: 'ui'` but still has a cordis.patch.yml entry, so
                  // the UI must not offer a removal the host will refuse.
                  ...(yamlDefinedNames.has(item.name) ? { yamlDefined: true } : {}),
                  ...(yamlServerNames.has(item.name) ? { yamlImportBlocker: yamlImportBlocker(yamlConfigs[item.name]) } : {}),
                })),
              }
            }

            case 'resources/list': {
              const session = requireSession(params)
              if ('error' in session) return session.error
              const resources = await pool.listResources(session.session.serverName)
              return { ok: true as const, value: resources }
            }

            case 'resources/read': {
              const session = requireSession(params)
              if ('error' in session) return session.error
              const uri = typeof params.uri === 'string' ? params.uri : undefined
              const resource = await pool.readResource(session.session.serverName, uri, signal)
              return { ok: true as const, value: resource }
            }

            case 'resources/read-raw': {
              const session = requireSession(params)
              if ('error' in session) return session.error
              const uri = typeof params.uri === 'string' ? params.uri : undefined
              if (!uri) {
                return failure('bad-request', 'Missing uri parameter')
              }
              const raw = await pool.readResourceRaw(session.session.serverName, uri, signal)
              return { ok: true as const, value: raw }
            }

            case 'tools/call': {
              const sessionToken = typeof params.sessionToken === 'string' ? params.sessionToken : undefined
              if (!sessionToken) {
                return failure('unauthorized', 'Missing session token')
              }

              const session = sessionStore.get(sessionToken)
              if (!session) {
                return failure('unauthorized', 'Invalid or expired session token')
              }

              if (params.server && typeof params.server === 'string' && params.server !== session.serverName) {
                return failure('forbidden', 'Tool belongs to a different server')
              }

              const toolName = typeof params.name === 'string' ? params.name : ''
              if (!session.allowedReverseTools.has(toolName)) {
                return failure('forbidden', `Tool "${toolName}" is not permitted for this session`)
              }

              const serverConfig = effectiveConfig.servers[session.serverName]
              if (serverConfig?.allowAppToolCalls === 'approve') {
                const currentApproval = approvalService
                const currentAgents = agentsService
                const agent = session.agentId && currentAgents ? currentAgents.get(session.agentId) : undefined

                if (!currentApproval || !currentAgents || !agent) {
                  return failure('unavailable', 'Approval service or agent not available for tool call approval')
                }

                if (agent.status !== 'running') {
                  return failure('unavailable', `Cannot request approval while agent "${agent.id}" is idle`)
                }

                try {
                  const outcome: ApprovalOutcome = await currentApproval.request({
                    agent,
                    toolName,
                    callId: session.callId,
                    reason: `MCP App requested execution of tool "${toolName}"`,
                    signal,
                  })
                  if (approvalService !== currentApproval || agentsService !== currentAgents) {
                    return failure('unavailable', 'Approval service or agent not available for tool call approval')
                  }
                  if (outcome !== 'allowed-once') {
                    if (outcome === 'unavailable') {
                      return failure('unavailable', `Approval service is unavailable for tool "${toolName}"`)
                    }
                    if (outcome === 'cancelled') {
                      return failure('cancelled', `Approval request for tool "${toolName}" was cancelled`)
                    }
                    return failure('forbidden', `Tool call "${toolName}" was rejected by approval policy (${outcome})`)
                  }
                } catch (err) {
                  return failure('unavailable', `Approval request failed: ${err instanceof Error ? err.message : String(err)}`)
                }
              }

              const args = typeof params.arguments === 'object' && params.arguments !== null
                ? params.arguments as Record<string, unknown>
                : {}

              const result = await pool.callTool(session.serverName, toolName, args, signal)
              return { ok: true as const, value: result }
            }

            case 'messages': {
              const session = requireSession(params)
              if ('error' in session) return session.error
              if (!session.session.agentId) {
                return failure('unavailable', 'Session is not bound to a running agent')
              }
              if (!agentsService) {
                return failure('unavailable', 'Agent registry is not available')
              }
              const agent = agentsService.get(session.session.agentId)
              if (!agent) {
                console.warn(`mcp-apps: app message addressed a missing agent ${session.session.agentId} (server ${session.session.serverName})`)
                return failure('unavailable', 'No live agent for this session')
              }
              const role = params.role
              if (role !== 'user') {
                return failure('bad-request', `Unsupported message role ${String(role)}`)
              }
              const validated = validateAppMessageContent(params.content)
              if (!validated.ok) return failure('bad-request', validated.reason)
              const serverConfig = effectiveConfig.servers[session.session.serverName]
              const messagePolicy = normalizeAppMessagesSetting(serverConfig?.allowAppMessages)
              if (messagePolicy === 'deny') {
                return failure('forbidden', 'App messages are disabled for this server')
              }
              if (messagePolicy === 'approve' && !session.session.messagesConsentedAt) {
                const currentApproval = approvalService
                if (!currentApproval) {
                  return failure('unavailable', 'Approval service is not available for app messages')
                }
                const preview = (validated.content[0]?.text ?? '').replace(/\s+/g, ' ').slice(0, 80)
                try {
                  const outcome: ApprovalOutcome = await currentApproval.request({
                    agent,
                    toolName: 'mcp-apps/message',
                    callId: session.session.callId,
                    reason: `MCP App "${sanitizeProvenanceName(session.session.serverName)}" / "${sanitizeProvenanceName(session.session.rawToolName)}" wants to submit a chat message: "${preview}"`,
                    signal,
                  })
                  if (approvalService !== currentApproval) {
                    return failure('unavailable', 'Approval service is not available for app messages')
                  }
                  if (outcome !== 'allowed-once') {
                    if (outcome === 'unavailable') return failure('unavailable', 'Approval service is unavailable for app messages')
                    if (outcome === 'cancelled') return failure('cancelled', 'App message approval was cancelled')
                    return failure('forbidden', 'App message was rejected')
                  }
                  session.session.messagesConsentedAt = Date.now()
                } catch (err) {
                  console.warn('mcp-apps: app message approval failed:', err instanceof Error ? err.message : String(err))
                  return failure('unavailable', 'App message approval failed')
                }
              }
              const now = Date.now()
              session.session.messageDeliveries = session.session.messageDeliveries.filter(t => now - t < APP_MESSAGE_WINDOW_MS)
              if (session.session.messageDeliveries.length >= MAX_APP_MESSAGES_PER_WINDOW) {
                return failure('too-many-requests', 'App message rate limit exceeded for this app session; try again shortly')
              }
              try {
                const content = validated.content.map((block, index) =>
                  index === 0
                    ? { type: 'text' as const, text: appMessageProvenancePrefix(sanitizeProvenanceName(session.session.serverName), sanitizeProvenanceName(session.session.rawToolName)) + block.text }
                    : block
                )
                const message = createUserMessage({
                  content,
                  source: { kind: 'mcp-apps', server: session.session.serverName, tool: session.session.rawToolName },
                })
                agent.followup(message)
              } catch (err) {
                console.warn(`mcp-apps: failed to deliver app message to agent ${session.session.agentId}:`, err instanceof Error ? err.message : String(err))
                return failure('internal-error', 'Failed to deliver message')
              }
              session.session.messageDeliveries.push(now)
              console.info(`mcp-apps: delivered app message server=${session.session.serverName} tool=${session.session.rawToolName} agent=${session.session.agentId} chars=${validated.content.reduce((total, block) => total + block.text.length, 0)}`)
              return { ok: true as const, value: { delivered: true } }
            }

            case 'oauth/authorize': {
              // No session token: starting an auth flow for a server the
              // caller can already see in `servers/status` carries nothing
              // sensitive on its own.
              const server = typeof params.server === 'string' ? params.server : undefined
              if (!server) return failure('bad-request', 'Missing server parameter')
              try {
                const authorizeUrl = await pool.getAuthorizeUrl(server)
                return { ok: true as const, value: { authorizeUrl } }
              } catch (err) {
                const message = pool.sanitizeError(server, err)
                // A shutdown mid-request is the same transient the route guard
                // reports as `unavailable`; do not dress it up as internal.
                if (message === 'This plugin is shutting down' || message === 'OAuth callback listener was closed while starting') {
                  return failure('unavailable', message)
                }
                return failure('internal-error', message)
              }
            }

            case 'oauth/disconnect': {
              const server = typeof params.server === 'string' ? params.server : undefined
              if (!server) return failure('bad-request', 'Missing server parameter')
              try {
                await pool.disconnectOAuth(server)
                notifyUiToolsChanged()
                return { ok: true as const, value: { disconnected: true } }
              } catch (err) {
                return failure('internal-error', pool.sanitizeError(server, err))
              }
            }

            case 'servers/retry': {
              const server = typeof params.server === 'string' ? params.server : undefined
              if (!server) return failure('bad-request', 'Missing server parameter')
              try {
                await pool.retryServer(server)
                notifyUiToolsChanged()
                return { ok: true as const, value: { retried: true } }
              } catch (err) {
                return failure('internal-error', pool.sanitizeError(server, err))
              }
            }

            case 'servers/probe': {
              const rawUrl = typeof params.url === 'string' ? params.url.trim() : ''
              if (!rawUrl) return failure('bad-request', 'Missing url parameter')
              try {
                const probeResult = await pool.probeServer(rawUrl, signal)
                return { ok: true as const, value: probeResult }
              } catch (err) {
                if (err instanceof SsrfValidationError) {
                  return failure('bad-request', err.message)
                }
                return failure('internal-error', err instanceof Error ? err.message : String(err))
              }
            }

            case 'servers/config': {
              const uiServers = configStore.list()
              // Reports whether a browser on ANOTHER machine can complete sign-in. The
              // loopback listener does not count: `127.0.0.1` resolves on the browser's
              // host, so the UI must still warn when `externalUrl` is unset.
              const hasExternalUrl = Boolean(config.externalUrl)
              const configs = Object.entries(uiServers)
                .filter(([srvName]) => !yamlServerNames.has(srvName))
                .map(([srvName, srvCfg]) => ({
                  ...maskUiServerConfig(srvName, srvCfg),
                  hasExternalUrl,
                }))
              return { ok: true as const, value: configs }
            }

            case 'servers/upsert': {
              if (params.externalUrl !== undefined) {
                return failure('forbidden', 'externalUrl can only be configured in cordis.patch.yml')
              }
              const srvName = typeof params.name === 'string' ? params.name.trim() : ''
              try {
                validateServerName(srvName)
              } catch (err) {
                return failure('bad-request', err instanceof Error ? err.message : String(err))
              }
              if (yamlServerNames.has(srvName)) {
                return failure('forbidden', `Server "${srvName}" is configured in cordis.patch.yml and cannot be modified from the UI`)
              }
              if (params.transport === 'stdio' || params.command !== undefined) {
                return failure('forbidden', 'stdio servers cannot be configured from the UI')
              }
              if (params.transport !== 'sse' && params.transport !== 'streamable-http') {
                return failure('bad-request', 'Invalid transport; expected "streamable-http" or "sse"')
              }
              const transport = params.transport
              if (Array.isArray(params.allowedVars) && params.allowedVars.length > 0) {
                return failure('forbidden', 'allowedVars is not permitted for UI-managed servers')
              }
              if (Array.isArray(params.allowedPermissions) && params.allowedPermissions.length > 0) {
                return failure('forbidden', 'allowedPermissions is not permitted for UI-managed servers')
              }
              if (params.allowAppToolCalls === 'allow' || params.allowAppToolCalls === true) {
                return failure('forbidden', 'allowAppToolCalls cannot be set to "allow" for UI-managed servers')
              }
              if (params.allowAppMessages === 'allow' || params.allowAppMessages === true) {
                return failure('forbidden', 'allowAppMessages cannot be set to "allow" for UI-managed servers')
              }
              if (params.elicitation === 'url' || params.elicitation === 'all') {
                return failure('forbidden', 'URL elicitation is not permitted for UI-managed servers')
              }
              if (params.elicitation !== undefined && params.elicitation !== 'deny' && params.elicitation !== 'form') {
                return failure('bad-request', 'elicitation must be "deny" or "form"')
              }
              if (params.allowAppMessages !== undefined && params.allowAppMessages !== 'deny' && params.allowAppMessages !== 'approve') {
                return failure('bad-request', 'allowAppMessages must be "deny" or "approve"')
              }
              if (params.maxMessageBytes !== undefined
                && (typeof params.maxMessageBytes !== 'number' || !Number.isFinite(params.maxMessageBytes) || params.maxMessageBytes < 1)) {
                return failure('bad-request', 'maxMessageBytes must be a positive number')
              }

              const rawUrl = typeof params.url === 'string' ? params.url.trim() : ''
              if (!rawUrl) return failure('bad-request', 'Missing url parameter')

              return withServerConfigLock(srvName, async () => {
                let parsedNewUrl: URL
                try {
                  parsedNewUrl = await validateRemoteUrl(rawUrl)
                } catch (err) {
                  return failure('bad-request', err instanceof Error ? err.message : String(err))
                }
                const existing = configStore.get(srvName)
                if (!existing && Object.keys(configStore.list()).length >= MAX_UI_SERVERS) {
                  return failure('bad-request', `Maximum number of UI-managed servers (${MAX_UI_SERVERS}) reached`)
                }

                let originChanged = false
                if (existing) {
                  try {
                    originChanged = new URL(existing.url).origin !== parsedNewUrl.origin
                  } catch {
                    originChanged = true
                  }
                }

                const preserveHeaderKeys = Array.isArray(params.preserveHeaderKeys)
                  ? new Set(params.preserveHeaderKeys.filter((k): k is string => typeof k === 'string'))
                  : undefined

                let nextHeaders: Record<string, string> | undefined
                if (params.headers !== undefined) {
                  if (!params.headers || typeof params.headers !== 'object' || Array.isArray(params.headers)) {
                    return failure('bad-request', 'headers must be a key-value object')
                  }
                  const resolved: Record<string, string> = {}
                  for (const [k, v] of Object.entries(params.headers as Record<string, unknown>)) {
                    if (!k || FORBIDDEN_SERVER_NAMES.has(k) || /[\r\n\0]/.test(k)) {
                      return failure('bad-request', `Invalid header name "${k}"`)
                    }
                    if (typeof v !== 'string' || /[\r\n\0]/.test(v)) {
                      return failure('bad-request', `Invalid value for header "${k}"`)
                    }
                    if (v.length > 0) {
                      resolved[k] = v
                    } else if (
                      !originChanged
                      && existing?.headers
                      && Object.hasOwn(existing.headers, k)
                      && (!preserveHeaderKeys || preserveHeaderKeys.has(k))
                    ) {
                      resolved[k] = existing.headers[k]!
                    }
                  }
                  if (Object.keys(resolved).length > 0) nextHeaders = resolved
                }

                let nextOAuth: RemoteServerConfig['oauth']
                if (params.oauth === true) {
                  nextOAuth = true
                } else if (params.oauth && typeof params.oauth === 'object' && !Array.isArray(params.oauth)) {
                  const rawOAuth = params.oauth as Record<string, unknown>
                  const grantType = rawOAuth.grantType === 'client_credentials' ? 'client_credentials' : 'authorization_code'
                  const clientId = typeof rawOAuth.clientId === 'string' && rawOAuth.clientId.trim() ? rawOAuth.clientId.trim() : undefined
                  const rawSecret = typeof rawOAuth.clientSecret === 'string' ? rawOAuth.clientSecret : undefined
                  const preserveClientSecret = !originChanged && rawOAuth.preserveClientSecret !== false
                  const existingSecret = existing?.oauth && existing.oauth !== true ? existing.oauth.clientSecret : undefined
                  const clientSecret = rawSecret && rawSecret.length > 0
                    ? rawSecret
                    : (preserveClientSecret ? existingSecret : undefined)
                  if (grantType === 'client_credentials' && (!clientId || !clientSecret)) {
                    return failure('bad-request', 'client_credentials OAuth requires clientId and clientSecret')
                  }
                  const scopes = Array.isArray(rawOAuth.scopes)
                    ? rawOAuth.scopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map(s => s.trim())
                    : undefined
                  nextOAuth = (!clientId && !clientSecret && (!scopes || scopes.length === 0) && grantType === 'authorization_code')
                    ? true
                    : {
                        grantType,
                        ...(clientId ? { clientId } : {}),
                        ...(clientSecret ? { clientSecret } : {}),
                        ...(scopes && scopes.length > 0 ? { scopes } : {}),
                      }
                }

                let toolCallTimeoutMs: number | undefined
                if (params.toolCallTimeoutMs !== undefined) {
                  if (typeof params.toolCallTimeoutMs !== 'number' || !Number.isFinite(params.toolCallTimeoutMs) || params.toolCallTimeoutMs < 1) {
                    return failure('bad-request', 'toolCallTimeoutMs must be a positive number')
                  }
                  toolCallTimeoutMs = Math.floor(params.toolCallTimeoutMs)
                }

                const allowAppToolCalls = params.allowAppToolCalls === 'approve' ? 'approve' as const : 'deny' as const
                const enableTasks = params.enableTasks === true
                // Omitted Tier A fields keep their stored value so older clients cannot reset them.
                const allowAppMessages = (params.allowAppMessages ?? existing?.allowAppMessages) === 'deny' ? 'deny' as const : 'approve' as const
                const elicitation = (params.elicitation ?? existing?.elicitation) === 'deny' ? 'deny' as const : 'form' as const
                const maxMessageBytes = params.maxMessageBytes !== undefined
                  ? Math.floor(params.maxMessageBytes as number)
                  : existing?.maxMessageBytes
                // A `maxRetries: null` from the UI is dropped by
                // `sanitizeReconnectOptions` when the store writes the config, so
                // clearing needs no special case here: one owner, one rule.
                const reconnectOptions = params.reconnectOptions !== undefined
                  ? params.reconnectOptions
                  : existing?.reconnectOptions
                const shouldClearOAuth = originChanged || (Boolean(existing?.oauth) && nextOAuth === undefined)

                const candidateConfig: RemoteServerConfig = {
                  transport,
                  url: rawUrl,
                  ...(nextHeaders ? { headers: nextHeaders } : {}),
                  ...(nextOAuth !== undefined ? { oauth: nextOAuth } : {}),
                  ...(toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs } : {}),
                  allowAppToolCalls,
                  allowAppMessages,
                  elicitation,
                  ...(maxMessageBytes !== undefined ? { maxMessageBytes } : {}),
                  ...(reconnectOptions !== undefined ? { reconnectOptions: reconnectOptions as RemoteServerConfig['reconnectOptions'] } : {}),
                  enableTasks,
                  allowedPermissions: [],
                  allowedVars: [],
                  source: 'ui',
                }

                try {
                  const saved = configStore.upsert(srvName, candidateConfig)
                  await pool.upsertServer(srvName, saved, { clearOAuth: shouldClearOAuth })
                  notifyUiToolsChanged()
                  const status = pool.getStatusSnapshot().find(s => s.name === srvName)
                  return { ok: true as const, value: { server: status } }
                } catch (err) {
                  return failure('bad-request', err instanceof Error ? err.message : String(err))
                }
              })
            }

            case 'servers/import-yaml': {
              const srvName = typeof params.name === 'string' ? params.name.trim() : ''
              try {
                validateServerName(srvName)
              } catch (err) {
                return failure('bad-request', err instanceof Error ? err.message : String(err))
              }
              if (!yamlServerNames.has(srvName)) {
                return failure('not-found', `Server "${srvName}" is not a YAML server`)
              }
              const yamlCfg = yamlConfigs[srvName]
              const blocker = yamlImportBlocker(yamlCfg)
              if (blocker || !yamlCfg || yamlCfg.transport === 'stdio') {
                return failure('forbidden', `Server "${srvName}" cannot be imported: ${blocker ?? 'not a remote server'}`)
              }
              return withServerConfigLock(srvName, async () => {
                try {
                  await validateRemoteUrl(yamlCfg.url)
                  const saved = configStore.upsert(srvName, { ...yamlCfg, source: 'ui' })
                  yamlServerNames.delete(srvName)
                  await pool.upsertServer(srvName, saved, { clearOAuth: false })
                  notifyUiToolsChanged()
                  const status = pool.getStatusSnapshot().find(s => s.name === srvName)
                  return { ok: true as const, value: { server: status } }
                } catch (err) {
                  return failure('bad-request', err instanceof Error ? err.message : String(err))
                }
              })
            }

            case 'servers/remove': {
              const srvName = typeof params.server === 'string'
                ? params.server.trim()
                : typeof params.name === 'string'
                  ? params.name.trim()
                  : ''
              try {
                validateServerName(srvName)
              } catch (err) {
                return failure('bad-request', err instanceof Error ? err.message : String(err))
              }
              if (yamlDefinedNames.has(srvName)) {
                return failure(
                  'forbidden',
                  `Server "${srvName}" is defined in cordis.patch.yml (including after import), so removing it from the UI would resurrect it on the next start; remove its YAML entry first`
                )
              }
              return withServerConfigLock(srvName, async () => {
                const removedFromStore = configStore.remove(srvName)
                if (!removedFromStore && !Object.hasOwn(effectiveConfig.servers, srvName)) {
                  return failure('not-found', `Server "${srvName}" not found`)
                }
                await pool.removeServer(srvName)
                notifyUiToolsChanged()
                return { ok: true as const, value: { removed: true } }
              })
            }

            case 'elicitation/list': {
              // Read-only, no session token: a pending elicitation is a
              // host-wide prompt the human must answer, and its snapshot is
              // bounded/sanitized before it leaves the broker (see
              // PendingElicitationSnapshot).
              return { ok: true as const, value: elicitationBroker.list() }
            }

            case 'elicitation/respond': {
              const requestId = typeof params.requestId === 'string' ? params.requestId : undefined
              if (!requestId) return failure('bad-request', 'Missing requestId parameter')
              const action = params.action
              if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
                return failure('bad-request', 'Invalid elicitation action')
              }
              try {
                elicitationBroker.respond(requestId, action, params.content)
                return { ok: true as const, value: { resolved: true } }
              } catch (err) {
                return failure('bad-request', err instanceof Error ? err.message : String(err))
              }
            }

            case 'tasks/list': {
              // Read-only, no session token: same trust level as
              // `servers/status`/`elicitation/list` — status text only, never
              // tool arguments or results.
              return { ok: true as const, value: taskStore.list() }
            }

            case 'tasks/cancel': {
              const server = typeof params.server === 'string' ? params.server : undefined
              const taskId = typeof params.taskId === 'string' ? params.taskId : undefined
              if (!server || !taskId) return failure('bad-request', 'Missing server or taskId parameter')
              try {
                await taskStore.cancel(server, taskId)
                return { ok: true as const, value: { cancelled: true } }
              } catch (err) {
                return failure('bad-request', pool.sanitizeError(server, err))
              }
            }

            default:
              return failure('bad-request', `Unknown endpoint "${endpoint}"`)
          }
        } catch (err) {
          return failure('internal-error', err instanceof Error ? err.message : String(err))
        }
      })()

      inFlight.add(task)
      try {
        return await task
      } finally {
        inFlight.delete(task)
      }
    }

    const endpoints = [
      'tools/list-ui',
      'servers/status',
      'servers/probe',
      'servers/config',
      'servers/upsert',
      'servers/import-yaml',
      'servers/remove',
      'resources/list',
      'resources/read',
      'resources/read-raw',
      'tools/call',
      'messages',
      'oauth/authorize',
      'oauth/disconnect',
      'servers/retry',
      'elicitation/list',
      'elicitation/respond',
      'tasks/list',
      'tasks/cancel',
    ] as const
    const unregisterPostRoutes = endpoints.map(endpoint => connectionFetch.register({
      path: `/api/mcp-apps/${endpoint}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let message: unknown
        try {
          message = await request.json()
        } catch {
          return new Response('body is not JSON', { status: 400 })
        }
        const parsed = clientRequestSchema.safeParse(message)
        if (!parsed.success) return new Response('invalid Connection RPC envelope', { status: 400 })
        const envelope = parsed.data
        const expectedMethod = `mcp-apps/${endpoint}`
        if (envelope.method !== expectedMethod) {
          return new Response('invalid Connection RPC envelope', { status: 400 })
        }
        const result = await handleEndpoint(endpoint, envelope.payload, request.signal)
        return Response.json({ type: 'server-response', rpcId: envelope.rpcId, result })
      },
    }))

    const handleOAuthCallback = async (rawUrl: string): Promise<{ status: number; html: string }> => {
      const url = new URL(rawUrl, 'http://127.0.0.1')
      const server = url.searchParams.get('server')
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      const idpError = url.searchParams.get('error')

      if (idpError) {
        const message = pool.sanitizeError(server ?? '', new Error(idpError))
        return { status: 400, html: OAUTH_CALLBACK_HTML(`Authorization failed: ${message}`) }
      }
      if (!server || !code || !state) {
        return { status: 400, html: OAUTH_CALLBACK_HTML('Authorization callback is missing required parameters.') }
      }

      try {
        await pool.completeOAuthCallback(server, code, state)
      } catch (err) {
        const message = pool.sanitizeError(server, err)
        return { status: 400, html: OAUTH_CALLBACK_HTML(`Authorization failed: ${message}`) }
      }

      notifyUiToolsChanged()
      return { status: 200, html: OAUTH_CALLBACK_HTML('Authorization complete. You can close this window.') }
    }

    pool.setOAuthCallbackHandler(handleOAuthCallback)

    // Hit by a real browser navigation from the authorization server, not
    // by the app's own RPC client — a plain GET returning HTML, not a JSON
    // RPC envelope.
    const unregisterCallbackRoute = connectionFetch.register({
      path: '/api/mcp-apps/oauth/callback',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async request => {
        const { status, html } = await handleOAuthCallback(request.url)
        return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8' } })
      },
    })

    // Real browser redirects from external OAuth IdPs arrive with
    // `Sec-Fetch-Site: cross-site`. DSH's Connection service protects its
    // `/api` prefix route with `isTrustedApiRequest`, which rejects all
    // `Sec-Fetch-Site: cross-site` requests with 403 Forbidden.
    // Registering an exact route directly on WebServer (when available)
    // takes priority over Connection's prefix match, allowing the OAuth
    // callback to be received without hitting the cross-site rejection.
    let unregisterWebServerRoute: (() => void) | undefined
    const registerOnWebServer = (webServer: any) => {
      try {
        const disposer = webServer.register({
          kind: 'exact',
          path: '/api/mcp-apps/oauth/callback',
          handler: async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
            if (req.method !== 'GET') {
              res.writeHead(405).end()
              return
            }
            const { status, html } = await handleOAuthCallback(req.url ?? '/')
            res.writeHead(status, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
            }).end(html)
          },
        })
        console.info('mcp-apps: registered OAuth callback route directly on webServer')
        return disposer
      } catch (err) {
        console.warn('mcp-apps: failed to register OAuth callback on webServer:', err)
        return undefined
      }
    }

    if (effectiveConfig.externalUrl && typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (webCtx: any) => {
        unregisterWebServerRoute = registerOnWebServer(webCtx.webServer)
      })
    }

    void pool.startAll()

    return async () => {
      isDraining = true
      const cleanupErrors: unknown[] = []
      const cleanup = async (operation: () => unknown) => {
        try {
          await operation()
        } catch (err) {
          cleanupErrors.push(err)
        }
      }

      for (const unregister of [...unregisterPostRoutes, unregisterCallbackRoute, unregisterWebServerRoute].filter(Boolean)) {
        await cleanup(() => (unregister as () => unknown)())
      }

      let drainTimer: ReturnType<typeof setTimeout> | undefined
      await cleanup(() => Promise.race([
        Promise.allSettled(Array.from(inFlight)),
        new Promise<void>(resolve => { drainTimer = setTimeout(resolve, 2000) }),
      ]))
      if (drainTimer) clearTimeout(drainTimer)

      await cleanup(() => pool.stopAll())
      await cleanup(() => elicitationBroker.dispose())
      await cleanup(() => taskStore.dispose())
      await cleanup(() => toolManager.disposeAll())
      await cleanup(() => sessionStore.dispose())
      if (cleanupErrors.length > 0) throw cleanupErrors[0]
    }
  }, 'mcp-apps: lifecycle coordinator')
}

function failure(code: string, message: string) {
  return { ok: false as const, error: { code, message, details: {} } }
}

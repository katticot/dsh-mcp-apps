import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_MAX_MESSAGE_BYTES } from './constants'

const REMOTE_URL_PATTERN = /^https?:\/\/\S+$/

export interface ReconnectOptions {
  maxRetries?: number
  initialDelayMs?: number
  maxDelayMs?: number
  backoffFactor?: number
}

export type AppToolCallsSetting = 'deny' | 'approve' | 'allow'

export type AppMessagesSetting = 'deny' | 'approve' | 'allow'

/**
 * Which MCP elicitation modes this server may ask the human for. `form`
 * renders schema-driven fields inside the host, `url` asks the human to
 * open a server-chosen link, `all` allows both, `deny` allows neither.
 */
export type ElicitationSetting = 'deny' | 'form' | 'url' | 'all'

/**
 * Normalize the per-server elicitation policy. Forms are local and
 * host-validated, so they are the default; URL mode (a link the server
 * chooses) has to be opted into.
 */
export function normalizeElicitationSetting(value: ElicitationSetting | undefined): ElicitationSetting {
  return value ?? 'form'
}

export function elicitationAllowsForm(value: ElicitationSetting | undefined): boolean {
  const setting = normalizeElicitationSetting(value)
  return setting === 'form' || setting === 'all'
}

export function elicitationAllowsUrl(value: ElicitationSetting | undefined): boolean {
  const setting = normalizeElicitationSetting(value)
  return setting === 'url' || setting === 'all'
}

/**
 * Normalize the per-server app-message policy. A plain boolean is legacy
 * shorthand (true = 'allow', false = 'deny'); an omitted setting defaults to
 * 'approve' (consent once per app session).
 */
export function normalizeAppMessagesSetting(value: AppMessagesSetting | boolean | undefined): AppMessagesSetting {
  if (value === true) return 'allow'
  if (value === false) return 'deny'
  return value ?? 'approve'
}

export interface StdioServerConfig {
  transport: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  toolCallTimeoutMs?: number
  reconnectOptions?: ReconnectOptions
  allowAppToolCalls?: AppToolCallsSetting | boolean
  allowAppMessages?: AppMessagesSetting | boolean
  /** Which `elicitation/create` modes this server may use. Default `form`. */
  elicitation?: ElicitationSetting
  /** Opt in to the experimental MCP Tasks extension: task-augmented tool calls are executed through `client.experimental.tasks.callToolStream` and tracked for status/cancel. Default `false`. */
  enableTasks?: boolean
  allowedPermissions?: string[]
  /** Names normally blocked from `${VAR}` expansion (DSH_*, secret-shaped, agent sockets) that this server may read. */
  allowedVars?: string[]
  /** Maximum size in bytes of a single incoming stdio message (bytes buffered since the last newline). Default 16MB. */
  maxMessageBytes?: number
}

export interface OAuthOptions {
  clientId?: string
  clientSecret?: string
  scopes?: string[]
  /** `authorization_code` (default; browser sign-in) or `client_credentials` (machine-to-machine, no browser). */
  grantType?: OAuthGrantType
}

/** OAuth grants this plugin supports for a remote server. */
export type OAuthGrantType = 'authorization_code' | 'client_credentials'

export function resolveOAuthGrantType(options: true | OAuthOptions | undefined): OAuthGrantType {
  if (!options || options === true) return 'authorization_code'
  return options.grantType ?? 'authorization_code'
}

export interface RemoteServerConfig {
  transport: 'sse' | 'streamable-http'
  url: string
  headers?: Record<string, string>
  toolCallTimeoutMs?: number
  reconnectOptions?: ReconnectOptions
  allowAppToolCalls?: AppToolCallsSetting | boolean
  allowAppMessages?: AppMessagesSetting | boolean
  /** Which `elicitation/create` modes this server may use. Default `form`. */
  elicitation?: ElicitationSetting
  /** Opt in to the experimental MCP Tasks extension: task-augmented tool calls are executed through `client.experimental.tasks.callToolStream` and tracked for status/cancel. Default `false`. */
  enableTasks?: boolean
  allowedPermissions?: string[]
  /** Names normally blocked from `${VAR}` expansion (DSH_*, secret-shaped, agent sockets) that this server may read. */
  allowedVars?: string[]
  /** Maximum size in bytes of a single incoming message (an SSE event or a streamable-http response body). Default 16MB. */
  maxMessageBytes?: number
  /** Enables OAuth for this remote server. `true` uses dynamic client registration; an object statically configures a client. Remote-transport only — `stdio` servers use the `mcp-remote` workaround instead. */
  oauth?: true | OAuthOptions
  /** Origin of this config entry (`'yaml'` from cordis.patch.yml, `'ui'` from ServerConfigStore). Defaults to `'yaml'`. */
  source?: 'yaml' | 'ui'
}

export type ServerConfig = StdioServerConfig | RemoteServerConfig

export interface Config {
  servers: Record<string, ServerConfig>
  defaultTimeoutMs?: number
  /** This DSH host's own externally reachable base URL (e.g. `https://dsh.example.com`), used to build the OAuth `redirect_uri` for `oauth`-enabled servers. Needed only when the browser runs on another machine; otherwise a host-owned loopback listener supplies the redirect base. Never derived from an inbound request (that value is caller-controlled and cannot be trusted for a redirect URI baked into dynamic client registration). */
  externalUrl?: string
}

const AppToolCallsSchema = Schema.union([
  Schema.const('deny' as const),
  Schema.const('approve' as const),
  Schema.const('allow' as const),
  Schema.boolean(),
]).default(false).description('Whether MCP Apps served by this server may invoke tools back on the host: "deny"/false blocks it, "approve" requires per-call approval, "allow"/true permits it outright.')

const AppMessagesSchema = Schema.union([
  Schema.const('deny' as const),
  Schema.const('approve' as const),
  Schema.const('allow' as const),
  Schema.boolean(),
]).default('approve').description('Policy for ui/message (form submission) delivery from this server\'s apps into the agent conversation: "deny"/false blocks it, "approve" asks the human once per app session before the first message, "allow"/true delivers without prompting.')

const ElicitationSchema = Schema.union([
  Schema.const('deny' as const),
  Schema.const('form' as const),
  Schema.const('url' as const),
  Schema.const('all' as const),
]).default('form').description('Which MCP elicitation modes this server may use: "form" (schema-driven fields rendered inside DSH, the default), "url" (a server-chosen link the human must approve and open), "all", or "deny".')

const TasksSchema = Schema.boolean().default(false).description('Opt in to the experimental MCP Tasks extension. When enabled, a tool whose `execution.taskSupport` is "required" or "optional" is called through the tasks API and its progress is tracked (status, statusMessage) with a Cancel action, instead of blocking a single request. Default false.')

const ReconnectSchema: Schema<ReconnectOptions> = Schema.object({
  maxRetries: Schema.number().default(5).description('Maximum number of reconnect attempts after the connection closes before giving up.'),
  initialDelayMs: Schema.number().default(1000).role('ms').description('Delay before the first reconnect attempt, in milliseconds.'),
  maxDelayMs: Schema.number().default(30000).role('ms').description('Upper bound on the reconnect delay after exponential backoff, in milliseconds.'),
  backoffFactor: Schema.number().default(1.5).description('Multiplier applied to the delay after each failed reconnect attempt.'),
}).description('Reconnection behavior applied after this server\'s connection closes unexpectedly.')

const StdioSchema: Schema<StdioServerConfig> = Schema.object({
  transport: Schema.const('stdio').default('stdio').description('Transport kind: a locally spawned process speaking MCP over stdio.'),
  command: Schema.string().required().description('Executable to spawn for this MCP server.'),
  args: Schema.array(String).default([]).description('Command-line arguments passed to the spawned process.'),
  env: Schema.dict(Schema.string().role('secret')).default({}).description('Extra environment variables for the spawned process. Supports `${VAR}` expansion; values are treated as secrets and never returned to clients.'),
  cwd: Schema.string().description('Working directory for the spawned process. Defaults to the host process\'s own working directory.'),
  toolCallTimeoutMs: Schema.number().min(1).default(30000).role('ms').description('Maximum time to wait for a tool call to this server to complete, in milliseconds.'),
  reconnectOptions: ReconnectSchema.default({}),
  allowAppToolCalls: AppToolCallsSchema,
  allowAppMessages: AppMessagesSchema,
  elicitation: ElicitationSchema,
  enableTasks: TasksSchema,
  allowedPermissions: Schema.array(String).default([]).description('Iframe permissions (e.g. "camera", "microphone", "geolocation") this server\'s MCP Apps may request.'),
  allowedVars: Schema.array(String).default([]).description('Names normally blocked from `${VAR}` expansion (DSH_*, secret-shaped, agent sockets) that this server may read.'),
  maxMessageBytes: Schema.number().min(1).default(DEFAULT_MAX_MESSAGE_BYTES).description('Maximum size in bytes of a single incoming stdio message (bytes buffered since the last newline). Default 16MB.'),
}).description('Local process (stdio)')

const OAuthOptionsSchema: Schema<OAuthOptions> = Schema.object({
  grantType: Schema.union([
    Schema.const('authorization_code' as const),
    Schema.const('client_credentials' as const),
  ]).default('authorization_code').description('OAuth grant to use. `authorization_code` (default) drives the browser sign-in/redirect flow; `client_credentials` authenticates machine-to-machine with `clientId` + `clientSecret` and needs no browser, `externalUrl`, or stored refresh token.'),
  clientId: Schema.string().description('Statically registered OAuth client ID. Omit to use dynamic client registration (RFC 7591). Required with `grantType: client_credentials`.'),
  clientSecret: Schema.string().role('secret').description('Statically registered OAuth client secret, if the authorization server issued one. Supports `${VAR}` expansion and is never returned to clients. Required with `grantType: client_credentials`.'),
  scopes: Schema.array(String).description('OAuth scopes to request during authorization or in the client_credentials token request.'),
}).description('Static OAuth client configuration.')

const OAuthSchema = Schema.union([
  Schema.const(true),
  OAuthOptionsSchema,
]).description('Enables OAuth for this remote server. `true` uses dynamic client registration; an object statically configures a client ID/secret/scopes.')

const RemoteSchema: Schema<RemoteServerConfig> = Schema.object({
  transport: Schema.union([
    Schema.const('sse'),
    Schema.const('streamable-http'),
  ]).required().description('Transport kind: a remote MCP server reached over HTTP, either as SSE or streamable HTTP.'),
  url: Schema.string().required().pattern(REMOTE_URL_PATTERN).description('HTTP(S) endpoint of the remote MCP server.'),
  headers: Schema.dict(Schema.string().role('secret')).default({}).description('Extra HTTP headers sent with every request to this server. Supports `${VAR}` expansion; values are treated as secrets and never returned to clients.'),
  toolCallTimeoutMs: Schema.number().min(1).default(30000).role('ms').description('Maximum time to wait for a tool call to this server to complete, in milliseconds.'),
  reconnectOptions: ReconnectSchema.default({}),
  allowAppToolCalls: AppToolCallsSchema,
  allowAppMessages: AppMessagesSchema,
  elicitation: ElicitationSchema,
  enableTasks: TasksSchema,
  allowedPermissions: Schema.array(String).default([]).description('Iframe permissions (e.g. "camera", "microphone", "geolocation") this server\'s MCP Apps may request.'),
  allowedVars: Schema.array(String).default([]).description('Names normally blocked from `${VAR}` expansion (DSH_*, secret-shaped, agent sockets) that this server may read.'),
  maxMessageBytes: Schema.number().min(1).default(DEFAULT_MAX_MESSAGE_BYTES).description('Maximum size in bytes of a single incoming message (an SSE event or a streamable-http response body). Default 16MB.'),
  oauth: OAuthSchema,
}).description('Remote server (SSE / streamable HTTP)')

export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 30000

/**
 * Resolves the effective tool-call timeout for a server: the server's own
 * override, falling back to the plugin-wide default, falling back to the
 * hard-coded default. Shared by every call site (forward tool execution,
 * app-initiated reverse tool calls, and resource reads) so the resolution
 * order never drifts between them.
 */
export function resolveToolCallTimeoutMs(
  serverConfig?: Pick<ServerConfig, 'toolCallTimeoutMs'>,
  defaultTimeoutMs?: number
): number {
  return serverConfig?.toolCallTimeoutMs ?? defaultTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS
}

export const SERVER_NAME_REGEX = /^(?!.*__)(?!.*_$)[a-zA-Z0-9_-]+$/

export const FORBIDDEN_SERVER_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

const ServerNameSchema = Schema.string()
  .pattern(SERVER_NAME_REGEX)
  .description('Server name cannot contain consecutive underscores or end with an underscore')

export const Config: Schema<Config> = Schema.object({
  servers: Schema.dict(Schema.union([StdioSchema, RemoteSchema]).required(), ServerNameSchema).default({}).description('MCP servers to host, keyed by a name unique within this plugin.'),
  defaultTimeoutMs: Schema.number().min(1).default(30000).role('ms').description('Fallback tool-call timeout, in milliseconds, used by any server that does not set its own `toolCallTimeoutMs`.'),
  externalUrl: Schema.string().pattern(REMOTE_URL_PATTERN).description('This DSH host\'s own externally reachable base URL, used to build the OAuth `redirect_uri` for any `oauth`-enabled server. Needed only when the browser runs on another machine — otherwise a host-owned loopback listener (`127.0.0.1:53682`) supplies the redirect base. Never derived from an inbound request.'),
})

import { DSH_ENV_PREFIX, SENSITIVE_ENV_PATTERN } from '@deepseek-ai/dsh-subprocess'

const DOLLAR_ESCAPE_SENTINEL = '\u0000DSH_MCP_APPS_DOLLAR\u0000'

/**
 * Agent-socket style variables that `scrubbedParentEnv()` does not strip
 * (they don't match DSH_* or the KEY/PASSWORD/SECRET/TOKEN pattern) but that
 * still grant access to a live credential agent if leaked to a spawned MCP
 * server or forwarded remote header. Blocked from `${VAR}` expansion here,
 * and stripped from the inherited environment before spawning (see
 * `createStdioTransport`), unless explicitly allow-listed.
 */
export const EXTRA_BLOCKED_ENV_VARS = new Set(['SSH_AUTH_SOCK', 'GPG_AGENT_INFO'])

/**
 * Expands environment variable expressions like `${FOO}` or `${FOO:-default}`
 * using the provided environment (defaulting to process.env).
 * Blocks reading DSH_* and sensitive secret patterns unless explicitly included in allowedVars.
 *
 * `$$` is treated as an escaped literal `$` and is never treated as the start
 * of a variable expansion.
 *
 * Only applies to `StdioServerConfig.env` and `RemoteServerConfig.headers`
 * values (via `expandEnvVars`) — it is NOT applied to `url`, `args`, or `cwd`.
 *
 * Known limitation: the default-value branch (`:-default`) matches up to the
 * first unescaped `}`, so a default that itself contains a nested `${...}`
 * expansion (e.g. `${MISSING:-${PORT}}`) is not parsed as nested — the inner
 * `${PORT}` is taken as a literal, unexpanded string. This is intentional
 * (not a bug to be fixed here); write a flat default instead.
 */
export function expandEnvString(
  value: string,
  env: Record<string, string | undefined> = process.env,
  allowedVars?: Set<string>
): string {
  const escaped = value.replace(/\$\$/g, DOLLAR_ESCAPE_SENTINEL)
  const expanded = escaped.replace(/\$\{([a-zA-Z_][a-zA-Z0-9_]*)(?::-([^}]*))?\}/g, (_, varName, defaultValue) => {
    const isBlocked = (varName.startsWith(DSH_ENV_PREFIX) || SENSITIVE_ENV_PATTERN.test(varName) || EXTRA_BLOCKED_ENV_VARS.has(varName)) && !allowedVars?.has(varName)
    if (isBlocked) {
      return defaultValue ?? ''
    }
    const val = env[varName]
    if (val !== undefined && val !== '') {
      return val
    }
    return defaultValue ?? ''
  })
  return expanded.replaceAll(DOLLAR_ESCAPE_SENTINEL, '$')
}

/**
 * Recursively expands environment variables in dictionary values.
 */
export function expandEnvVars(
  dict?: Record<string, string>,
  env: Record<string, string | undefined> = process.env,
  allowedVars?: Set<string>
): Record<string, string> {
  if (!dict) return {}
  const result: Record<string, string> = {}
  for (const [key, val] of Object.entries(dict)) {
    result[key] = expandEnvString(val, env, allowedVars)
  }
  return result
}

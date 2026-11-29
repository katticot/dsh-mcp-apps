import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { ClientCredentialsProvider } from '@modelcontextprotocol/sdk/client/auth-extensions.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import type { OAuthOptions } from '../config'
import { OAuthTokenStore, type StoredOAuthTokens } from './oauth-token-store'

function toWireTokens(tokens: StoredOAuthTokens): OAuthTokens {
  return {
    access_token: tokens.accessToken,
    refresh_token: tokens.refreshToken,
    token_type: tokens.tokenType ?? 'Bearer',
    scope: tokens.scope,
    expires_in: tokens.expiresAt !== undefined ? Math.max(0, Math.round((tokens.expiresAt - Date.now()) / 1000)) : undefined,
  }
}

function toStoredTokens(tokens: OAuthTokens): StoredOAuthTokens {
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    tokenType: tokens.token_type,
    scope: tokens.scope,
    expiresAt: tokens.expires_in !== undefined ? Date.now() + tokens.expires_in * 1000 : undefined,
  }
}

/**
 * Per-server `OAuthClientProvider`, backed by {@link OAuthTokenStore}.
 *
 * `codeVerifier()`/`saveCodeVerifier()` below are never actually invoked by
 * this plugin's own flow and exist only to satisfy the interface (both are
 * required, not optional) — see `ServerPool.getAuthorizeUrl` for why and how
 * this plugin bypasses the SDK's `auth()` orchestrator instead.
 */
export class RemoteOAuthProvider implements OAuthClientProvider {
  private readonly serverName: string
  private readonly options: OAuthOptions
  private readonly store: OAuthTokenStore
  /** This DSH host's configured `externalUrl` (`Config.externalUrl`) — never derived from a request, since it's baked into dynamic client registration and must stay stable across authorize/callback/refresh. */
  private readonly resolveBaseUrl: () => string
  private inFlightCodeVerifier: string | undefined

  constructor(serverName: string, options: true | OAuthOptions, baseUrl: string | (() => string), store: OAuthTokenStore = new OAuthTokenStore()) {
    this.serverName = serverName
    this.options = options === true ? {} : options
    // A getter lets the host-owned loopback address (known only after the listener starts) reach a provider created earlier.
    this.resolveBaseUrl = typeof baseUrl === 'function' ? baseUrl : () => baseUrl
    this.store = store
  }

  get redirectUrl(): string {
    return `${this.resolveBaseUrl().replace(/\/$/, '')}/api/mcp-apps/oauth/callback?server=${encodeURIComponent(this.serverName)}`
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'dsh-mcp-apps',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: this.options.clientSecret ? 'client_secret_post' : 'none',
      scope: this.options.scopes?.join(' '),
    }
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    if (this.options.clientId) {
      return { client_id: this.options.clientId, client_secret: this.options.clientSecret }
    }
    return this.store.getClientInformation(this.serverName) as OAuthClientInformationMixed | undefined
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    if (this.options.clientId) return
    this.store.setClientInformation(this.serverName, clientInformation)
  }

  tokens(): OAuthTokens | undefined {
    const stored = this.store.getTokens(this.serverName)
    return stored ? toWireTokens(stored) : undefined
  }

  saveTokens(tokens: OAuthTokens): void {
    this.store.setTokens(this.serverName, toStoredTokens(tokens))
  }

  /** No-op — see `ServerPool.getAuthorizeUrl` for how the authorize URL actually reaches the caller. */
  redirectToAuthorization(): void {}

  saveCodeVerifier(codeVerifier: string): void {
    this.inFlightCodeVerifier = codeVerifier
  }

  codeVerifier(): string {
    if (!this.inFlightCodeVerifier) {
      throw new Error(`No PKCE code verifier available for server "${this.serverName}"`)
    }
    return this.inFlightCodeVerifier
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    switch (scope) {
      case 'all':
        this.store.clear(this.serverName)
        break
      case 'client':
        this.store.clearClientInformation(this.serverName)
        break
      case 'tokens':
        this.store.clearTokens(this.serverName)
        break
      case 'verifier':
        this.inFlightCodeVerifier = undefined
        break
      case 'discovery':
        // Discovery state isn't persisted by this provider — nothing to clear.
        break
    }
  }
}

/**
 * Per-server `OAuthClientProvider` for the `client_credentials` grant
 * (machine-to-machine): no user agent, no redirect URI, no PKCE.
 *
 * The SDK's own {@link ClientCredentialsProvider} supplies the client
 * metadata, static client information, and the
 * `prepareTokenRequest()` that makes the SDK fetch a token without any
 * browser step (`auth()` treats a provider with no `redirectUrl` as
 * non-interactive). This wrapper only replaces its in-memory token cache
 * with {@link OAuthTokenStore}, so a token survives a plugin restart and a
 * `401` mid-session triggers the SDK's normal re-fetch path.
 */
export class ClientCredentialsOAuthProvider implements OAuthClientProvider {
  private readonly serverName: string
  private readonly store: OAuthTokenStore
  private readonly delegate: ClientCredentialsProvider

  constructor(
    serverName: string,
    options: Pick<OAuthOptions, 'clientId' | 'clientSecret' | 'scopes'>,
    store: OAuthTokenStore = new OAuthTokenStore()
  ) {
    if (!options.clientId || !options.clientSecret) {
      throw new Error(
        `Server "${serverName}" uses oauth.grantType "client_credentials" and requires oauth.clientId and oauth.clientSecret`
        + ' (a `${VAR}` secret that expands to an empty string counts as missing — a secret-shaped variable name such as M2M_SECRET must be listed in the server\'s allowedVars)'
      )
    }
    this.serverName = serverName
    this.store = store
    this.delegate = new ClientCredentialsProvider({
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      clientName: 'dsh-mcp-apps',
      scope: options.scopes?.join(' '),
    })
  }

  /** `undefined` marks this as a non-interactive flow for the SDK's `auth()`. */
  get redirectUrl(): undefined {
    return undefined
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.delegate.clientMetadata
  }

  clientInformation(): OAuthClientInformationMixed {
    return this.delegate.clientInformation()
  }

  /** Static credentials only: there is no dynamic registration to persist. */
  saveClientInformation(): void {}

  tokens(): OAuthTokens | undefined {
    const stored = this.store.getTokens(this.serverName)
    return stored ? toWireTokens(stored) : undefined
  }

  saveTokens(tokens: OAuthTokens): void {
    this.store.setTokens(this.serverName, toStoredTokens(tokens))
  }

  /** No browser to send anywhere; the SDK never calls this for a non-interactive flow. */
  redirectToAuthorization(): void {
    throw new Error('redirectToAuthorization is not used for the client_credentials flow')
  }

  saveCodeVerifier(): void {}

  codeVerifier(): string {
    throw new Error('codeVerifier is not used for the client_credentials flow')
  }

  prepareTokenRequest(scope?: string): URLSearchParams {
    return this.delegate.prepareTokenRequest(scope)
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    switch (scope) {
      case 'all':
      case 'tokens':
        this.store.clearTokens(this.serverName)
        break
      case 'client':
      case 'verifier':
      case 'discovery':
        // Static credentials, no PKCE, no persisted discovery state.
        break
    }
  }
}

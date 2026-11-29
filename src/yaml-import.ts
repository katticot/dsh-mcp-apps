import type { ServerConfig } from './config'
import { validateRemoteUrlSyntax } from './transports/remote'

/**
 * Returns why a YAML server cannot move to the UI store, or `null` when it can.
 * Privileged settings (stdio, env expansion, `allow` policies, URL elicitation,
 * iframe permissions) stay in `cordis.patch.yml` on purpose: the UI path never
 * accepts them (see docs/security.md, "UI-Managed Server Boundaries").
 */
export function yamlImportBlocker(cfg: ServerConfig | undefined): string | null {
  if (!cfg) return 'Server not found'
  if (cfg.transport === 'stdio') return 'Local (stdio) servers must stay in cordis.patch.yml'
  if (cfg.allowedVars && cfg.allowedVars.length > 0) return 'Uses allowedVars (environment access)'
  if (cfg.allowedPermissions && cfg.allowedPermissions.length > 0) return 'Uses allowedPermissions'
  if (cfg.allowAppToolCalls === 'allow' || cfg.allowAppToolCalls === true) return 'allowAppToolCalls is "allow"'
  if (cfg.allowAppMessages === 'allow' || cfg.allowAppMessages === true) return 'allowAppMessages is "allow"'
  if (cfg.elicitation === 'url' || cfg.elicitation === 'all') return 'Uses URL elicitation'
  // Env expansion (`${VAR}`) only exists for YAML servers; the UI store would keep it as a literal.
  if (JSON.stringify({ url: cfg.url, headers: cfg.headers, oauth: cfg.oauth }).includes('${')) {
    return 'References environment variables (${VAR})'
  }
  // UI-managed servers run behind the SSRF guard, so the URL must pass it too.
  try {
    validateRemoteUrlSyntax(cfg.url)
  } catch {
    // Fixed text on purpose: `servers/status` is public and must not echo the URL.
    return 'URL not allowed for UI servers (invalid, insecure or private address)'
  }
  return null
}

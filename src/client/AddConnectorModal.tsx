import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { ClientConnectionRpc } from './McpAppToolView'
import { useSurfaceColors } from './surface'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled)',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter(el => el.getAttribute('aria-hidden') !== 'true')
}

export function trapFocusInContainer(e: KeyboardEvent, container: HTMLElement): void {
  if (e.key !== 'Tab') return
  const focusables = getFocusableElements(container)
  if (focusables.length === 0) {
    e.preventDefault()
    return
  }
  const first = focusables[0]!
  const last = focusables[focusables.length - 1]!
  const active = document.activeElement
  if (e.shiftKey) {
    if (active === first || !(active instanceof Node) || !container.contains(active)) {
      e.preventDefault()
      last.focus()
    }
  } else if (active === last || !(active instanceof Node) || !container.contains(active)) {
    e.preventDefault()
    first.focus()
  }
}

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
  allowAppMessages?: 'deny' | 'approve'
  elicitation?: 'deny' | 'form'
  enableTasks: boolean
  maxMessageBytes?: number
  reconnectOptions?: { maxRetries?: number; initialDelayMs?: number; maxDelayMs?: number; backoffFactor?: number }
  hasExternalUrl?: boolean
}

export interface ProbeResult {
  ok: boolean
  transport?: 'streamable-http' | 'sse'
  auth: 'none' | 'oauth-dcr' | 'oauth-static' | 'header'
  hasExternalUrl: boolean
  serverName?: string
  error?: string
}

export interface AddConnectorModalProps {
  connection: ClientConnectionRpc
  mode: 'create' | 'edit'
  initialConfig?: MaskedUiServerConfig
  onClose: () => void
  onSaved: () => void
}

type AuthMode = 'none' | 'header' | 'oauth-dcr' | 'oauth-static' | 'oauth-m2m'

interface HeaderEntry {
  id: number
  key: string
  value: string
  isMaskedSecret: boolean
}

const LOCAL_SERVER_NAME_REGEX = /^(?!.*__)(?!.*_$)[a-zA-Z0-9_-]+$/
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

export function slugifyServerName(input: string): string {
  const slug = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/__+/g, '_')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  return slug
}

function isValidServerSlug(slug: string): boolean {
  return slug.length > 0 && !FORBIDDEN_NAMES.has(slug) && LOCAL_SERVER_NAME_REGEX.test(slug)
}

function getOriginSafe(rawUrl: string): string | null {
  try {
    return new URL(rawUrl.trim()).origin
  } catch {
    return null
  }
}

function initialAuthMode(cfg?: MaskedUiServerConfig): AuthMode {
  if (!cfg) return 'none'
  if (cfg.oauth === true) return 'oauth-dcr'
  if (cfg.oauth && typeof cfg.oauth === 'object') {
    return cfg.oauth.grantType === 'client_credentials' ? 'oauth-m2m' : 'oauth-static'
  }
  if (Object.keys(cfg.headers ?? {}).length > 0) return 'header'
  return 'none'
}

export function AddConnectorModal({ connection, mode, initialConfig, onClose, onSaved }: AddConnectorModalProps) {
  const surface = useSurfaceColors()
  const isEdit = mode === 'edit' && Boolean(initialConfig)

  const [step, setStep] = useState<'url' | 'configure'>(isEdit ? 'configure' : 'url')
  const [nameInput, setNameInput] = useState(initialConfig?.name ?? '')
  const [urlInput, setUrlInput] = useState(initialConfig?.url ?? '')
  const [transport, setTransport] = useState<'streamable-http' | 'sse'>(initialConfig?.transport ?? 'streamable-http')
  const [authMode, setAuthMode] = useState<AuthMode>(() => initialAuthMode(initialConfig))
  const [hasExternalUrl, setHasExternalUrl] = useState(() => initialConfig?.hasExternalUrl ?? true)
  // Stored headers are kept when saving in an OAuth mode (a connector can carry
  // both); this is the escape hatch that lets the user drop one deliberately.
  const [droppedHeaderKeys, setDroppedHeaderKeys] = useState<string[]>([])
  const [probeError, setProbeError] = useState<string | null>(null)

  // Header / Bearer auth state
  const [headerEntries, setHeaderEntries] = useState<HeaderEntry[]>(() => {
    if (!initialConfig) return [{ id: 1, key: 'Authorization', value: '', isMaskedSecret: false }]
    const secretSet = new Set(initialConfig.secretKeys ?? [])
    const entries = Object.entries(initialConfig.headers ?? {}).map(([k, v], i) => ({
      id: i + 1,
      key: k,
      value: v,
      isMaskedSecret: secretSet.has(k) && v === '',
    }))
    return entries.length > 0 ? entries : [{ id: 1, key: 'Authorization', value: '', isMaskedSecret: false }]
  })
  const [nextHeaderId, setNextHeaderId] = useState(() => (initialConfig ? Object.keys(initialConfig.headers ?? {}).length + 2 : 2))

  // OAuth static / M2M state
  const [clientId, setClientId] = useState(() =>
    initialConfig?.oauth && initialConfig.oauth !== true ? (initialConfig.oauth.clientId ?? '') : ''
  )
  const [clientSecret, setClientSecret] = useState('')
  const [hasExistingClientSecret] = useState(() =>
    Boolean(initialConfig?.oauth && initialConfig.oauth !== true && initialConfig.oauth.hasClientSecret)
  )
  const [scopesInput, setScopesInput] = useState(() =>
    initialConfig?.oauth && initialConfig.oauth !== true ? (initialConfig.oauth.scopes?.join(' ') ?? '') : ''
  )

  // Advanced settings
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [timeoutInput, setTimeoutInput] = useState(() =>
    initialConfig?.toolCallTimeoutMs !== undefined ? String(initialConfig.toolCallTimeoutMs) : ''
  )
  const [allowAppToolCalls, setAllowAppToolCalls] = useState<'deny' | 'approve'>(initialConfig?.allowAppToolCalls ?? 'deny')
  const [enableTasks, setEnableTasks] = useState(initialConfig?.enableTasks ?? false)
  const [allowAppMessages, setAllowAppMessages] = useState<'deny' | 'approve'>(initialConfig?.allowAppMessages ?? 'approve')
  const [elicitation, setElicitation] = useState<'deny' | 'form'>(initialConfig?.elicitation ?? 'form')
  const [maxRetriesInput, setMaxRetriesInput] = useState(() =>
    initialConfig?.reconnectOptions?.maxRetries !== undefined ? String(initialConfig.reconnectOptions.maxRetries) : ''
  )

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  )

  const effectiveSlug = useMemo(
    () => (isEdit && initialConfig ? initialConfig.name : slugifyServerName(nameInput)),
    [isEdit, initialConfig, nameInput]
  )

  const originChanged = useMemo(() => {
    if (!isEdit || !initialConfig) return false
    const oldOrigin = getOriginSafe(initialConfig.url)
    const newOrigin = getOriginSafe(urlInput)
    return Boolean(oldOrigin && newOrigin && oldOrigin !== newOrigin)
  }, [isEdit, initialConfig, urlInput])

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog) {
      const active = document.activeElement
      if (!(active instanceof Node) || !dialog.contains(active)) {
        const focusables = getFocusableElements(dialog)
        const preferred = focusables.find(el => el.tagName === 'INPUT' || el.tagName === 'SELECT') ?? focusables[0]
        preferred?.focus()
      }
    }
    return () => {
      const prev = previousFocusRef.current
      if (prev && prev.isConnected) {
        prev.focus()
      }
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault()
        onClose()
        return
      }
      if (e.key === 'Tab' && dialogRef.current) {
        trapFocusInContainer(e, dialogRef.current)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  const submitUpsert = async (override?: {
    transport?: 'streamable-http' | 'sse'
    authMode?: AuthMode
  }) => {
    if (!isValidServerSlug(effectiveSlug)) {
      setError('Enter a valid connector name (letters, digits, "-" or "_", no "__" or trailing "_")')
      return
    }
    const trimmedUrl = urlInput.trim()
    if (!trimmedUrl) {
      setError('MCP server URL is required')
      return
    }

    const activeTransport = override?.transport ?? transport
    const activeAuth = override?.authMode ?? authMode

    let parsedTimeout: number | undefined
    const trimmedTimeout = timeoutInput.trim()
    if (trimmedTimeout.length > 0) {
      const n = Number(trimmedTimeout)
      if (!Number.isFinite(n) || n < 1) {
        setError('Tool call timeout must be a positive number of milliseconds')
        return
      }
      parsedTimeout = Math.floor(n)
    }

    let parsedMaxRetries: number | undefined
    const trimmedRetries = maxRetriesInput.trim()
    const clearedMaxRetries = trimmedRetries.length === 0
    if (trimmedRetries.length > 0) {
      const n = Number(trimmedRetries)
      if (!Number.isFinite(n) || n < 0) {
        setError('Reconnect attempts must be zero or a positive number')
        return
      }
      parsedMaxRetries = Math.floor(n)
    }

    let headers: Record<string, string> | undefined
    const preserveHeaderKeys: string[] = []
    // A connector can carry both stored headers and OAuth (YAML import allows
    // that). Choosing an OAuth mode would otherwise send `headers: {}` and
    // silently delete them, so re-send the stored keys with empty values and let
    // the host restore them from the stored config. Choosing `none` is an
    // explicit request for no authentication and clears them instead.
    const storedHeaderKeys = Object.keys(initialConfig?.headers ?? {})
    const keptStoredHeaderKeys = storedHeaderKeys.filter(k => !droppedHeaderKeys.includes(k))
    const preservesStoredHeaders = activeAuth !== 'header' && activeAuth !== 'none' && !originChanged
    if (preservesStoredHeaders) {
      const merged: Record<string, string> = {}
      for (const key of keptStoredHeaderKeys) {
        merged[key] = ''
        preserveHeaderKeys.push(key)
      }
      // A value typed while the header view was open must not be dropped just
      // because the save happens in an OAuth mode.
      for (const entry of headerEntries) {
        const key = entry.key.trim()
        if (key && entry.value.length > 0) merged[key] = entry.value
      }
      if (Object.keys(merged).length > 0) headers = merged
    }
    if (activeAuth === 'header') {
      headers = {}
      for (const entry of headerEntries) {
        const k = entry.key.trim()
        if (!k) continue
        if (entry.value.length > 0) {
          headers[k] = entry.value
        } else if (entry.isMaskedSecret && !originChanged) {
          headers[k] = ''
          preserveHeaderKeys.push(k)
        }
      }
      if (Object.keys(headers).length === 0) {
        setError('Enter at least one header or Bearer token')
        return
      }
    }

    let oauth: Record<string, unknown> | boolean = false
    const scopes = scopesInput
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean)

    if (activeAuth === 'oauth-dcr') {
      oauth = scopes.length > 0 ? { grantType: 'authorization_code', scopes } : true
    } else if (activeAuth === 'oauth-static' || activeAuth === 'oauth-m2m') {
      const grantType = activeAuth === 'oauth-m2m' ? 'client_credentials' : 'authorization_code'
      const trimmedClientId = clientId.trim()
      if (!trimmedClientId) {
        setError('OAuth Client ID is required')
        return
      }
      const hasSecret = clientSecret.length > 0 || (hasExistingClientSecret && !originChanged)
      if (grantType === 'client_credentials' && !hasSecret) {
        setError('OAuth Client Secret is required for machine-to-machine (client_credentials)')
        return
      }
      oauth = {
        grantType,
        clientId: trimmedClientId,
        ...(clientSecret.length > 0 ? { clientSecret } : {}),
        preserveClientSecret: !originChanged && hasExistingClientSecret && clientSecret.length === 0,
        ...(scopes.length > 0 ? { scopes } : {}),
      }
    }

    setBusy(true)
    setError(null)
    try {
      const res = await connection.rpc.call('/api', 'mcp-apps/servers/upsert', {
        name: effectiveSlug,
        transport: activeTransport,
        url: trimmedUrl,
        headers: headers ?? {},
        ...(preserveHeaderKeys.length > 0 ? { preserveHeaderKeys } : {}),
        oauth,
        ...(parsedTimeout !== undefined ? { toolCallTimeoutMs: parsedTimeout } : {}),
        allowAppToolCalls,
        allowAppMessages,
        elicitation,
        enableTasks,
        ...(parsedMaxRetries !== undefined
          ? { reconnectOptions: { ...(initialConfig?.reconnectOptions ?? {}), maxRetries: parsedMaxRetries } }
          : clearedMaxRetries && initialConfig?.reconnectOptions?.maxRetries !== undefined
            // Emptying the field sends an explicit null so the host clears the
            // stored value instead of inheriting it.
            ? { reconnectOptions: { ...(initialConfig.reconnectOptions ?? {}), maxRetries: null } }
            : {}),
      })
      if (!res.ok) {
        setError(res.error.message)
        return
      }
      onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleContinueStep1 = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!isValidServerSlug(effectiveSlug)) {
      setError('Enter a valid connector name (letters, digits, "-" or "_", no "__" or trailing "_")')
      return
    }
    const trimmedUrl = urlInput.trim()
    if (!trimmedUrl) {
      setError('MCP server URL is required')
      return
    }

    setBusy(true)
    setError(null)
    setProbeError(null)
    try {
      const res = await connection.rpc.call('/api', 'mcp-apps/servers/probe', { url: trimmedUrl })
      if (!res.ok) {
        setError(res.error.message)
        return
      }
      const probe = (res.value ?? {}) as ProbeResult
      setHasExternalUrl(probe.hasExternalUrl !== false)
      const detectedTransport = probe.transport ?? 'streamable-http'
      setTransport(detectedTransport)

      if (probe.ok && probe.auth === 'none') {
        setBusy(false)
        await submitUpsert({ transport: detectedTransport, authMode: 'none' })
        return
      }
      if (probe.ok && probe.auth === 'oauth-dcr' && probe.hasExternalUrl) {
        setBusy(false)
        await submitUpsert({ transport: detectedTransport, authMode: 'oauth-dcr' })
        return
      }

      if (probe.ok) {
        setAuthMode(probe.auth)
      } else {
        setAuthMode('none')
        setProbeError(probe.error ?? 'Could not auto-detect server configuration. You can configure transport and authentication manually.')
      }
      setStep('configure')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const addHeaderRow = () => {
    setHeaderEntries(prev => [...prev, { id: nextHeaderId, key: '', value: '', isMaskedSecret: false }])
    setNextHeaderId(n => n + 1)
  }

  const removeHeaderRow = (id: number) => {
    // Deleting a row for a stored header also drops it from the stored set, so
    // switching to an OAuth mode cannot re-list (and silently re-send) a header
    // the user just deleted from the header view.
    const removed = headerEntries.find(item => item.id === id)
    const removedKey = removed?.key.trim()
    if (removedKey && Object.hasOwn(initialConfig?.headers ?? {}, removedKey)) {
      setDroppedHeaderKeys(prev => prev.includes(removedKey) ? prev : [...prev, removedKey])
    }
    setHeaderEntries(prev => prev.filter(item => item.id !== id))
  }

  const storedHeaderKeysForUi = Object.keys(initialConfig?.headers ?? {})
  const showExternalUrlNotice = (authMode === 'oauth-dcr' || authMode === 'oauth-static') && !hasExternalUrl

  return (
    <div
      style={BACKDROP_STYLE}
      data-mcp-apps-connector-modal
      onClick={e => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="dsh-mcp-connector-modal-title"
        style={{ ...DIALOG_STYLE, ...surface }}
      >
        <style>{MODAL_STYLE_CSS}</style>
        <div style={HEADER_STYLE}>
          <h2 id="dsh-mcp-connector-modal-title" style={TITLE_STYLE}>
            {isEdit ? `Edit ${initialConfig?.name}` : 'Add custom connector'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close modal"
            className="mcpModalSecondary"
            style={CLOSE_BUTTON_STYLE}
          >
            ✕
          </button>
        </div>

        {step === 'url' ? (
          <form onSubmit={handleContinueStep1} style={BODY_STYLE}>
            <div style={FIELD_STYLE}>
              <label htmlFor="dsh-mcp-connector-name" style={LABEL_STYLE}>Name</label>
              <input
                id="dsh-mcp-connector-name"
                type="text"
                value={nameInput}
                onChange={e => setNameInput(e.target.value)}
                placeholder="e.g. Linear"
                autoFocus
                disabled={busy}
                className="mcpModalControl"
                style={INPUT_STYLE}
              />
              {nameInput.trim() && effectiveSlug !== nameInput.trim() ? (
                <div style={HINT_STYLE} data-mcp-apps-slug-preview>
                  ID: <code>{effectiveSlug || '—'}</code>
                </div>
              ) : (
                <div style={HINT_STYLE}>Used as the unique connector identifier in tool names.</div>
              )}
            </div>

            <div style={FIELD_STYLE}>
              <label htmlFor="dsh-mcp-connector-url" style={LABEL_STYLE}>MCP server URL</label>
              <input
                id="dsh-mcp-connector-url"
                type="text"
                inputMode="url"
                value={urlInput}
                onChange={e => setUrlInput(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
                disabled={busy}
                className="mcpModalControl"
                style={INPUT_STYLE}
              />
              <div style={HINT_STYLE}>Use https:// (or http://localhost for local servers).</div>
            </div>

            <div style={WARNING_BOX_STYLE} role="note">
              Only connect to MCP servers you trust. Remote servers can inspect data you share with them and expose tools to the assistant.
            </div>

            {error ? (
              <div style={ERROR_BOX_STYLE} role="alert">{error}</div>
            ) : null}

            <div style={FOOTER_STYLE}>
              <button type="button" onClick={onClose} disabled={busy} className="mcpModalSecondary" style={SECONDARY_BTN_STYLE}>
                Cancel
              </button>
              <button
                type="submit"
                disabled={busy || !nameInput.trim() || !urlInput.trim()}
                className="mcpModalPrimary"
                style={PRIMARY_BTN_STYLE}
              >
                {busy ? 'Checking…' : 'Continue'}
              </button>
            </div>
          </form>
        ) : (
          <form
            onSubmit={e => {
              e.preventDefault()
              void submitUpsert()
            }}
            style={BODY_STYLE}
          >
            {probeError ? (
              <div style={INFO_BOX_STYLE} role="status">{probeError}</div>
            ) : null}

            <div style={FIELD_STYLE}>
              <label htmlFor="dsh-mcp-connector-name-edit" style={LABEL_STYLE}>Name</label>
              <input
                id="dsh-mcp-connector-name-edit"
                type="text"
                value={isEdit ? (initialConfig?.name ?? '') : nameInput}
                onChange={e => setNameInput(e.target.value)}
                disabled={isEdit || busy}
                style={{ ...INPUT_STYLE, opacity: isEdit ? 0.65 : 1 }}
              />
            </div>

            <div style={FIELD_STYLE}>
              <label htmlFor="dsh-mcp-connector-url-edit" style={LABEL_STYLE}>MCP server URL</label>
              <input
                id="dsh-mcp-connector-url-edit"
                type="text"
                inputMode="url"
                value={urlInput}
                onChange={e => setUrlInput(e.target.value)}
                disabled={busy}
                className="mcpModalControl"
                style={INPUT_STYLE}
              />
              {originChanged ? (
                <div style={WARNING_TEXT_STYLE} data-mcp-apps-origin-warning>
                  URL origin changed — existing credentials will be cleared on save.
                </div>
              ) : null}
            </div>

            <div style={FIELD_STYLE}>
              <label htmlFor="dsh-mcp-connector-auth" style={LABEL_STYLE}>Authentication</label>
              <select
                id="dsh-mcp-connector-auth"
                value={authMode}
                onChange={e => setAuthMode(e.target.value as AuthMode)}
                disabled={busy}
                style={INPUT_STYLE}
              >
                <option value="none">None</option>
                <option value="header">Bearer token / Custom headers</option>
                <option value="oauth-dcr">OAuth (Dynamic registration)</option>
                <option value="oauth-static">OAuth (Static client)</option>
                <option value="oauth-m2m">OAuth (Client credentials / M2M)</option>
              </select>
            </div>

            {authMode !== 'header' && authMode !== 'none' && storedHeaderKeysForUi.length > 0 ? (
              <div style={FIELD_STYLE} data-mcp-apps-stored-headers>
                <span style={LABEL_STYLE}>Stored request headers</span>
                {storedHeaderKeysForUi.map(key => {
                  const dropped = droppedHeaderKeys.includes(key)
                  return (
                    <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
                      <code style={{ flex: '1 1 auto' }}>{key}</code>
                      <span style={{ color: 'var(--dsw-alias-label-secondary, #4b5563)' }}>
                        {dropped ? 'will be removed' : originChanged ? 'cleared (URL origin changed)' : 'kept on save'}
                      </span>
                      {!originChanged ? (
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`${dropped ? 'Keep' : 'Remove'} stored header ${key}`}
                          onClick={() => setDroppedHeaderKeys(prev => dropped ? prev.filter(k => k !== key) : [...prev, key])}
                          className="mcpConnLink"
                          style={LINK_BTN_STYLE}
                          data-mcp-apps-toggle-header={key}
                        >
                          {dropped ? 'Keep' : 'Remove'}
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : null}

            {showExternalUrlNotice ? (
              <div style={WARNING_BOX_STYLE} role="note" data-mcp-apps-external-url-hint>
                Browser sign-in completes against this host's loopback callback, so it only works from a
                browser on this machine. To use DSH from another device, set <code>externalUrl</code> in{' '}
                <code>cordis.patch.yml</code> (e.g. <code>externalUrl: https://your-dsh-host.example.com</code>).
              </div>
            ) : null}

            {authMode === 'header' ? (
              <div style={FIELD_STYLE}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span style={LABEL_STYLE}>Request headers</span>
                  <button type="button" onClick={addHeaderRow} disabled={busy} style={LINK_BTN_STYLE}>
                    + Add header
                  </button>
                </div>
                {headerEntries.map(entry => (
                  <div key={entry.id} style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input
                      type="text"
                      value={entry.key}
                      onChange={e => {
                        const val = e.target.value
                        setHeaderEntries(prev => prev.map(item => item.id === entry.id ? { ...item, key: val } : item))
                      }}
                      placeholder="Authorization"
                      aria-label="Header name"
                      disabled={busy}
                      style={{ ...INPUT_STYLE, flex: '1 1 38%' }}
                    />
                    <input
                      type="password"
                      value={entry.value}
                      onChange={e => {
                        const val = e.target.value
                        setHeaderEntries(prev => prev.map(item => item.id === entry.id ? { ...item, value: val } : item))
                      }}
                      placeholder={entry.isMaskedSecret && !originChanged ? '•••••••• (unchanged)' : 'Bearer …'}
                      aria-label="Header value"
                      disabled={busy}
                      style={{ ...INPUT_STYLE, flex: '1 1 56%' }}
                    />
                    {headerEntries.length > 1 ? (
                      <button
                        type="button"
                        onClick={() => removeHeaderRow(entry.id)}
                        disabled={busy}
                        aria-label={`Remove header ${entry.key || entry.id}`}
                        style={ICON_BTN_STYLE}
                      >
                        ✕
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {authMode === 'oauth-static' || authMode === 'oauth-m2m' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={FIELD_STYLE}>
                  <label htmlFor="dsh-mcp-oauth-client-id" style={LABEL_STYLE}>Client ID</label>
                  <input
                    id="dsh-mcp-oauth-client-id"
                    type="text"
                    value={clientId}
                    onChange={e => setClientId(e.target.value)}
                    disabled={busy}
                    style={INPUT_STYLE}
                  />
                </div>
                <div style={FIELD_STYLE}>
                  <label htmlFor="dsh-mcp-oauth-client-secret" style={LABEL_STYLE}>
                    Client Secret{authMode === 'oauth-static' ? ' (optional)' : ''}
                  </label>
                  <input
                    id="dsh-mcp-oauth-client-secret"
                    type="password"
                    value={clientSecret}
                    onChange={e => setClientSecret(e.target.value)}
                    placeholder={hasExistingClientSecret && !originChanged ? '•••••••• (unchanged)' : ''}
                    disabled={busy}
                    style={INPUT_STYLE}
                  />
                </div>
                <div style={FIELD_STYLE}>
                  <label htmlFor="dsh-mcp-oauth-scopes" style={LABEL_STYLE}>Scopes (optional)</label>
                  <input
                    id="dsh-mcp-oauth-scopes"
                    type="text"
                    value={scopesInput}
                    onChange={e => setScopesInput(e.target.value)}
                    placeholder="read write"
                    disabled={busy}
                    style={INPUT_STYLE}
                  />
                </div>
              </div>
            ) : null}

            <div>
              <button
                type="button"
                onClick={() => setAdvancedOpen(v => !v)}
                aria-expanded={advancedOpen}
                style={ADVANCED_TOGGLE_STYLE}
              >
                <span>{advancedOpen ? '▾' : '▸'} Advanced</span>
              </button>
              {advancedOpen ? (
                <div style={ADVANCED_PANEL_STYLE} data-mcp-apps-advanced-panel>
                  <div style={FIELD_STYLE}>
                    <label htmlFor="dsh-mcp-connector-transport" style={LABEL_STYLE}>Transport</label>
                    <select
                      id="dsh-mcp-connector-transport"
                      value={transport}
                      onChange={e => setTransport(e.target.value as 'streamable-http' | 'sse')}
                      disabled={busy}
                      style={INPUT_STYLE}
                    >
                      <option value="streamable-http">Streamable HTTP</option>
                      <option value="sse">SSE (legacy)</option>
                    </select>
                  </div>
                  <div style={FIELD_STYLE}>
                    <label htmlFor="dsh-mcp-connector-timeout" style={LABEL_STYLE}>Tool call timeout (ms)</label>
                    <input
                      id="dsh-mcp-connector-timeout"
                      type="number"
                      min={1}
                      value={timeoutInput}
                      onChange={e => setTimeoutInput(e.target.value)}
                      placeholder="30000 (default)"
                      disabled={busy}
                      className="mcpModalControl"
                      style={INPUT_STYLE}
                    />
                  </div>
                  <div style={FIELD_STYLE}>
                    <label htmlFor="dsh-mcp-connector-app-calls" style={LABEL_STYLE}>App tool calls</label>
                    <select
                      id="dsh-mcp-connector-app-calls"
                      value={allowAppToolCalls}
                      onChange={e => setAllowAppToolCalls(e.target.value as 'deny' | 'approve')}
                      disabled={busy}
                      style={INPUT_STYLE}
                    >
                      <option value="deny">Deny (blocked)</option>
                      <option value="approve">Approve (prompt per call)</option>
                    </select>
                  </div>
                  <div style={FIELD_STYLE}>
                    <label htmlFor="dsh-mcp-connector-app-messages" style={LABEL_STYLE}>App messages to the agent</label>
                    <select
                      id="dsh-mcp-connector-app-messages"
                      value={allowAppMessages}
                      onChange={e => setAllowAppMessages(e.target.value as 'deny' | 'approve')}
                      disabled={busy}
                      style={INPUT_STYLE}
                    >
                      <option value="approve">Approve (ask first)</option>
                      <option value="deny">Deny (blocked)</option>
                    </select>
                  </div>
                  <div style={FIELD_STYLE}>
                    <label htmlFor="dsh-mcp-connector-elicitation" style={LABEL_STYLE}>Server questions (elicitation)</label>
                    <select
                      id="dsh-mcp-connector-elicitation"
                      value={elicitation}
                      onChange={e => setElicitation(e.target.value as 'deny' | 'form')}
                      disabled={busy}
                      style={INPUT_STYLE}
                    >
                      <option value="form">Form (shown inside DSH)</option>
                      <option value="deny">Deny (blocked)</option>
                    </select>
                  </div>
                  <div style={FIELD_STYLE}>
                    <label htmlFor="dsh-mcp-connector-max-retries" style={LABEL_STYLE}>Reconnect attempts</label>
                    <input
                      id="dsh-mcp-connector-max-retries"
                      type="number"
                      min={0}
                      value={maxRetriesInput}
                      onChange={e => setMaxRetriesInput(e.target.value)}
                      placeholder="5 (default)"
                      disabled={busy}
                      className="mcpModalControl"
                      style={INPUT_STYLE}
                    />
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={enableTasks}
                      onChange={e => setEnableTasks(e.target.checked)}
                      disabled={busy}
                    />
                    <span>Enable MCP Tasks</span>
                  </label>
                </div>
              ) : null}
            </div>

            {error ? (
              <div style={ERROR_BOX_STYLE} role="alert">{error}</div>
            ) : null}

            <div style={FOOTER_STYLE}>
              {!isEdit ? (
                <button
                  type="button"
                  onClick={() => {
                    setError(null)
                    setStep('url')
                  }}
                  disabled={busy}
                  style={{ ...SECONDARY_BTN_STYLE, marginRight: 'auto' }}
                >
                  Back
                </button>
              ) : null}
              <button type="button" onClick={onClose} disabled={busy} style={SECONDARY_BTN_STYLE}>
                Cancel
              </button>
              <button type="submit" disabled={busy} style={PRIMARY_BTN_STYLE}>
                {busy ? 'Saving…' : isEdit ? 'Save' : 'Add'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

const MODAL_STYLE_CSS = `
.mcpModalControl:focus-visible,
.mcpModalPrimary:focus-visible,
.mcpModalSecondary:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #2563eb);
  outline-offset: 1px;
}
.mcpModalPrimary:hover:not(:disabled) {
  filter: brightness(0.95);
}
.mcpModalSecondary:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.mcpModalPrimary:disabled,
.mcpModalSecondary:disabled,
.mcpModalControl:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
`

const BACKDROP_STYLE: React.CSSProperties = {
  position: 'fixed',
  inset: 0,
  background: 'rgba(0, 0, 0, 0.45)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 16,
  zIndex: 9999,
}

const DIALOG_STYLE: React.CSSProperties = {
  width: '100%',
  maxWidth: 460,
  maxHeight: '90vh',
  overflowY: 'auto',
  borderRadius: 'var(--dsw-radius-lg, 14px)',
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16))',
  background: 'var(--dsw-alias-bg-elevated, Canvas)',
  color: 'var(--dsw-alias-label-primary, CanvasText)',
  boxShadow: '0 16px 40px rgba(0, 0, 0, 0.2)',
  padding: 20,
  fontSize: 13,
}

const HEADER_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  marginBottom: 14,
}

const TITLE_STYLE: React.CSSProperties = {
  margin: 0,
  fontSize: 16,
  fontWeight: 600,
}

const CLOSE_BUTTON_STYLE: React.CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #6b7280)',
  cursor: 'pointer',
  fontSize: 14,
  padding: '4px 6px',
  borderRadius: 6,
}

const BODY_STYLE: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
}

const FIELD_STYLE: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
}

const LABEL_STYLE: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: 'var(--dsw-alias-label-secondary, #374151)',
}

const INPUT_STYLE: React.CSSProperties = {
  font: 'inherit',
  fontSize: 13,
  padding: '7px 10px',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.2))',
  background: 'transparent',
  color: 'inherit',
  width: '100%',
  boxSizing: 'border-box',
}

const HINT_STYLE: React.CSSProperties = {
  fontSize: 11,
  color: 'var(--dsw-alias-label-tertiary, #6b7280)',
}

const WARNING_BOX_STYLE: React.CSSProperties = {
  fontSize: 12,
  lineHeight: 1.45,
  padding: '8px 10px',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  background: 'color-mix(in srgb, var(--dsw-alias-state-warning-primary, #b54708) 10%, transparent)',
  border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary, #b54708) 25%, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
}

const INFO_BOX_STYLE: React.CSSProperties = {
  fontSize: 12,
  lineHeight: 1.45,
  padding: '8px 10px',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  background: 'color-mix(in srgb, currentColor 5%, transparent)',
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))',
}

const ERROR_BOX_STYLE: React.CSSProperties = {
  fontSize: 12,
  padding: '8px 10px',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 10%, transparent)',
  color: 'var(--dsw-alias-state-error-primary, #b42318)',
}

const WARNING_TEXT_STYLE: React.CSSProperties = {
  fontSize: 11,
  color: 'var(--dsw-alias-state-warning-primary, #b54708)',
}

const ADVANCED_TOGGLE_STYLE: React.CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #4b5563)',
  cursor: 'pointer',
  font: 'inherit',
  fontSize: 12,
  fontWeight: 600,
  padding: '2px 0',
}

const ADVANCED_PANEL_STYLE: React.CSSProperties = {
  marginTop: 8,
  padding: 10,
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))',
  display: 'flex',
  flexDirection: 'column',
  gap: 10,
}

const FOOTER_STYLE: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'flex-end',
  gap: 8,
  marginTop: 6,
}

const SECONDARY_BTN_STYLE: React.CSSProperties = {
  font: 'inherit',
  fontSize: 12,
  fontWeight: 600,
  padding: '6px 12px',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.2))',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
}

const PRIMARY_BTN_STYLE: React.CSSProperties = {
  font: 'inherit',
  fontSize: 12,
  fontWeight: 600,
  padding: '6px 14px',
  borderRadius: 'var(--dsw-radius-sm, 8px)',
  border: '1px solid transparent',
  background: 'var(--dsw-alias-state-info-primary, #2563eb)',
  color: '#ffffff',
  cursor: 'pointer',
}

const LINK_BTN_STYLE: React.CSSProperties = {
  border: 'none',
  background: 'transparent',
  color: 'var(--dsw-alias-state-info-primary, #2563eb)',
  cursor: 'pointer',
  fontSize: 11,
  fontWeight: 600,
  padding: 0,
}

const ICON_BTN_STYLE: React.CSSProperties = {
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16))',
  background: 'transparent',
  color: 'inherit',
  borderRadius: 6,
  padding: '4px 7px',
  cursor: 'pointer',
  fontSize: 11,
}

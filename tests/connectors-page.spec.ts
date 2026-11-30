// @vitest-environment jsdom
import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConnectorsPage } from '../src/client/ConnectorsPage'
import { groupToolsByNamespace } from '../src/client/ToolsDrawer'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = input instanceof HTMLSelectElement ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

function makeServers() {
  return [
    {
      name: 'linear',
      transport: 'streamable-http',
      connected: true,
      toolCount: 2,
      uiToolCount: 1,
      source: 'ui',
      authKind: 'oauth',
      oauth: { state: 'authenticated', grantType: 'authorization_code' },
      tools: [
        { rawName: 'search_issues', publicName: 'mcp__linear__search_issues', visibility: 'both', hasUi: true },
        { rawName: 'update_issue', publicName: 'mcp__linear__update_issue', visibility: 'model', hasUi: false },
      ],
    },
    {
      name: 'local-sqlite',
      transport: 'stdio',
      connected: true,
      toolCount: 1,
      uiToolCount: 0,
      source: 'yaml',
      authKind: 'none',
      tools: [
        { rawName: 'run_query', publicName: 'mcp__local-sqlite__run_query', visibility: 'model', hasUi: false },
      ],
    },
    {
      name: 'notion',
      transport: 'sse',
      connected: false,
      toolCount: 0,
      uiToolCount: 0,
      source: 'ui',
      authKind: 'oauth',
      oauth: { state: 'unauthenticated', grantType: 'authorization_code' },
    },
    {
      name: 'broken-m2m',
      transport: 'streamable-http',
      connected: false,
      toolCount: 0,
      uiToolCount: 0,
      source: 'ui',
      authKind: 'm2m',
      oauth: { state: 'expired', grantType: 'client_credentials' },
      lastError: 'token endpoint 502',
    },
  ]
}

describe('ConnectorsPage & AddConnectorModal', () => {
  let container: HTMLDivElement | undefined
  let root: Root | undefined

  afterEach(() => {
    if (root) act(() => root!.unmount())
    container?.remove()
    container = undefined
    root = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  async function renderPage(call: ReturnType<typeof vi.fn>) {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(React.createElement(ConnectorsPage, {
        connection: { rpc: { call } } as any,
      }))
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  it('renders 4-column table with Type/Auth/Status badges and zero nested buttons', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: makeServers() }
      if (endpoint === 'mcp-apps/servers/config') return { ok: true as const, value: [] }
      if (endpoint === 'mcp-apps/tasks/list') return { ok: true as const, value: [] }
      return { ok: true as const, value: null }
    })

    await renderPage(call)

    const linearRow = container!.querySelector('[data-mcp-apps-connector-row="linear"]')!
    expect(linearRow.textContent).toContain('Web')
    expect(linearRow.textContent).toContain('Custom')
    expect(linearRow.textContent).toContain('OAuth')
    expect(linearRow.textContent).toContain('2 tools (1 UI)')

    const localRow = container!.querySelector('[data-mcp-apps-connector-row="local-sqlite"]')!
    expect(localRow.textContent).toContain('Local')
    expect(localRow.textContent).toContain('YAML')
    expect(localRow.textContent).toContain('—')

    const notionRow = container!.querySelector('[data-mcp-apps-connector-row="notion"]')!
    expect(notionRow.textContent).toContain('Connect')

    const m2mRow = container!.querySelector('[data-mcp-apps-connector-row="broken-m2m"]')!
    expect(m2mRow.textContent).toContain('M2M')
    expect(m2mRow.textContent).toContain('Reconnect')

    // Ensure no nested <button> inside <button>
    expect(container!.querySelectorAll('button button').length).toBe(0)
  })

  it('filters by connector/tool search and connection status', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: makeServers() }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    // Filter by status: Needs attention
    const attentionBtn = Array.from(container!.querySelectorAll('button')).find(b => b.textContent === 'Needs attention')!
    await act(async () => {
      attentionBtn.click()
    })
    expect(container!.querySelector('[data-mcp-apps-connector-row="linear"]')).toBeNull()
    expect(container!.querySelector('[data-mcp-apps-connector-row="notion"]')).not.toBeNull()
    expect(container!.querySelector('[data-mcp-apps-connector-row="broken-m2m"]')).not.toBeNull()

    // Filter back to All, then search by tool name
    const allBtn = Array.from(container!.querySelectorAll('button')).find(b => b.textContent === 'All')!
    await act(async () => {
      allBtn.click()
    })
    const search = container!.querySelector('input[type="search"]') as HTMLInputElement
    await act(async () => {
      setInputValue(search, 'run_query')
    })
    expect(container!.querySelector('[data-mcp-apps-connector-row="local-sqlite"]')).not.toBeNull()
    expect(container!.querySelector('[data-mcp-apps-connector-row="linear"]')).toBeNull()
  })

  it('expands tool/task drawer and offers Edit/Remove only for UI-managed servers in overflow menu', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: makeServers() }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'linear',
            transport: 'streamable-http',
            url: 'https://mcp.linear.app/mcp',
            headers: {},
            secretKeys: [],
            oauth: { grantType: 'authorization_code', clientId: 'cid', hasClientSecret: true },
            allowAppToolCalls: 'deny',
            enableTasks: false,
          }],
        }
      }
      if (endpoint === 'mcp-apps/tasks/list') {
        return {
          ok: true as const,
          value: [{
            taskId: 't-1',
            serverName: 'linear',
            toolName: 'mcp__linear__search_issues',
            rawToolName: 'search_issues',
            status: 'working',
            statusMessage: 'indexing',
            createdAt: 1,
            updatedAt: 1,
            cancellable: true,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/remove') return { ok: true as const, value: { removed: true } }
      return { ok: true as const, value: null }
    })
    await renderPage(call)

    // YAML server overflow menu has View tools only (no Edit, no Remove)
    const yamlMenuBtn = container!.querySelector('[data-mcp-apps-menu-trigger="local-sqlite"]') as HTMLButtonElement
    await act(async () => {
      yamlMenuBtn.click()
    })
    const yamlMenu = container!.querySelector('[data-mcp-apps-menu="local-sqlite"]')!
    expect(yamlMenu.textContent).toContain('View tools')
    expect(yamlMenu.textContent).not.toContain('Edit')
    expect(yamlMenu.textContent).not.toContain('Remove')

    // UI server overflow menu has View tools, Edit, Disconnect, Remove
    const uiMenuBtn = container!.querySelector('[data-mcp-apps-menu-trigger="linear"]') as HTMLButtonElement
    await act(async () => {
      uiMenuBtn.click()
    })
    const uiMenu = container!.querySelector('[data-mcp-apps-menu="linear"]')!
    expect(uiMenu.textContent).toContain('View tools')
    expect(uiMenu.textContent).toContain('Edit')
    expect(uiMenu.textContent).toContain('Disconnect')
    expect(uiMenu.textContent).toContain('Remove')

    // Click View tools -> drawer opens with tasks & grouped tools
    const viewToolsItem = Array.from(uiMenu.querySelectorAll('button')).find(b => b.textContent === 'View tools')!
    await act(async () => {
      viewToolsItem.click()
    })
    const detail = container!.querySelector('[data-mcp-apps-connector-detail="linear"]')!
    expect(detail.textContent).toContain('Active tasks (1)')
    expect(detail.textContent).toContain('search_issues')
    expect(detail.textContent).toContain('update_issue')

    // Click Remove -> Delete confirmation modal -> Confirm
    await act(async () => {
      uiMenuBtn.click()
    })
    const removeItem = Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="linear"] button')).find(b => b.textContent === 'Remove')!
    await act(async () => {
      removeItem.click()
    })
    const deleteModal = container!.querySelector('[data-mcp-apps-delete-modal]')!
    expect(deleteModal.textContent).toContain('Remove connector “linear”?')
    const confirmBtn = Array.from(deleteModal.querySelectorAll('button')).find(b => b.textContent === 'Remove')!
    await act(async () => {
      confirmBtn.click()
      await Promise.resolve()
    })
    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/remove', { server: 'linear' })
  })

  it('blocks Remove for an imported connector whose YAML entry still exists', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        return {
          ok: true as const,
          value: [{
            name: 'imported',
            transport: 'streamable-http',
            connected: true,
            toolCount: 1,
            uiToolCount: 0,
            source: 'ui',
            authKind: 'none',
            yamlDefined: true,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/config') return { ok: true as const, value: [] }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="imported"]') as HTMLButtonElement).click()
    })

    const blocked = container!.querySelector('[data-mcp-apps-remove-blocked="imported"]') as HTMLButtonElement
    // Focusable menuitem (keeps the roving Arrow/Home/End model) that is marked
    // non-actionable and names the reason.
    expect(blocked.tagName).toBe('BUTTON')
    expect(blocked.getAttribute('aria-disabled')).toBe('true')
    expect(blocked.getAttribute('title')).toContain('cordis.patch.yml')

    // Roving keyboard order still reaches it and wraps past it.
    const menuEl = container!.querySelector('[data-mcp-apps-menu="imported"]') as HTMLDivElement
    const menuItems = Array.from(menuEl.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    const editItem = menuItems.find(el => el.textContent === 'Edit')!
    await act(async () => {
      editItem.focus()
      menuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(blocked)
    await act(async () => {
      menuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(blocked)

    await act(async () => {
      blocked.click()
      await Promise.resolve()
    })

    // Clicking explains the blocker instead of removing anything.
    const dialog = container!.querySelector('[data-mcp-apps-delete-modal]')!
    expect(dialog.textContent).toContain('cannot be removed here')
    expect(dialog.textContent).toContain('Delete its cordis.patch.yml entry')
    const confirm = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Remove') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(call).not.toHaveBeenCalledWith('/api', 'mcp-apps/servers/remove', expect.anything())
  })

  it('drops a header deleted in header mode when switching to an OAuth mode', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            connected: false,
            toolCount: 0,
            uiToolCount: 0,
            source: 'ui',
            authKind: 'header',
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            url: 'https://mcp.example.com/mcp',
            headers: { Authorization: '', 'X-Api-Key': '' },
            secretKeys: ['Authorization', 'X-Api-Key'],
            allowAppToolCalls: 'deny',
            enableTasks: false,
            hasExternalUrl: true,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: {} } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="mixed"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="mixed"] button'))
        .find(b => b.textContent === 'Edit')!
        .click()
    })

    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    // Delete the X-Api-Key row in header mode...
    await act(async () => {
      ;(modal.querySelector('[aria-label="Remove header X-Api-Key"]') as HTMLButtonElement).click()
    })
    // ...then switch to an OAuth mode: the deleted headermust not come back.
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-auth') as HTMLSelectElement, 'oauth-dcr')
    })
    expect(modal.querySelector('[data-mcp-apps-stored-headers]')?.textContent).toContain('will be removed')

    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Save')!.click()
      await Promise.resolve()
    })

    const upsertCall = call.mock.calls.find(c => c[1] === 'mcp-apps/servers/upsert') as unknown as [string, string, any] | undefined
    const payload = upsertCall![2]
    expect(payload.headers).toEqual({ Authorization: '' })
    expect(payload.preserveHeaderKeys).toEqual(['Authorization'])
    expect(JSON.stringify(payload)).not.toContain('X-Api-Key')
  })

  it('saves a dynamic-registration connector directly when the host has externalUrl', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: [] }
      if (endpoint === 'mcp-apps/servers/probe') {
        return { ok: true as const, value: { ok: true, transport: 'streamable-http', auth: 'oauth-dcr', hasExternalUrl: true } }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: { name: 'my-oauth' } } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-add-connector]') as HTMLButtonElement).click()
    })
    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-name') as HTMLInputElement, 'my-oauth')
      setInputValue(modal.querySelector('#dsh-mcp-connector-url') as HTMLInputElement, 'https://mcp.example.com/mcp')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Continue')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      name: 'my-oauth',
      oauth: true,
    }))
    expect(container!.querySelector('[data-mcp-apps-connector-modal]')).toBeNull()
  })

  it('auto-slugifies Name, probes on Continue, and saves directly when auth is none', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: [] }
      if (endpoint === 'mcp-apps/servers/probe') {
        return { ok: true as const, value: { ok: true, transport: 'streamable-http', auth: 'none', hasExternalUrl: true } }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: { name: 'my-linear' } } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    const addBtn = container!.querySelector('[data-mcp-apps-add-connector]') as HTMLButtonElement
    await act(async () => {
      addBtn.click()
    })

    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    expect(modal.textContent).toContain('Only connect to MCP servers you trust')

    const continueBtn = Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Continue')!
    expect(continueBtn.disabled).toBe(true)

    const nameInput = modal.querySelector('#dsh-mcp-connector-name') as HTMLInputElement
    const urlInput = modal.querySelector('#dsh-mcp-connector-url') as HTMLInputElement
    await act(async () => {
      setInputValue(nameInput, 'My Linear!')
    })
    expect(continueBtn.disabled).toBe(true)

    await act(async () => {
      setInputValue(urlInput, 'https://mcp.linear.app/mcp')
    })
    expect(continueBtn.disabled).toBe(false)

    expect(modal.querySelector('[data-mcp-apps-slug-preview]')?.textContent).toContain('my-linear')

    await act(async () => {
      continueBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/probe', { url: 'https://mcp.linear.app/mcp' })
    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      name: 'my-linear',
      transport: 'streamable-http',
      url: 'https://mcp.linear.app/mcp',
      headers: {},
      oauth: false,
      allowAppToolCalls: 'deny',
    }))
    // Modal closed automatically after save
    expect(container!.querySelector('[data-mcp-apps-connector-modal]')).toBeNull()
  })

  it('reveals Step 2 when auth is oauth-dcr without externalUrl and allows editing with masked secrets and Advanced options', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: makeServers() }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'linear',
            transport: 'streamable-http',
            url: 'https://mcp.linear.app/v1/mcp',
            headers: { Authorization: '' },
            secretKeys: ['Authorization'],
            allowAppToolCalls: 'deny',
            enableTasks: false,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/probe') {
        return { ok: true as const, value: { ok: true, transport: 'streamable-http', auth: 'oauth-dcr', hasExternalUrl: false } }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: {} } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    // 1. Add flow revealing Step 2 externalUrl YAML instruction
    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-add-connector]') as HTMLButtonElement).click()
    })
    let modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-name') as HTMLInputElement, 'figma')
      setInputValue(modal.querySelector('#dsh-mcp-connector-url') as HTMLInputElement, 'https://mcp.figma.com/mcp')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Continue')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(modal.querySelector('[data-mcp-apps-external-url-hint]')?.textContent).toContain('cordis.patch.yml')
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Cancel')!.click()
    })

    // 2. Edit existing server: shows masked header, origin-change warning, and Advanced section
    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="linear"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="linear"] button')).find(b => b.textContent === 'Edit')!.click()
    })
    modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    const valueInput = modal.querySelector('input[aria-label="Header value"]') as HTMLInputElement
    expect(valueInput.placeholder).toContain('unchanged')

    // Expand Advanced
    const advBtn = Array.from(modal.querySelectorAll('button')).find(b => b.textContent?.includes('Advanced'))!
    await act(async () => {
      advBtn.click()
    })
    expect(modal.querySelector('[data-mcp-apps-advanced-panel]')).not.toBeNull()

    // Change origin triggers warning
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-url-edit') as HTMLInputElement, 'https://other.example.com/mcp')
    })
    expect(modal.querySelector('[data-mcp-apps-origin-warning]')).not.toBeNull()
  })

  it('renders 3 skeleton rows on initial load, omits redundant heading, sends headers:{} on auth switch, and honors hasExternalUrl in Edit mode', async () => {
    let resolveInitialStatus!: (v: any) => void
    const pendingInitialStatus = new Promise(resolve => { resolveInitialStatus = resolve })
    let statusCalls = 0
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        statusCalls++
        if (statusCalls === 1) return pendingInitialStatus
        return { ok: true as const, value: makeServers() }
      }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'linear',
            transport: 'streamable-http',
            url: 'https://mcp.linear.app/v1/mcp',
            headers: { Authorization: '' },
            secretKeys: ['Authorization'],
            allowAppToolCalls: 'deny',
            enableTasks: false,
            hasExternalUrl: false,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: {} } }
      return { ok: true as const, value: [] }
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(React.createElement(ConnectorsPage, { connection: { rpc: { call } } as any }))
      await Promise.resolve()
    })

    // Skeleton rows while loading, root aria-label="MCP Servers", no <h2>
    expect(container.querySelector('[data-mcp-apps-connectors]')?.getAttribute('aria-label')).toBe('MCP Servers')
    expect(container.querySelector('h2')).toBeNull()
    expect(container.querySelector('[data-mcp-apps-attribution]')).toBeNull()
    expect((container.querySelector('input[type="search"]') as HTMLInputElement).placeholder).toBe('Search MCP servers…')
    expect(container.querySelector('[data-mcp-apps-skeleton-table]')).not.toBeNull()
    expect(container.querySelectorAll('[data-mcp-apps-skeleton-row]')).toHaveLength(3)

    await act(async () => {
      resolveInitialStatus({ ok: true as const, value: makeServers() })
      await Promise.resolve()
      await Promise.resolve()
    })

    // Edit server with hasExternalUrl: false and headers -> switch to oauth-dcr shows externalUrl notice -> switch to none sends headers: {}
    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="linear"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="linear"] button')).find(b => b.textContent === 'Edit')!.click()
    })

    const modal = container.querySelector('[data-mcp-apps-connector-modal]')!
    const authSelect = modal.querySelector('#dsh-mcp-connector-auth') as HTMLSelectElement
    await act(async () => {
      setInputValue(authSelect, 'oauth-dcr')
    })
    expect(modal.querySelector('[data-mcp-apps-external-url-hint]')).not.toBeNull()

    await act(async () => {
      setInputValue(authSelect, 'none')
    })
    const saveBtn = Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Save')!
    await act(async () => {
      saveBtn.click()
      await Promise.resolve()
    })

    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      name: 'linear',
      headers: {},
      oauth: false,
    }))
  })

  it('preserves stored headers when an OAuth connector is saved without touching its auth mode', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            connected: false,
            toolCount: 0,
            uiToolCount: 0,
            source: 'ui',
            authKind: 'oauth',
            oauth: { state: 'unauthenticated', grantType: 'authorization_code' },
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            url: 'https://mcp.example.com/mcp',
            headers: { 'X-Api-Key': '', Authorization: '' },
            secretKeys: ['X-Api-Key', 'Authorization'],
            oauth: { grantType: 'authorization_code', clientId: 'cid-1', hasClientSecret: true },
            allowAppToolCalls: 'deny',
            enableTasks: false,
            hasExternalUrl: true,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: {} } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="mixed"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="mixed"] button'))
        .find(b => b.textContent === 'Edit')!
        .click()
    })

    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!

    // Stored headers are listed with an explicit escape hatch in OAuth modes.
    expect(modal.querySelector('[data-mcp-apps-stored-headers]')).not.toBeNull()

    // Switching to dynamic registration must still preserve them.
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-auth') as HTMLSelectElement, 'oauth-dcr')
    })
    const saveBtn = () => Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Save')!

    await act(async () => {
      saveBtn().click()
      await Promise.resolve()
    })

    // A connector carrying both headers and OAuth must not lose its headers just
    // because the dialog re-opened in an OAuth mode and the auth mode changed.
    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      name: 'mixed',
      headers: { 'X-Api-Key': '', Authorization: '' },
      preserveHeaderKeys: ['X-Api-Key', 'Authorization'],
      oauth: true,
    }))
  })

  it('keeps a header value typed in header mode when saving in an OAuth mode', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            connected: false,
            toolCount: 0,
            uiToolCount: 0,
            source: 'ui',
            authKind: 'none',
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            url: 'https://mcp.example.com/mcp',
            headers: {},
            secretKeys: [],
            allowAppToolCalls: 'deny',
            enableTasks: false,
            hasExternalUrl: true,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: {} } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="mixed"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="mixed"] button'))
        .find(b => b.textContent === 'Edit')!
        .click()
    })

    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-auth') as HTMLSelectElement, 'header')
    })
    // Type a value in header mode...
    await act(async () => {
      setInputValue(modal.querySelector('[aria-label="Header name"]') as HTMLInputElement, 'X-Trace')
      setInputValue(modal.querySelector('[aria-label="Header value"]') as HTMLInputElement, 'abc123')
    })
    // ...then switch to dynamic registration and save.
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-auth') as HTMLSelectElement, 'oauth-dcr')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Save')!.click()
      await Promise.resolve()
    })

    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      name: 'mixed',
      headers: { 'X-Trace': 'abc123' },
      oauth: true,
    }))
  })

  it('sends an explicit null when the reconnect field is cleared', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        return {
          ok: true as const,
          value: [{ name: 'retry', transport: 'streamable-http', connected: true, toolCount: 0, uiToolCount: 0, source: 'ui', authKind: 'none' }],
        }
      }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'retry',
            transport: 'streamable-http',
            url: 'https://mcp.example.com/mcp',
            headers: {},
            secretKeys: [],
            allowAppToolCalls: 'deny',
            enableTasks: false,
            hasExternalUrl: true,
            reconnectOptions: { maxRetries: 7 },
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: {} } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="retry"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="retry"] button'))
        .find(b => b.textContent === 'Edit')!
        .click()
    })

    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    await act(async () => {
      ;(Array.from(modal.querySelectorAll('button')).find(b => b.textContent?.includes('Advanced')) as HTMLButtonElement).click()
    })
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-max-retries') as HTMLInputElement, '')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Save')!.click()
      await Promise.resolve()
    })

    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      reconnectOptions: { maxRetries: null },
    }))
  })

  it('drops only the stored header the user removes in an OAuth mode', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            connected: false,
            toolCount: 0,
            uiToolCount: 0,
            source: 'ui',
            authKind: 'oauth',
            oauth: { state: 'unauthenticated', grantType: 'authorization_code' },
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/config') {
        return {
          ok: true as const,
          value: [{
            name: 'mixed',
            transport: 'streamable-http',
            url: 'https://mcp.example.com/mcp',
            headers: { 'X-Api-Key': '', Authorization: '' },
            secretKeys: ['X-Api-Key', 'Authorization'],
            oauth: { grantType: 'authorization_code', clientId: 'cid-1', hasClientSecret: true },
            allowAppToolCalls: 'deny',
            enableTasks: false,
            hasExternalUrl: true,
          }],
        }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: {} } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="mixed"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="mixed"] button'))
        .find(b => b.textContent === 'Edit')!
        .click()
    })

    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    const toggle = modal.querySelector('[data-mcp-apps-toggle-header="X-Api-Key"]') as HTMLButtonElement
    expect(toggle.getAttribute('aria-label')).toBe('Remove stored header X-Api-Key')
    await act(async () => {
      toggle.click()
    })
    expect((modal.querySelector('[data-mcp-apps-toggle-header="X-Api-Key"]') as HTMLButtonElement).getAttribute('aria-label'))
      .toBe('Keep stored header X-Api-Key')
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Save')!.click()
      await Promise.resolve()
    })

    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      name: 'mixed',
      headers: { Authorization: '' },
      preserveHeaderKeys: ['Authorization'],
    }))
  })

  it('ignores stale out-of-order refresh responses', async () => {
    let resolveSlow!: (v: any) => void
    const slow = new Promise(resolve => { resolveSlow = resolve })
    let statusCall = 0
    const listeners = new Map<string, () => void>()

    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') {
        statusCall++
        if (statusCall === 1) return slow
        return {
          ok: true as const,
          value: [{
            name: 'fresh-srv',
            transport: 'streamable-http',
            connected: true,
            toolCount: 1,
            uiToolCount: 0,
            source: 'ui',
            authKind: 'none',
          }],
        }
      }
      return { ok: true as const, value: [] }
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(React.createElement(ConnectorsPage, {
        connection: { rpc: { call } } as any,
        on: (event, cb) => {
          listeners.set(event, cb as () => void)
          return () => listeners.delete(event)
        },
      }))
      await Promise.resolve()
    })

    // Trigger a newer refresh before the initial slow refresh settles
    await act(async () => {
      listeners.get('ui-tools/changed')?.()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-mcp-apps-connector-row="fresh-srv"]')).not.toBeNull()

    // Resolving the stale 1st call must NOT overwrite fresh-srv
    await act(async () => {
      resolveSlow({
        ok: true as const,
        value: [{
          name: 'stale-srv',
          transport: 'streamable-http',
          connected: false,
          toolCount: 0,
          uiToolCount: 0,
          source: 'ui',
          authKind: 'none',
        }],
      })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(container.querySelector('[data-mcp-apps-connector-row="fresh-srv"]')).not.toBeNull()
    expect(container.querySelector('[data-mcp-apps-connector-row="stale-srv"]')).toBeNull()
  })

  it('completes Step 2 header auth submission when probe returns header', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: [] }
      if (endpoint === 'mcp-apps/servers/probe') {
        return { ok: true as const, value: { ok: true, transport: 'streamable-http', auth: 'header', hasExternalUrl: true } }
      }
      if (endpoint === 'mcp-apps/servers/upsert') return { ok: true as const, value: { server: { name: 'priv-api' } } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-add-connector]') as HTMLButtonElement).click()
    })
    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-name') as HTMLInputElement, 'priv-api')
      setInputValue(modal.querySelector('#dsh-mcp-connector-url') as HTMLInputElement, 'https://api.example.com/mcp')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Continue')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // Step 2 rendered for header auth
    const valueInput = modal.querySelector('input[aria-label="Header value"]') as HTMLInputElement
    expect(valueInput).not.toBeNull()
    await act(async () => {
      setInputValue(valueInput, 'Bearer tok-xyz')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Add')!.click()
      await Promise.resolve()
    })

    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/upsert', expect.objectContaining({
      name: 'priv-api',
      transport: 'streamable-http',
      url: 'https://api.example.com/mcp',
      headers: { Authorization: 'Bearer tok-xyz' },
      oauth: false,
    }))
    expect(container!.querySelector('[data-mcp-apps-connector-modal]')).toBeNull()
  })

  it('dispatches Connect, Reconnect, and Disconnect row actions', async () => {
    const openSpy = vi.fn()
    vi.stubGlobal('open', openSpy)
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: makeServers() }
      if (endpoint === 'mcp-apps/oauth/authorize') return { ok: true as const, value: { authorizeUrl: 'https://auth.example.com/login' } }
      if (endpoint === 'mcp-apps/servers/retry') return { ok: true as const, value: { retried: true } }
      if (endpoint === 'mcp-apps/oauth/disconnect') return { ok: true as const, value: { disconnected: true } }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    // Connect on unauthenticated OAuth server ('notion')
    const notionRow = container!.querySelector('[data-mcp-apps-connector-row="notion"]')!
    const connectBtn = Array.from(notionRow.querySelectorAll('button')).find(b => b.textContent === 'Connect')!
    await act(async () => {
      connectBtn.click()
      await Promise.resolve()
    })
    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/oauth/authorize', { server: 'notion' })
    expect(openSpy).toHaveBeenCalledWith('https://auth.example.com/login', '_blank', 'popup,noopener,noreferrer')

    // Reconnect on disconnected M2M server ('broken-m2m')
    const m2mRow = container!.querySelector('[data-mcp-apps-connector-row="broken-m2m"]')!
    const reconnectBtn = Array.from(m2mRow.querySelectorAll('button')).find(b => b.textContent === 'Reconnect')!
    await act(async () => {
      reconnectBtn.click()
      await Promise.resolve()
    })
    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/servers/retry', { server: 'broken-m2m' })

    // Disconnect on authenticated OAuth server ('linear') via overflow menu
    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-menu-trigger="linear"]') as HTMLButtonElement).click()
    })
    const disconnectItem = Array.from(container!.querySelectorAll<HTMLButtonElement>('[data-mcp-apps-menu="linear"] button'))
      .find(b => b.textContent === 'Disconnect')!
    await act(async () => {
      disconnectItem.click()
      await Promise.resolve()
    })
    expect(call).toHaveBeenCalledWith('/api', 'mcp-apps/oauth/disconnect', { server: 'linear' })
  })

  it('closes AddConnectorModal via Esc and backdrop click, traps Tab focus, and restores focus to + Add', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: [] }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    const addBtn = container!.querySelector('[data-mcp-apps-add-connector]') as HTMLButtonElement
    addBtn.focus()
    expect(document.activeElement).toBe(addBtn)

    // Open modal -> Esc closes & restores focus to + Add
    await act(async () => {
      addBtn.click()
    })
    let modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    expect(modal).not.toBeNull()

    // Focus trap cycles from last button back to first button/input
    const cancelBtn = Array.from(modal.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Cancel')!
    cancelBtn.focus()
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    const closeBtn = modal.querySelector('button[aria-label="Close modal"]')!
    expect(document.activeElement).toBe(closeBtn)

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(container!.querySelector('[data-mcp-apps-connector-modal]')).toBeNull()
    expect(document.activeElement).toBe(addBtn)

    // Re-open -> backdrop click closes & restores focus
    await act(async () => {
      addBtn.click()
    })
    modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    await act(async () => {
      modal.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(container!.querySelector('[data-mcp-apps-connector-modal]')).toBeNull()
    expect(document.activeElement).toBe(addBtn)
  })

  it('displays probe error state and servers/upsert error state in AddConnectorModal', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: [] }
      if (endpoint === 'mcp-apps/servers/probe') {
        return { ok: false as const, error: { code: 'bad-request', message: 'SSRF blocked IP', details: {} } }
      }
      if (endpoint === 'mcp-apps/servers/upsert') {
        return { ok: false as const, error: { code: 'bad-request', message: 'Maximum servers reached', details: {} } }
      }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    await act(async () => {
      ;(container!.querySelector('[data-mcp-apps-add-connector]') as HTMLButtonElement).click()
    })
    const modal = container!.querySelector('[data-mcp-apps-connector-modal]')!
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-name') as HTMLInputElement, 'srv1')
      setInputValue(modal.querySelector('#dsh-mcp-connector-url') as HTMLInputElement, 'http://169.254.169.254/mcp')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Continue')!.click()
      await Promise.resolve()
    })
    expect(modal.querySelector('[role="alert"]')?.textContent).toContain('SSRF blocked IP')

    // Probe succeeds -> upsert fails -> surfaces upsert error
    call.mockImplementation(async (_: string, endpoint: string) => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: [] }
      if (endpoint === 'mcp-apps/servers/probe') {
        return { ok: true as const, value: { ok: true, transport: 'streamable-http', auth: 'none', hasExternalUrl: true } }
      }
      if (endpoint === 'mcp-apps/servers/upsert') {
        return { ok: false as const, error: { code: 'bad-request', message: 'Maximum servers reached', details: {} } }
      }
      return { ok: true as const, value: [] }
    })
    await act(async () => {
      setInputValue(modal.querySelector('#dsh-mcp-connector-url') as HTMLInputElement, 'https://mcp.example.com/mcp')
    })
    await act(async () => {
      Array.from(modal.querySelectorAll('button')).find(b => b.textContent === 'Continue')!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(modal.querySelector('[role="alert"]')?.textContent).toContain('Maximum servers reached')
  })

  it('supports ArrowDown/ArrowUp/Home/End/Escape keyboard navigation and upward flip in overflow menu', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: makeServers() }
      return { ok: true as const, value: [] }
    })
    await renderPage(call)

    const trigger = container!.querySelector('[data-mcp-apps-menu-trigger="linear"]') as HTMLButtonElement
    // Simulate trigger near bottom of viewport so menu flips upward
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 700,
      bottom: 730,
      left: 0,
      right: 30,
      width: 30,
      height: 30,
      x: 0,
      y: 700,
      toJSON: () => ({}),
    })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })

    await act(async () => {
      trigger.click()
    })

    const menu = container!.querySelector('[data-mcp-apps-menu="linear"]') as HTMLDivElement
    expect(menu.getAttribute('data-flip-up')).toBe('true')
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    expect(items.length).toBe(4) // View tools, Edit, Disconnect, Remove
    expect(document.activeElement).toBe(items[0])

    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(items[1])

    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(items[3])

    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(items[2])

    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(items[0])

    await act(async () => {
      menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(container!.querySelector('[data-mcp-apps-menu="linear"]')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('renders Provided by dsh-mcp-apps attribution when showPluginAttribution is true and shows empty state CTA', async () => {
    const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
      if (endpoint === 'mcp-apps/servers/status') return { ok: true as const, value: [] }
      return { ok: true as const, value: [] }
    })

    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root!.render(React.createElement(ConnectorsPage, {
        connection: { rpc: { call } } as any,
        showPluginAttribution: true,
      }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.querySelector('[data-mcp-apps-attribution]')?.textContent).toBe('Provided by dsh-mcp-apps')
    const search = container.querySelector('input[type="search"]') as HTMLInputElement
    expect(search.placeholder).toBe('Search MCP servers…')
    expect(search.parentElement?.querySelector('svg')).not.toBeNull()
    expect(container.textContent).toContain('No MCP servers configured yet.')

    // Empty state + Add CTA opens modal
    const emptyAddBtn = Array.from(container.querySelectorAll('button'))
      .filter(b => b.textContent === '+ Add')
      .at(-1)!
    await act(async () => {
      emptyAddBtn.click()
    })
    expect(container.querySelector('[data-mcp-apps-connector-modal]')).not.toBeNull()
  })

  describe('ToolsDrawer & groupToolsByNamespace', () => {
    it('groups dotted prefixes, >=2 underscore prefixes, and singletons under General sorted alphabetically with General last', () => {
      const grouped = groupToolsByNamespace([
        { rawName: 'whoami', publicName: 'p1', visibility: 'model', hasUi: false },
        { rawName: 'spark.get_kpis', publicName: 'p2', visibility: 'both', hasUi: true },
        { rawName: 'powerhive_map', publicName: 'p3', visibility: 'both', hasUi: true },
        { rawName: 'server_time', publicName: 'p4', visibility: 'model', hasUi: false },
        { rawName: 'db.query', publicName: 'p5', visibility: 'model', hasUi: false },
        { rawName: 'powerhive_dashboard', publicName: 'p6', visibility: 'app', hasUi: true },
        { rawName: 'db.execute', publicName: 'p7', visibility: 'model', hasUi: false },
        { rawName: 'echo', publicName: 'p8', visibility: 'model', hasUi: false },
      ])

      expect(grouped.map(g => g.namespace)).toEqual(['db', 'powerhive', 'spark', 'General'])
      expect(grouped[0]).toEqual({
        namespace: 'db',
        uiCount: 0,
        items: [
          { tool: expect.objectContaining({ rawName: 'db.execute' }), displayName: 'execute' },
          { tool: expect.objectContaining({ rawName: 'db.query' }), displayName: 'query' },
        ],
      })
      expect(grouped[1]).toEqual({
        namespace: 'powerhive',
        uiCount: 2,
        items: [
          { tool: expect.objectContaining({ rawName: 'powerhive_dashboard' }), displayName: 'dashboard' },
          { tool: expect.objectContaining({ rawName: 'powerhive_map' }), displayName: 'map' },
        ],
      })
      expect(grouped[2]!.items.map(i => i.displayName)).toEqual(['get_kpis'])
      // server_time is a singleton underscore prefix so it goes into General with full rawName
      expect(grouped[3]).toEqual({
        namespace: 'General',
        uiCount: 0,
        isGeneral: true,
        items: [
          { tool: expect.objectContaining({ rawName: 'echo' }), displayName: 'echo' },
          { tool: expect.objectContaining({ rawName: 'server_time' }), displayName: 'server_time' },
          { tool: expect.objectContaining({ rawName: 'whoami' }), displayName: 'whoami' },
        ],
      })
    })

    it('keeps dotted General.foo distinct from standalone General bucket (isGeneral: true last)', () => {
      const grouped = groupToolsByNamespace([
        { rawName: 'whoami', publicName: 'p1', visibility: 'model', hasUi: false },
        { rawName: 'General.foo', publicName: 'p2', visibility: 'model', hasUi: false },
      ])

      expect(grouped).toEqual([
        {
          namespace: 'General',
          uiCount: 0,
          items: [{ tool: expect.objectContaining({ rawName: 'General.foo' }), displayName: 'foo' }],
        },
        {
          namespace: 'General',
          uiCount: 0,
          isGeneral: true,
          items: [{ tool: expect.objectContaining({ rawName: 'whoami' }), displayName: 'whoami' }],
        },
      ])
    })

    it('supports namespace grouping, UI Apps / App-only filter pills, search + clear, collapse/expand, and click-to-copy feedback', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText },
      })

      const powTools = [
        { rawName: 'spark.get_kpis', publicName: 'p1', visibility: 'both', hasUi: true },
        { rawName: 'spark.summary', publicName: 'p2', visibility: 'model', hasUi: false },
        { rawName: 'powerhive_dashboard', publicName: 'p3', visibility: 'both', hasUi: true },
        { rawName: 'powerhive_secret', publicName: 'p4', visibility: 'app', hasUi: false },
        { rawName: 'echo', publicName: 'p5', visibility: 'model', hasUi: false },
      ]

      const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
        if (endpoint === 'mcp-apps/servers/status') {
          return {
            ok: true as const,
            value: [{
              name: 'pow',
              transport: 'streamable-http',
              connected: true,
              toolCount: powTools.length,
              uiToolCount: 2,
              source: 'ui',
              authKind: 'none',
              tools: powTools,
            }],
          }
        }
        return { ok: true as const, value: [] }
      })

      await renderPage(call)

      // Expand 'pow' drawer
      const toggleRowBtn = container!.querySelector('[data-mcp-apps-connector-row="pow"] button') as HTMLButtonElement
      await act(async () => {
        toggleRowBtn.click()
      })

      const drawer = container!.querySelector('[data-mcp-apps-tools-drawer="pow"]')!
      expect(drawer).not.toBeNull()

      // Bounded scroll container (maxHeight: 380px)
      const scrollBox = drawer.querySelector('[data-mcp-apps-tools-scroll]') as HTMLDivElement
      expect(scrollBox.style.maxHeight).toBe('380px')
      expect(scrollBox.style.overflowY).toBe('auto')

      // Namespace groups rendered (powerhive, spark, General)
      expect(Array.from(drawer.querySelectorAll('[data-mcp-apps-tool-group]')).map(el => el.getAttribute('data-mcp-apps-tool-group')))
        .toEqual(['powerhive', 'spark', 'General'])

      // Filter pills with live counts
      const filterGroup = drawer.querySelector('[role="group"][aria-label="Filter tools by type"]')!
      expect(filterGroup.textContent).toContain('All (5)')
      expect(filterGroup.textContent).toContain('UI Apps (2)')
      expect(filterGroup.textContent).toContain('App-only (1)')

      // Click UI Apps pill
      const uiPill = Array.from(filterGroup.querySelectorAll('button')).find(b => b.textContent?.startsWith('UI Apps'))!
      await act(async () => {
        uiPill.click()
      })
      expect(drawer.querySelector('[data-mcp-apps-tools-counter]')?.textContent).toBe('Showing 2 of 5')
      expect(drawer.querySelector('[data-mcp-apps-tool-card="spark.get_kpis"]')).not.toBeNull()
      expect(drawer.querySelector('[data-mcp-apps-tool-card="spark.summary"]')).toBeNull()
      expect(drawer.querySelector('[data-mcp-apps-tool-group="General"]')).toBeNull()

      // Click App-only pill
      const appPill = Array.from(filterGroup.querySelectorAll('button')).find(b => b.textContent?.startsWith('App-only'))!
      await act(async () => {
        appPill.click()
      })
      expect(drawer.querySelector('[data-mcp-apps-tools-counter]')?.textContent).toBe('Showing 1 of 5')
      expect(drawer.querySelector('[data-mcp-apps-tool-card="powerhive_secret"]')).not.toBeNull()

      // Back to All
      const allPill = Array.from(filterGroup.querySelectorAll('button')).find(b => b.textContent?.startsWith('All'))!
      await act(async () => {
        allPill.click()
      })

      // Collapse individual namespace & Collapse all / Expand all
      const sparkHeader = drawer.querySelector('[data-mcp-apps-tool-group="spark"] button[aria-expanded]') as HTMLButtonElement
      expect(sparkHeader.getAttribute('aria-expanded')).toBe('true')
      await act(async () => {
        sparkHeader.click()
      })
      expect(sparkHeader.getAttribute('aria-expanded')).toBe('false')
      expect(drawer.querySelector('[data-mcp-apps-tool-card="spark.get_kpis"]')).toBeNull()

      const collapseAllBtn = Array.from(drawer.querySelectorAll('button')).find(b => b.textContent === 'Collapse all')!
      await act(async () => {
        collapseAllBtn.click()
      })
      expect(drawer.querySelectorAll('[data-mcp-apps-tool-card]').length).toBe(0)
      const expandAllBtn = Array.from(drawer.querySelectorAll('button')).find(b => b.textContent === 'Expand all')!
      await act(async () => {
        expandAllBtn.click()
      })
      expect(drawer.querySelectorAll('[data-mcp-apps-tool-card]').length).toBe(5)

      // Search matching hidden namespace prefix ('spark') auto-expands, disables collapse header, & shows full rawName with highlight
      const filterInput = drawer.querySelector('input[aria-label="Filter tools for pow"]') as HTMLInputElement
      await act(async () => {
        setInputValue(filterInput, 'spark')
      })
      expect(drawer.querySelector('[data-mcp-apps-tools-counter]')?.textContent).toBe('Showing 2 of 5')
      const liveRegion = drawer.querySelector('[role="status"][aria-live="polite"]')!
      expect(liveRegion.textContent).toBe('Showing 2 of 5 tools')

      const sparkHeaderDuringSearch = drawer.querySelector('[data-mcp-apps-tool-group="spark"] button[aria-expanded]') as HTMLButtonElement
      expect(sparkHeaderDuringSearch.disabled).toBe(true)
      await act(async () => {
        sparkHeaderDuringSearch.click()
      })
      expect(sparkHeaderDuringSearch.getAttribute('aria-expanded')).toBe('true')

      const sparkCard = drawer.querySelector('[data-mcp-apps-tool-card="spark.get_kpis"]')!
      expect(sparkCard.textContent).toContain('spark.get_kpis')
      expect(sparkCard.querySelector('mark')?.textContent).toBe('spark')

      // Empty match state
      await act(async () => {
        setInputValue(filterInput, 'zzz_no_such_tool')
      })
      expect(drawer.textContent).toContain('No matching tools.')

      // Clear (×) button resets search, restores focus to filter input, and spark stays expanded
      const clearBtn = drawer.querySelector('button[aria-label="Clear tool filter"]') as HTMLButtonElement
      expect(clearBtn).not.toBeNull()
      await act(async () => {
        clearBtn.click()
      })
      expect(filterInput.value).toBe('')
      expect(document.activeElement).toBe(filterInput)
      expect((drawer.querySelector('[data-mcp-apps-tool-group="spark"] button[aria-expanded]') as HTMLButtonElement).getAttribute('aria-expanded')).toBe('true')
      expect(drawer.querySelectorAll('[data-mcp-apps-tool-card]').length).toBe(5)

      // Click-to-copy shows Copied feedback, updates live region, and clears after 1.5s
      vi.useFakeTimers()
      const card = drawer.querySelector('[data-mcp-apps-tool-card="spark.get_kpis"]') as HTMLButtonElement
      await act(async () => {
        card.click()
        await Promise.resolve()
      })
      expect(writeText).toHaveBeenCalledWith('spark.get_kpis')
      expect(card.querySelector('[data-mcp-apps-copied]')?.textContent).toBe('Copied')
      expect(liveRegion.textContent).toBe('spark.get_kpis copied to clipboard')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600)
      })
      expect(card.querySelector('[data-mcp-apps-copied]')).toBeNull()
    })

    it('hides Copied feedback when clipboard is missing or rejects', async () => {
      // Case 1: clipboard unavailable
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      })

      const tools = [{ rawName: 'echo', publicName: 'p1', visibility: 'model', hasUi: false }]
      const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
        if (endpoint === 'mcp-apps/servers/status') {
          return {
            ok: true as const,
            value: [{ name: 'srv', transport: 'streamable-http', connected: true, toolCount: 1, uiToolCount: 0, source: 'ui', authKind: 'none', tools }],
          }
        }
        return { ok: true as const, value: [] }
      })

      await renderPage(call)
      await act(async () => {
        ;(container!.querySelector('[data-mcp-apps-connector-row="srv"] button') as HTMLButtonElement).click()
      })
      const card = container!.querySelector('[data-mcp-apps-tool-card="echo"]') as HTMLButtonElement
      await act(async () => {
        card.click()
        await Promise.resolve()
      })
      expect(card.querySelector('[data-mcp-apps-copied]')).toBeNull()

      // Case 2: clipboard rejects
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
      })
      await act(async () => {
        card.click()
        await Promise.resolve()
      })
      expect(card.querySelector('[data-mcp-apps-copied]')).toBeNull()
    })

    it('renders empty tools state, hides filter pills for plain-model-only servers, and assigns unique aria-controls panel ids', async () => {
      const call = vi.fn(async (_: string, endpoint: string): Promise<any> => {
        if (endpoint === 'mcp-apps/servers/status') {
          return {
            ok: true as const,
            value: [
              {
                name: 'empty-srv',
                transport: 'streamable-http',
                connected: true,
                toolCount: 0,
                uiToolCount: 0,
                source: 'ui',
                authKind: 'none',
                tools: [],
              },
              {
                name: 'model-only-a',
                transport: 'streamable-http',
                connected: true,
                toolCount: 1,
                uiToolCount: 0,
                source: 'ui',
                authKind: 'none',
                tools: [{ rawName: 'ping', publicName: 'pa1', visibility: 'model', hasUi: false }],
              },
              {
                name: 'model-only-b',
                transport: 'streamable-http',
                connected: true,
                toolCount: 1,
                uiToolCount: 0,
                source: 'ui',
                authKind: 'none',
                tools: [{ rawName: 'pong', publicName: 'pb1', visibility: 'model', hasUi: false }],
              },
            ],
          }
        }
        return { ok: true as const, value: [] }
      })

      await renderPage(call)

      // Expand all 3 servers
      for (const name of ['empty-srv', 'model-only-a', 'model-only-b']) {
        await act(async () => {
          ;(container!.querySelector(`[data-mcp-apps-connector-row="${name}"] button`) as HTMLButtonElement).click()
        })
      }

      const emptyDrawer = container!.querySelector('[data-mcp-apps-tools-drawer="empty-srv"]')!
      expect(emptyDrawer.textContent).toBe('No tools exposed by this server.')

      const drawerA = container!.querySelector('[data-mcp-apps-tools-drawer="model-only-a"]')!
      const drawerB = container!.querySelector('[data-mcp-apps-tools-drawer="model-only-b"]')!

      // Plain model-only servers hide filter pill bar
      expect(drawerA.querySelector('[role="group"][aria-label="Filter tools by type"]')).toBeNull()
      expect(drawerB.querySelector('[role="group"][aria-label="Filter tools by type"]')).toBeNull()

      // aria-controls matches grid panel id and is distinct across two expanded servers
      const hdrA = drawerA.querySelector('button[aria-expanded]') as HTMLButtonElement
      const hdrB = drawerB.querySelector('button[aria-expanded]') as HTMLButtonElement
      const panelIdA = hdrA.getAttribute('aria-controls')!
      const panelIdB = hdrB.getAttribute('aria-controls')!
      expect(panelIdA).toBeTruthy()
      expect(panelIdB).toBeTruthy()
      expect(panelIdA).not.toBe(panelIdB)
      expect(drawerA.querySelector(`[id="${CSS.escape(panelIdA)}"]`)).not.toBeNull()
      expect(drawerB.querySelector(`[id="${CSS.escape(panelIdB)}"]`)).not.toBeNull()
    })
  })
})

import React, { useEffect, useId, useMemo, useRef, useState } from 'react'
import { highlightMatch, type ToolSummary } from './McpAppsStatusSection'

export interface ToolNamespaceItem {
  tool: ToolSummary
  displayName: string
}

export interface ToolNamespaceGroup {
  namespace: string
  items: ToolNamespaceItem[]
  uiCount: number
  isGeneral?: boolean
}

export interface ToolsDrawerProps {
  serverName: string
  tools: readonly ToolSummary[]
}

type ToolCategoryFilter = 'all' | 'ui' | 'app'

const GENERAL_NAMESPACE = 'General'
const GENERAL_KEY = '__general__'
const COPIED_FEEDBACK_MS = 1500

function groupKey(group: Pick<ToolNamespaceGroup, 'namespace' | 'isGeneral'>): string {
  return group.isGeneral ? GENERAL_KEY : `ns:${group.namespace}`
}

/**
 * Groups a server's tools into clean collapsible namespaces derived from
 * `rawName`:
 * 1. Dotted prefix (`spark.get_kpis` -> namespace `spark`, display `get_kpis`).
 * 2. Underscore prefix when >=2 non-dotted tools share the same leading token
 *    (`powerhive_dashboard`, `powerhive_map` -> namespace `powerhive`).
 * 3. Remaining standalone tools -> `General` (`isGeneral: true`, always sorted last).
 */
export function groupToolsByNamespace(tools: readonly ToolSummary[]): ToolNamespaceGroup[] {
  const underscoreCounts = new Map<string, number>()

  for (const tool of tools) {
    const dotIdx = tool.rawName.indexOf('.')
    if (dotIdx > 0 && dotIdx < tool.rawName.length - 1) continue
    const underIdx = tool.rawName.indexOf('_')
    if (underIdx > 0 && underIdx < tool.rawName.length - 1) {
      const prefix = tool.rawName.slice(0, underIdx)
      underscoreCounts.set(prefix, (underscoreCounts.get(prefix) ?? 0) + 1)
    }
  }

  const buckets = new Map<string, ToolNamespaceItem[]>()
  const generalItems: ToolNamespaceItem[] = []
  const addToBucket = (namespace: string, item: ToolNamespaceItem) => {
    const list = buckets.get(namespace)
    if (list) list.push(item)
    else buckets.set(namespace, [item])
  }

  for (const tool of tools) {
    const dotIdx = tool.rawName.indexOf('.')
    if (dotIdx > 0 && dotIdx < tool.rawName.length - 1) {
      addToBucket(tool.rawName.slice(0, dotIdx), {
        tool,
        displayName: tool.rawName.slice(dotIdx + 1),
      })
      continue
    }

    const underIdx = tool.rawName.indexOf('_')
    if (underIdx > 0 && underIdx < tool.rawName.length - 1) {
      const prefix = tool.rawName.slice(0, underIdx)
      if ((underscoreCounts.get(prefix) ?? 0) >= 2) {
        addToBucket(prefix, {
          tool,
          displayName: tool.rawName.slice(underIdx + 1),
        })
        continue
      }
    }

    generalItems.push({
      tool,
      displayName: tool.rawName,
    })
  }

  const sortItems = (items: ToolNamespaceItem[]) => {
    items.sort((a, b) =>
      a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
      || a.tool.rawName.localeCompare(b.tool.rawName)
    )
  }

  const groups: ToolNamespaceGroup[] = []
  for (const [namespace, items] of buckets.entries()) {
    sortItems(items)
    groups.push({
      namespace,
      items,
      uiCount: items.filter(i => i.tool.hasUi).length,
    })
  }

  groups.sort((a, b) => a.namespace.localeCompare(b.namespace, undefined, { sensitivity: 'base' }))

  if (generalItems.length > 0) {
    sortItems(generalItems)
    groups.push({
      namespace: GENERAL_NAMESPACE,
      items: generalItems,
      uiCount: generalItems.filter(i => i.tool.hasUi).length,
      isGeneral: true,
    })
  }

  return groups
}

export function ToolsDrawer({ serverName, tools }: ToolsDrawerProps) {
  const baseId = useId()
  const [filterText, setFilterText] = useState('')
  const [category, setCategory] = useState<ToolCategoryFilter>('all')
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set())
  const [copiedTool, setCopiedTool] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const totalCount = tools.length
  const uiCount = useMemo(() => tools.filter(t => t.hasUi).length, [tools])
  const appOnlyCount = useMemo(() => tools.filter(t => t.visibility === 'app').length, [tools])

  const effectiveCategory: ToolCategoryFilter =
    (category === 'ui' && uiCount === 0) || (category === 'app' && appOnlyCount === 0)
      ? 'all'
      : category

  const allGroups = useMemo(() => groupToolsByNamespace(tools), [tools])

  const trimmedNeedle = filterText.trim()
  const lowerNeedle = trimmedNeedle.toLowerCase()
  const isSearching = trimmedNeedle.length > 0
  const isFiltered = isSearching || effectiveCategory !== 'all'

  const visibleGroups = useMemo(() => {
    return allGroups
      .map(group => {
        const items = group.items.filter(({ tool }) => {
          if (effectiveCategory === 'ui' && !tool.hasUi) return false
          if (effectiveCategory === 'app' && tool.visibility !== 'app') return false
          if (lowerNeedle && !tool.rawName.toLowerCase().includes(lowerNeedle)) return false
          return true
        })
        return {
          namespace: group.namespace,
          items,
          uiCount: items.filter(i => i.tool.hasUi).length,
          ...(group.isGeneral ? { isGeneral: true } : {}),
        }
      })
      .filter(group => group.items.length > 0)
  }, [allGroups, effectiveCategory, lowerNeedle])

  const filteredCount = useMemo(
    () => visibleGroups.reduce((sum, g) => sum + g.items.length, 0),
    [visibleGroups]
  )

  if (totalCount === 0) {
    return (
      <div data-mcp-apps-tools-drawer={serverName}>
        <div style={EMPTY_STYLE}>No tools exposed by this server.</div>
      </div>
    )
  }

  const allVisibleCollapsed =
    visibleGroups.length > 0 && visibleGroups.every(g => collapsedGroups.has(groupKey(g)))

  const toggleGroup = (gKey: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev)
      if (next.has(gKey)) next.delete(gKey)
      else next.add(gKey)
      return next
    })
  }

  const toggleAllGroups = () => {
    if (allVisibleCollapsed) {
      setCollapsedGroups(new Set())
    } else {
      setCollapsedGroups(new Set(visibleGroups.map(groupKey)))
    }
  }

  const handleCopy = async (rawName: string) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      return
    }
    try {
      await navigator.clipboard.writeText(rawName)
    } catch {
      return
    }
    if (!mountedRef.current) return
    setCopiedTool(rawName)
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current)
    }
    copyTimerRef.current = setTimeout(() => {
      if (mountedRef.current) {
        setCopiedTool(current => (current === rawName ? null : current))
      }
      copyTimerRef.current = null
    }, COPIED_FEEDBACK_MS)
  }

  const statusAnnouncement = copiedTool
    ? `${copiedTool} copied to clipboard`
    : isFiltered
      ? `Showing ${filteredCount} of ${totalCount} tools`
      : ''

  return (
    <div data-mcp-apps-tools-drawer={serverName}>
      <style>{TOOLS_DRAWER_CSS}</style>
      <div role="status" aria-live="polite" aria-atomic="true" style={SR_ONLY_STYLE}>
        {statusAnnouncement}
      </div>
      <div style={TOOLBAR_STYLE}>
        <div style={SEARCH_WRAPPER_STYLE}>
          <svg
            aria-hidden="true"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            style={SEARCH_ICON_STYLE}
          >
            <circle cx="7" cy="7" r="4.75" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10.5 10.5L13.75 13.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <input
            ref={searchInputRef}
            type="text"
            value={filterText}
            onChange={e => setFilterText(e.target.value)}
            placeholder="Filter tools…"
            aria-label={`Filter tools for ${serverName}`}
            className="mcpToolsControl"
            style={{ ...FILTER_INPUT_STYLE, paddingRight: filterText ? 24 : 8 }}
          />
          {filterText ? (
            <button
              type="button"
              onClick={() => {
                setFilterText('')
                searchInputRef.current?.focus()
              }}
              aria-label="Clear tool filter"
              className="mcpToolsControl"
              style={CLEAR_BTN_STYLE}
            >
              ×
            </button>
          ) : null}
        </div>

        {uiCount > 0 || appOnlyCount > 0 ? (
          <div style={PILL_GROUP_STYLE} role="group" aria-label="Filter tools by type">
            <button
              type="button"
              aria-pressed={effectiveCategory === 'all'}
              onClick={() => setCategory('all')}
              className="mcpToolsControl"
              style={effectiveCategory === 'all' ? PILL_BTN_ACTIVE_STYLE : PILL_BTN_STYLE}
            >
              All ({totalCount})
            </button>
            {uiCount > 0 ? (
              <button
                type="button"
                aria-pressed={effectiveCategory === 'ui'}
                onClick={() => setCategory('ui')}
                className="mcpToolsControl"
                style={effectiveCategory === 'ui' ? PILL_BTN_ACTIVE_STYLE : PILL_BTN_STYLE}
              >
                UI Apps ({uiCount})
              </button>
            ) : null}
            {appOnlyCount > 0 ? (
              <button
                type="button"
                aria-pressed={effectiveCategory === 'app'}
                onClick={() => setCategory('app')}
                className="mcpToolsControl"
                style={effectiveCategory === 'app' ? PILL_BTN_ACTIVE_STYLE : PILL_BTN_STYLE}
              >
                App-only ({appOnlyCount})
              </button>
            ) : null}
          </div>
        ) : null}

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
          {isFiltered ? (
            <span style={COUNTER_STYLE} data-mcp-apps-tools-counter>
              Showing {filteredCount} of {totalCount}
            </span>
          ) : null}
          {visibleGroups.length > 1 && !isSearching ? (
            <button
              type="button"
              onClick={toggleAllGroups}
              className="mcpToolsControl"
              style={COLLAPSE_ALL_BTN_STYLE}
            >
              {allVisibleCollapsed ? 'Expand all' : 'Collapse all'}
            </button>
          ) : null}
        </div>
      </div>

      {visibleGroups.length === 0 ? (
        <div style={EMPTY_STYLE}>No matching tools.</div>
      ) : (
        <div style={SCROLL_CONTAINER_STYLE} data-mcp-apps-tools-scroll>
          {visibleGroups.map((group, idx) => {
            const gKey = groupKey(group)
            const panelId = `${baseId}-group-${idx}`
            const expanded = isSearching || !collapsedGroups.has(gKey)
            return (
              <div key={gKey} style={GROUP_SECTION_STYLE} data-mcp-apps-tool-group={group.namespace}>
                <button
                  type="button"
                  disabled={isSearching}
                  aria-expanded={expanded}
                  aria-controls={panelId}
                  onClick={() => { if (!isSearching) toggleGroup(gKey) }}
                  className="mcpToolsGroupHeader"
                  style={{ ...GROUP_HEADER_BTN_STYLE, cursor: isSearching ? 'default' : 'pointer' }}
                >
                  <svg
                    aria-hidden="true"
                    width="10"
                    height="10"
                    viewBox="0 0 10 10"
                    fill="none"
                    className="mcpToolsChevron"
                    data-expanded={expanded ? 'true' : 'false'}
                    style={{ flex: '0 0 auto' }}
                  >
                    <path
                      d="M3.5 2L6.5 5L3.5 8"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span style={{ fontWeight: 600, fontSize: 12 }}>{group.namespace}</span>
                  <span style={GROUP_COUNT_PILL_STYLE}>{group.items.length}</span>
                  {group.uiCount > 0 ? (
                    <span style={GROUP_UI_COUNT_STYLE}>{group.uiCount} UI</span>
                  ) : null}
                </button>

                {expanded ? (
                  <div id={panelId} style={TOOL_GRID_STYLE}>
                    {group.items.map(({ tool, displayName }) => {
                      const showFullForPrefixMatch =
                        isSearching
                        && !displayName.toLowerCase().includes(lowerNeedle)
                        && tool.rawName.toLowerCase().includes(lowerNeedle)
                      const labelText = showFullForPrefixMatch ? tool.rawName : displayName
                      const isCopied = copiedTool === tool.rawName

                      return (
                        <button
                          key={tool.publicName}
                          type="button"
                          onClick={() => { void handleCopy(tool.rawName) }}
                          title={`${tool.rawName} — click to copy`}
                          className="mcpToolsCard"
                          style={TOOL_CARD_STYLE}
                          data-mcp-apps-tool-card={tool.rawName}
                        >
                          <span style={TOOL_NAME_STYLE}>
                            {highlightMatch(labelText, filterText)}
                          </span>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: '0 0 auto' }}>
                            {isCopied ? (
                              <span style={COPIED_PILL_STYLE} data-mcp-apps-copied>
                                Copied
                              </span>
                            ) : (
                              <>
                                {tool.visibility === 'app' ? (
                                  <span style={APP_PILL_STYLE}>App</span>
                                ) : null}
                                {tool.hasUi ? (
                                  <span style={UI_PILL_STYLE}>UI</span>
                                ) : null}
                                <svg
                                  aria-hidden="true"
                                  width="11"
                                  height="11"
                                  viewBox="0 0 16 16"
                                  fill="none"
                                  className="mcpToolsCopyIcon"
                                >
                                  <rect x="5" y="5" width="8.5" height="8.5" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
                                  <path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2H3.5A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" stroke="currentColor" strokeWidth="1.4" />
                                </svg>
                              </>
                            )}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

const TOOLS_DRAWER_CSS = `
.mcpToolsControl:focus-visible,
.mcpToolsGroupHeader:focus-visible,
.mcpToolsCard:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, #2563eb);
  outline-offset: 1px;
}
.mcpToolsControl:hover:not(:disabled),
.mcpToolsGroupHeader:hover:not(:disabled) {
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.mcpToolsCard:hover {
  background: color-mix(in srgb, currentColor 6%, transparent);
  border-color: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.24));
}
.mcpToolsCopyIcon {
  opacity: 0;
  transition: opacity 120ms ease;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  flex: 0 0 auto;
}
.mcpToolsCard:hover .mcpToolsCopyIcon,
.mcpToolsCard:focus-visible .mcpToolsCopyIcon {
  opacity: 0.55;
}
.mcpToolsChevron {
  transition: transform 150ms ease;
  transform: rotate(0deg);
}
.mcpToolsChevron[data-expanded='true'] {
  transform: rotate(90deg);
}
@media (prefers-reduced-motion: reduce) {
  .mcpToolsChevron,
  .mcpToolsCopyIcon {
    transition: none;
  }
}
`

const SR_ONLY_STYLE: React.CSSProperties = {
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
}

const TOOLBAR_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  flexWrap: 'wrap',
  marginBottom: 8,
}

const SEARCH_WRAPPER_STYLE: React.CSSProperties = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  flex: '1 1 180px',
  maxWidth: 260,
}

const SEARCH_ICON_STYLE: React.CSSProperties = {
  position: 'absolute',
  left: 8,
  pointerEvents: 'none',
  color: 'var(--dsw-alias-label-tertiary, #6b7280)',
}

const FILTER_INPUT_STYLE: React.CSSProperties = {
  font: 'inherit',
  fontSize: 12,
  padding: '4px 8px 4px 26px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.16))',
  background: 'transparent',
  color: 'inherit',
  width: '100%',
  boxSizing: 'border-box',
}

const CLEAR_BTN_STYLE: React.CSSProperties = {
  position: 'absolute',
  right: 4,
  border: 'none',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #6b7280)',
  cursor: 'pointer',
  fontSize: 14,
  lineHeight: 1,
  padding: '1px 5px',
  borderRadius: 4,
}

const PILL_GROUP_STYLE: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 2,
  padding: 2,
  borderRadius: 7,
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14))',
}

const PILL_BTN_STYLE: React.CSSProperties = {
  font: 'inherit',
  fontSize: 11,
  fontWeight: 500,
  padding: '2px 7px',
  borderRadius: 5,
  border: 'none',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #4b5563)',
  cursor: 'pointer',
}

const PILL_BTN_ACTIVE_STYLE: React.CSSProperties = {
  ...PILL_BTN_STYLE,
  fontWeight: 600,
  background: 'color-mix(in srgb, currentColor 10%, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
}

const COUNTER_STYLE: React.CSSProperties = {
  fontSize: 11,
  color: 'var(--dsw-alias-label-tertiary, #6b7280)',
  whiteSpace: 'nowrap',
}

const COLLAPSE_ALL_BTN_STYLE: React.CSSProperties = {
  font: 'inherit',
  fontSize: 11,
  fontWeight: 500,
  padding: '2px 7px',
  borderRadius: 5,
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.14))',
  background: 'transparent',
  color: 'var(--dsw-alias-label-secondary, #4b5563)',
  cursor: 'pointer',
}

const EMPTY_STYLE: React.CSSProperties = {
  fontSize: 12,
  color: 'var(--dsw-alias-label-tertiary, #6b7280)',
  padding: '8px 0',
}

const SCROLL_CONTAINER_STYLE: React.CSSProperties = {
  maxHeight: 380,
  overflowY: 'auto',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: '4px 2px 4px 0',
  borderTop: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.06))',
  borderBottom: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.06))',
}

const GROUP_SECTION_STYLE: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
}

const GROUP_HEADER_BTN_STYLE: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  alignSelf: 'flex-start',
  padding: '3px 6px',
  borderRadius: 6,
  border: 'none',
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
}

const GROUP_COUNT_PILL_STYLE: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 600,
  padding: '0 6px',
  borderRadius: 999,
  background: 'color-mix(in srgb, currentColor 8%, transparent)',
  color: 'var(--dsw-alias-label-secondary, #4b5563)',
}

const GROUP_UI_COUNT_STYLE: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 500,
  color: 'var(--dsw-alias-state-info-primary, #2563eb)',
}

const TOOL_GRID_STYLE: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
  gap: 6,
}

const TOOL_CARD_STYLE: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 8,
  padding: '6px 9px',
  borderRadius: 7,
  border: '1px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.12))',
  background: 'color-mix(in srgb, currentColor 3%, transparent)',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
  minWidth: 0,
}

const TOOL_NAME_STYLE: React.CSSProperties = {
  fontFamily: 'var(--dsw-font-mono, monospace)',
  fontSize: 11,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  minWidth: 0,
}

const UI_PILL_STYLE: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 600,
  padding: '1px 5px',
  borderRadius: 4,
  background: 'color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 12%, transparent)',
  color: 'var(--dsw-alias-state-info-primary, #2563eb)',
}

const APP_PILL_STYLE: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 500,
  padding: '1px 5px',
  borderRadius: 4,
  background: 'color-mix(in srgb, currentColor 8%, transparent)',
  color: 'var(--dsw-alias-label-tertiary, #6b7280)',
}

const COPIED_PILL_STYLE: React.CSSProperties = {
  fontSize: 10,
  fontWeight: 600,
  padding: '1px 5px',
  borderRadius: 4,
  background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #059669) 14%, transparent)',
  color: 'var(--dsw-alias-state-success-primary, #059669)',
}

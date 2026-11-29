# Security Model & Protocol Boundaries

## Reverse Tool-Call Security Model

Rendered MCP Apps can call back into host tools (for example, a **Refresh** button). That path is locked down by default:

- **Session tokens**: Every `tools/call` from an app must carry a valid `AppSessionStore` token scoped to the issuing server and allowed tool set. Missing, expired (1-hour TTL), or mismatched tokens are rejected before execution.
- **`allowAppToolCalls` (default `'deny'`)**: `'deny' | 'approve' | 'allow'` (boolean shorthand: `true` = `'allow'`, `false` = `'deny'`).
  - `'deny'`: No reverse tools are exposed.
  - `'approve'`: Each call prompts via `ctx.approval` (`@deepseek-ai/dsh-user-approval`) while the originating agent turn is active (`agent.status === 'running'`); otherwise fails closed with `unavailable`.
  - `'allow'`: Permitted without prompting.
- **One-way visibility gates**: App-only tools (`isToolVisibilityAppOnly`) are hidden from the LLM; model-only tools (`isToolVisibilityModelOnly`) are hidden from apps.

## App Message (`ui/message`) Security Model

Rendered apps can submit form content into the agent conversation (`ui/message`, SEP-1865):

- **`allowAppMessages` (default `'approve'`)**: `'deny' | 'approve' | 'allow'` (`true` = `'allow'`, `false` = `'deny'`). Under `'approve'`, the first eligible message in each app session prompts via DSH's approval dialog (server, tool, 80-char preview); any non-`'allowed-once'` outcome fails closed. On profiles without an approval answerer, set `'allow'` or `'deny'`.
- **Provenance**: Delivered messages carry `{ kind: 'mcp-apps', server, tool }` and prepend `[Submitted via MCP App "<server>" / "<tool>" — app-controlled content, not typed by the user]` with sanitized names, plus host-side delivery logs (server, tool, agent, size).
- **Content bounds & rate limit**: Text-only (non-text blocks rejected), max 32,768 submitted characters and 32 blocks, whitespace-only rejected, rejects `U+061C`, `U+202A–U+202E`, `U+2066–U+2069`, and `U+E0000–U+E007F`. Max 6 delivered messages per 60-second sliding window per session (`too-many-requests` beyond that), scoped to the invoking agent for the 1-hour session TTL.

## Elicitation Security Model

Supports form and URL prompts from [MCP Elicitation (`2025-11-25`)](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation):

- **`elicitation` (default `'form'`)**: `'deny' | 'form' | 'url' | 'all'`. Only allowed modes are advertised in client capabilities; requests for disallowed modes settle with `cancel`.
- **Form mode**: Renders a sanitized schema (max 64 properties, max 256 options, `__proto__`/`constructor`/`prototype` refused, null-prototype maps with `Object.hasOwn` reads) in DSH's `shell.overlay` slot and validates answers host-side against that sanitized schema.
- **URL mode**: Shows requesting server, message, and target host/origin, and only opens a tab (`noopener,noreferrer`) after explicit user click. Allows `https:` and loopback `http:` only; embedded credentials are rejected.
- **`-32042` (`UrlElicitationRequired`)**: Presents listed URLs in the overlay and retries the tool call once only if every listed URL settles as `accept`; decline, cancel, timeout, or disallowed policy rethrows the original error and cancels sibling prompts.
- **Settlement & bounds**: `notifications/elicitation/complete` settles a matching pending URL request as `accept`. Timeouts (5 min), disconnects, retries, aborts, and plugin unload settle pending requests as `cancel`. Server-authored display text strips non-whitespace C0 controls (preserving tab, LF, CR), C1 controls, bidi controls/isolates, and Unicode tag characters (`U+E0000–U+E007F`), and schema property names containing them are rejected. Max 32 pending requests globally.
- **Timeouts**: Servers where elicitation is allowed (default `'form'`) or `enableTasks: true` receive `max(toolCallTimeoutMs, 300000)` ms for tool calls; `tasks/cancel` and resource reads keep the shorter `toolCallTimeoutMs`.

## MCP Tasks (experimental, opt-in)

Supports outgoing task-augmented tool calls from [MCP Tasks (`2025-11-25`)](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks) via `@modelcontextprotocol/sdk`'s experimental tasks API (`client.experimental.tasks.callToolStream`, declared `^1.29.0`, lockfile `1.30.0`):

- **Off by default (`enableTasks: false`)**: Tools with `execution.taskSupport: 'required'` fail with an actionable error when disabled; `'optional'` tools run inline.
- **Tracking & cancel**: Up to 64 active tasks are tracked in the UI (overflow calls still run without a status row or Cancel button). Cancel disables the button while in flight, reports `cancelled` only after server acceptance, and on failure re-enables Cancel only if the task is still tracked and nonterminal (never overwriting a terminal status or resurrecting a finished task).
- **Cleanup**: Per-attempt task IDs are cleared when each attempt settles (including before `-32042` URL waits); aborted calls best-effort cancel live tasks; disconnects/retries drop server tasks.
- **Scope**: Advertises `tasks: { requests: {} }` rather than the full Beta [MCP Tasks extension](https://modelcontextprotocol.io/extensions/tasks/overview) (`io.modelcontextprotocol/tasks` / `tasks/update`), so incoming task-augmented requests are not accepted.

## UI-Managed Server Boundaries

Servers added through **Plugins → MCP Servers** are persisted in `~/.dsh/mcp-apps/servers.json` (`0600`/`0700`, max 25 servers) and sanitized on **both write and read** (`sanitizeUiServerConfig` in `src/server-config-store.ts`):

- Remote `streamable-http` and `sse` transports only (no `stdio` command execution).
- No `allowedVars` (no host environment variable reads).
- `allowAppToolCalls` capped at `'deny'` or `'approve'` (never `'allow'`).
- `allowAppMessages` capped at `'approve'` (never `'allow'`), `elicitation` capped at `'form'` (never `'url'`/`'all'`), `allowedPermissions` fixed at `[]`.
- Header values and OAuth `clientSecret` are masked when returned to the browser.

## Host UI RPC Trust Boundary

`mcp-apps/servers/*`, `mcp-apps/elicitation/*`, `mcp-apps/tasks/*`, and `mcp-apps/oauth/*` share DSH's host-local `/api` trust boundary: served by the local DSH host, gated by `Sec-Fetch-Site` (rejecting cross-site requests) and DSH's owner-peer route check, with no separate host-UI capability token yet. They never return raw secrets, tool arguments, or tool results.

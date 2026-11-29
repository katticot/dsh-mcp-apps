# UI-only server configuration (remove YAML legacy)

Status: PROPOSED. No code written. Start only after `yes` / `do it` / `proceed`.

## Goal

Every MCP server and every OAuth step can be configured from the DSH interface.
`cordis.patch.yml` keeps only host-wide plugin options, never per-server config.

## Problems today

1. OAuth `redirect_uri` is built from a hand-edited `externalUrl`
   (`src/transports/oauth-provider.ts:51`). Desktop DSH picks a new port each
   launch, so `http://127.0.0.1:61138` goes stale and the callback fails.
2. YAML servers are read-only in the UI. Edit and Remove show only for
   `source === 'ui'` (`src/client/ConnectorsPage.tsx`, menu items).
3. The Add dialog cannot express what YAML can: no `stdio`, no env/`allowedVars`,
   no `elicitation`, `reconnectOptions`, `allowedPermissions`, `maxMessageBytes`,
   `appMessages` (`MaskedUiServerConfig` in `src/server-config-store.ts`).
4. `MAX_UI_SERVERS = 25` in the store.
5. Config merge: `src/index.ts:45-49` tags YAML `source: 'yaml'`, store `source: 'ui'`.

## Non-goals

- Rewriting the user's YAML files. The plugin never writes them.
- Changing the anti-spoofing rule: redirect URI must never come from a request.

## Phase 1: close feature gaps

### L3 OAuth without `externalUrl` (do first, unblocks the rest)
- Add `src/transports/oauth-loopback.ts`: HTTP listener on `127.0.0.1`,
  stable default port (proposal `53682`), ephemeral fallback if taken.
- Redirect URI = `http://127.0.0.1:<port>/api/mcp-apps/oauth/callback?server=<name>`.
  Host-controlled, loopback only, never request-derived.
- Persist the port with the client registration. If the port changes, drop the
  registration and re-register on next authorize.
- Validate `state` + PKCE verifier (10 min expiry, as today). Close the
  listener when no flow is pending.
- `externalUrl` stays as optional override for remote hosts (precedence:
  `externalUrl` if set, else loopback).
- Touch: `oauth-provider.ts`, `server-pool.ts` (`getAuthorizeUrl`, `hasExternalUrl`),
  `index.ts` (callback route), `AddConnectorModal.tsx` help text (lines ~544).
- Tests: callback success, bad state, expired verifier, port fallback,
  registration reset on port change, `externalUrl` override.

### L1 stdio servers in the UI
- Add "Local process" tab: command, args, env (secret-masked), cwd.
- Store schema accepts `StdioServerConfig`. Mask env values like headers.
- Touch: `server-config-store.ts`, `AddConnectorModal.tsx`, RPCs in `index.ts`.
- Safety: stdio spawns processes, so creating or editing one needs an approval
  prompt (reuse `ApprovalService`). Never allow it from app-initiated calls.
- Tests: validation, masking round-trip, approval required.

### L2 advanced options
- Extend store, RPC and form with: `elicitation`, `allowedVars`,
  `allowedPermissions`, `reconnectOptions`, `maxMessageBytes`, `appMessages`,
  `allowAppToolCalls` (all three values incl. `allow`).
- Collapse behind an "Advanced" disclosure. Defaults match `config.ts`.
- Tests: each field persists, masks, and round-trips on edit.

### L4 env expansion
- Stored values keep `${VAR}` references unexpanded; expansion happens at
  connect time as today. Form shows a hint and an `allowedVars` field.
- Tests: reference preserved on save, expanded only at spawn/connect.

## Phase 2: migrate existing YAML

- M1 RPC `servers/import-yaml`: copy each YAML server into the store as
  `source: 'ui'`. Copy `${VAR}` strings, never expanded values. No file writes
  to YAML; keep a `.bak` of the store before import.
- M2 "Import to UI" action on YAML rows (replaces read-only state). Refuse on
  name collision. After import the YAML copy is shadowed.
- M3 Name collision rule: UI entry wins, status list shows a warning.
- Raise or remove `MAX_UI_SERVERS` (proposal: 100).
- Tests: import keeps `${VAR}`, collision handling, idempotent re-run.

## Phase 3: remove the legacy

- R1 (release N): mark `servers:` deprecated in `config.ts`; one startup warning
  per YAML server pointing to "Import to UI".
- R2 (release N+1): ignore `servers:`; keep host-wide options only.
- R3: delete `source: 'yaml'` branches (`index.ts:49`), the YAML pill, YAML-only
  README sections; update `dsh/cordis.patch.yml`, CHANGELOG, tests.

## Cross-cutting

- Store hardening: atomic write exists; add one rolling backup
  (`servers.json.bak`) since the store becomes the only source.
- Secrets: never log or return plaintext; keep masked config RPC shape.
- Dark/light surfaces: new dialogs use `useSurfaceColors` (`src/client/surface.ts`).
- Gate after every step: `bunx tsc --noEmit -p .` and `bunx vitest run` green.

## Order

L3 -> L1 -> L2 -> L4 -> M1 -> M2 -> M3 -> R1 (release) -> R2 -> R3.

## Open questions

1. Default loopback port: `53682` OK?
2. stdio from UI: approval prompt on every create/edit, or only on create?
3. Release gap between R1 and R2: one minor version?

## Addendum: L1/L2 security boundary (supersedes "no approval prompt" for stdio)

Facts (verified 2026-11-29):
- `servers/upsert` rejects `stdio`, `allowedVars`, `allowedPermissions`,
  `allowAppToolCalls='allow'`, `allowAppMessages='allow'`, `elicitation='url'|'all'`
  (`src/index.ts:422-443`), and the store re-sanitizes on read
  (`sanitizeUiServerConfig`, `docs/security.md#ui-managed-server-boundaries`).
- Host RPCs have no capability token: only `Sec-Fetch-Site` + owner-peer route
  check (`docs/security.md`, "Host UI RPC Trust Boundary").
- Apps run in `sandbox="allow-scripts allow-forms allow-downloads"` (no
  `allow-same-origin`), so they reach the API only cross-site.

Decision: split settings into two tiers.

### Tier A: safe, enable in the UI directly (no boundary change)
`reconnectOptions`, `toolCallTimeoutMs`, `enableTasks`, `maxMessageBytes`,
`elicitation: deny|form`, `allowAppToolCalls: deny|approve`,
`allowAppMessages: deny|approve`.
Add to `MaskedUiServerConfig`, `servers/upsert`, `sanitizeUiServerConfig`, form.

### Tier B: privileged (stdio, allowedVars, allowedPermissions, `allow`, url elicitation)
- B1 Host-wide switch `privilegedConfig` (default off), stored in
  `~/.dsh/mcp-apps/servers.json` (0600), NOT settable by `servers/upsert`.
- B2 Turning it on = one `ApprovalService` prompt ("Allow this DSH host to run
  local commands and read env vars for MCP servers?"). One prompt ever, not per
  server. Turning it off is silent.
- B3 Only when on does `servers/upsert` accept Tier B fields; `sanitizeUiServerConfig`
  applies the same gate on read, so a hand-edited store file cannot smuggle them.
- B4 Every Tier B write logs one line (`mcp-apps: privileged server write name=... fields=...`),
  never values.
- B5 Never accept Tier B from app-session RPCs (`tools/call`, `messages`, any
  request carrying a `sessionToken`).
- B6 Update `docs/security.md`: new section "Privileged UI configuration".

Tests: Tier A round-trips; Tier B rejected while switch off (write and read);
accepted after approval; approval denied leaves switch off; sessionToken request
rejected; store file with Tier B fields ignored while off.

Revised order: L3 (done) -> Tier A -> B1-B5 -> L1 (stdio form) -> L2 rest -> L4 -> M1..M3 -> R1..R3.

## Addendum 2: FINAL DIRECTION (supersedes the Tier B switch and R1-R3)

Decision (user, 2026-11-29): Tier B stays in YAML forever. Only Tier A moves to the UI.
No `privilegedConfig` switch, no new approval prompt, no security-boundary change.

YAML `servers:` is NOT deprecated. It remains the place for privileged servers:
stdio, `allowedVars`/`${ENV}` secrets, `allowedPermissions`, `allow`, URL elicitation.

### Dropped
B1-B6 (privileged switch), L1 (stdio form), L4 (env expansion in UI), R1, R2, R3.

### Kept / final steps
- L3 OAuth loopback callback. DONE.
- A1 Tier A fields in the UI: `reconnectOptions`, `toolCallTimeoutMs`, `enableTasks`,
  `maxMessageBytes` (n/a for remote), `elicitation: deny|form`,
  `allowAppToolCalls: deny|approve`, `allowAppMessages: deny|approve`.
  Touch `MaskedUiServerConfig`, `servers/upsert`, `sanitizeUiServerConfig`, Advanced form.
- A2 Import to UI: M1/M2/M3 only for YAML servers with no Tier B field
  (e.g. `powerhive`, `demo-all-in-one`). Servers with Tier B (e.g. `exa`: `allowedVars`)
  stay YAML; the row shows a "YAML (advanced)" pill and a hint that it needs a file edit.
- A3 Raise `MAX_UI_SERVERS` above 25.
- A4 Docs: `README.md`, `docs/configuration.md`, `docs/security.md`: YAML = privileged
  servers, UI = everything else; `externalUrl` optional.

Order: L3 (done) -> A1 -> A2 -> A3 -> A4. Gate after each: tsc + vitest green.

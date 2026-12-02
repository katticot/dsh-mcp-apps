# Cloudflare Worker demo server

A Durable-Object port of [`scripts/demo-all-in-one-server.mjs`](../../scripts/demo-all-in-one-server.mjs):
same OAuth `client_credentials`, form/URL/-32042 elicitation, and task-augmented
tools, but hosted instead of running on your laptop. Demo-only: 300 s
HMAC-signed tokens, a fixed client id/secret, and an unauthenticated `/connect`
page.

```
src/index.js       fetch handler: well-known metadata, /token,
                   /connect (+ /connect/complete), and /mcp -> session Durable Object
src/token.js        stateless access tokens: HMAC-signed {jti, exp}, verified per request
src/auth-do.js      AuthDO (one per revoked token, "revoked:<jti>"): the revocation record
src/session-do.js   SessionDO (one per mcp-session-id): McpServer + transport,
                   out-of-band auth flag, task tools, alarm-driven task progress
src/task-store.js   StorageTaskStore: the SDK TaskStore backed by DO storage
```

## Why two Durable Objects

Workers are stateless: any request can land on a fresh isolate, and isolates are
evicted when idle. The Node script kept three things in one process's memory, and
each one needs a single, durable owner:

- **token revocation** — tokens are signed, so any isolate can verify one without
  shared state; only "this token was revoked" needs a durable owner, and each revoked
  token gets its own `AuthDO`, which deletes itself when the token would have expired
- **`mcp-session-id` → server/transport** — one `SessionDO` per session, so every
  request for a session reaches the same object
- **task progress** — `SessionDO` storage plus `alarm()`; a `setTimeout` loop would
  die with its isolate, and `tasks/get` must still answer after eviction

## Sessions, expiry and revocation

- **Eviction.** A `SessionDO` is evicted when idle, but the SDK transport remembers
  "initialized" only in memory. The raw `initialize` request is stored (`initBody`)
  and replayed into the rebuilt transport on the next request, so a session survives
  eviction. `initBody` also marks that a session exists: a request for an id that
  never initialized writes nothing: `/mcp` answers `404` (`-32001 Session not found`,
  as the local server does) and `/connect/complete` answers `404`. A second
  `initialize` for an existing session, including two sent at once, is refused with `400`.
  Session ids are always server-assigned UUIDs: an `initialize` that carries
  `mcp-session-id` is refused (`400`), and a non-UUID id is answered `404` without
  addressing a Durable Object.
- **Expiry.** A session with no request for 30 minutes (and no running task) is
  deleted, storage and alarm included (activity is recorded at most once a minute, so up to a minute early); `DELETE /mcp` does the same immediately.
  An open `GET` stream does not count as activity. Tasks past their `ttl` are no
  longer served, and idle expiry also closes the live transport.
- **Tokens.** Issuing a token stores nothing, so `/token` has no store for one
  visitor to fill. A token claiming a lifetime past 300 s is rejected. The signing
  key is `TOKEN_SECRET`; its public fallback lets anyone mint tokens, which grants
  nothing `/token` does not already hand out for the public credentials. Client
  credentials are compared in constant time. Checking revocation costs one extra
  Durable Object request per `/mcp` call (the token's `AuthDO`, which stores nothing
  unless the token was revoked).
- **Revocation.** There is no `POST /admin/revoke-tokens`: the client id/secret are
  public, so any visitor could use it to log everyone out. The `expire_token` tool
  revokes only the token that made the call.
- **Limits.** Request bodies are capped at 1 MiB (`413`), also for chunked uploads,
  and an `initialize` at 8 KiB (`413`); only its `protocolVersion`, `capabilities` and
  `clientInfo` name/version are stored for the replay. With the `RATE_LIMITER`
  binding (in `wrangler.jsonc`: 30 per minute per IP), `/token` and opening a session
  answer `429` past the limit; other calls are not rate-limited.
  A session runs at most 5 tasks at once and holds at most 50 (a further task call
  gets a JSON-RPC `-32000` error, one per call in a batch), and a task step is at least
  250 ms. Each task advances only when its own step is due, and a cancelled or
  finished task frees its slot at once.
  `notified` in the `/connect/complete` reply is `false` whenever the server could not
  send `notifications/elicitation/complete`: the session was evicted, has no open
  stream, or its client did not declare URL elicitation.

## Run locally

```bash
cd deploy/cloudflare-demo
npm install                     # only @cfworker/json-schema
npx wrangler dev --port 8787    # MCP endpoint: http://127.0.0.1:8787/mcp
```

`@cfworker/json-schema` is required because the SDK's default elicitation
validator (Ajv) compiles schemas with `new Function`, which the Workers runtime
forbids. `SessionDO` passes `CfWorkerJsonSchemaValidator` instead, and
`wrangler.jsonc` aliases the package so the SDK's internal import resolves.

## Deploy

```bash
npx wrangler deploy
npx wrangler secret put TOKEN_SECRET    # recommended; signs access tokens
npx wrangler secret put CLIENT_SECRET   # optional; defaults to demo-secret
curl -s https://dsh-demo-all-in-one.<account>.workers.dev/.well-known/oauth-protected-resource
```

Then point DSH at `https://<worker-host>/mcp`:

```yaml
- id: mcp-apps
  name: 'dsh-mcp-apps'
  config:
    servers:
      demo-all-in-one:
        transport: streamable-http
        url: 'https://dsh-demo-all-in-one.<account>.workers.dev/mcp'
        elicitation: all
        enableTasks: true
        oauth:
          grantType: client_credentials
          clientId: 'demo-client'
          clientSecret: 'demo-secret'
```

## Known limits (deliberate, demo-scoped)

- `demo_url_elicit` builds its `/connect` link from the request origin, stored per
  session — correct for one hostname, wrong if the same session is reached through
  two origins.
- `/connect` has no authentication: anyone holding a session's `sessionId` (it is in
  the `/connect` link) can authorize that session, exactly like the local demo.
- Sessions are not bound to the token that opened them: any valid token can use a
  session whose id it knows. Ids are random UUIDs that only that session's client
  and its `/connect` links carry.
- No `wrangler.jsonc` route/custom domain; the workers.dev URL is enough for a demo.

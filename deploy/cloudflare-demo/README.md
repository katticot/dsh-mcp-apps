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
  addressing a session Durable Object (the token's revocation check still runs first).
  A request that arrives after the two-hour lifetime is answered `404` even if the
  alarm that deletes the session has not fired yet.
- **Expiry.** A session with no request for 30 minutes (and no running task) is
  deleted, storage and alarm included (activity is recorded at most once a minute, so up to a minute early); `DELETE /mcp` does the same immediately.
  An open `GET` stream does not count as activity. Every session is also deleted two
  hours after it opened, however active, so pinging cannot keep one alive. Tasks past
  their `ttl` are no longer served, and expiry also closes the live transport, ending
  any open stream.
- **Tokens.** Issuing a token stores nothing, so `/token` has no store for one
  visitor to fill. A token claiming a lifetime past 300 s is rejected. The signing
  key is `TOKEN_SECRET`. Without it the worker logs a warning and signs with a public
  fallback key, so anyone can mint tokens offline and skip the `/token` rate limit
  (the 300 s lifetime cap still holds). Client credentials are compared in constant
  time. Checking revocation costs one extra
  Durable Object request per `/mcp` call (the token's `AuthDO`, which stores nothing
  unless the token was revoked).
- **Revocation.** There is no `POST /admin/revoke-tokens`: the client id/secret are
  public, so any visitor could use it to log everyone out. The `expire_token` tool
  revokes only the token that made the call.
- **Limits.** Request bodies are capped at 1 MiB (`413`), also for chunked uploads,
  and an `initialize` at 8 KiB (`413`); only its `protocolVersion`, `capabilities` and
  `clientInfo` name/version are stored for the replay. With the `RATE_LIMITER`
  binding (in `wrangler.jsonc`: 30 per minute for each, per IPv4 address or IPv6 /56),
  `/token`, opening a session and `/connect/complete` answer `429` past the limit.
  Cloudflare counts this limit per location and eventually consistently, so it is
  approximate. Other calls are not rate-limited.
  A session runs at most 5 tasks at once and holds at most 50 (a further task call
  gets a JSON-RPC `-32000` error; a batch containing one is refused whole, with an
  error for every request in it), and a task step is at least 250 ms. Tasks past their
  `ttl` do not count. A slot is reserved when a call that will create a task (a
  task-augmented call, or any `demo_optional_task` call) is admitted, so concurrent
  calls cannot overrun the cap; the slot passes to the task once its progress is
  recorded. A notification (no `id`) takes no slot. A request the transport refuses
  gets its own error: a wrong `Accept` before the cap check, and a wrong content type,
  protocol version or malformed call frees its slot at once. A call that is admitted
  but never starts its task frees the slot after 30 s. A task's `ttl` outlasts its run. Each task advances only when its
  own step is due, and a cancelled or finished task frees its slot at once.
  `notified` in the `/connect/complete` reply is `true` only when the client holds an
  open `GET` stream and the notification was sent on it; otherwise (no stream, an
  evicted session, or a failed send) it is `false`. The `/connect` page refuses to be
  framed.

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
npx wrangler secret put TOKEN_SECRET    # first, so no deploy signs with the public key
npx wrangler secret put CLIENT_SECRET   # optional; defaults to demo-secret
npx wrangler deploy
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
- Upgrading from an earlier deploy: a `SessionDO` without `initBody` clears itself on
  its next alarm, but older versions armed an alarm only while a task ran, so most old
  sessions have none: their few rows (`origin`, `oobAuthorized`, `task:*`) stay as
  accepted residue, and a request to one gets `404` and writes nothing. The old token store (`AuthDO` named `demo-auth`, `tok:*` rows) is
  no longer addressed; its few rows are harmless and stay until the object is
  deleted.
- A visitor can hold up to 30 new sessions a minute per address for up to two hours
  each, and every live session with an open stream or a pending elicitation keeps its
  Durable Object in memory, which the operator pays for. The rate limit and the
  lifetime bound this; they do not remove it.

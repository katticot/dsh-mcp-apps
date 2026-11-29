# Cloudflare Worker demo server

A Durable-Object port of [`scripts/demo-all-in-one-server.mjs`](../../scripts/demo-all-in-one-server.mjs):
same OAuth `client_credentials`, form/URL/-32042 elicitation, and task-augmented
tools, but hosted instead of running on your laptop. Demo-only: opaque 300 s
tokens, a fixed client id/secret, and an in-memory-free but unauthenticated
`/connect` page.

```
src/index.js       fetch handler: well-known metadata, /token, /admin/revoke-tokens,
                   /connect (+ /connect/complete), and /mcp -> session Durable Object
src/auth-do.js      AuthDO (singleton "demo-auth"): the access-token map
src/session-do.js   SessionDO (one per mcp-session-id): McpServer + transport,
                   out-of-band auth flag, task tools, alarm-driven task progress
src/task-store.js   StorageTaskStore: the SDK TaskStore backed by DO storage
```

## Why two Durable Objects

Workers are stateless: any request can land on a fresh isolate, and isolates are
evicted when idle. The Node script kept three things in one process's memory, and
each one needs a single, durable owner:

- **tokens** — `AuthDO`; otherwise a token minted by one isolate 401s on the next request
- **`mcp-session-id` → server/transport** — one `SessionDO` per session, so every
  request for a session reaches the same object
- **task progress** — `SessionDO` storage plus `alarm()`; a `setTimeout` loop would
  die with its isolate, and `tasks/get` must still answer after eviction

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

- Tasks are stored forever; the local server honoured `ttl` cleanup.
- `demo_url_elicit` builds its `/connect` link from the request origin, stored per
  session — correct for one hostname, wrong if the same session is reached through
  two origins.
- `/connect` has no authentication: anyone holding an `elicitationId` can authorize
  that session, exactly like the local demo.
- No `wrangler.jsonc` route/custom domain; the workers.dev URL is enough for a demo.

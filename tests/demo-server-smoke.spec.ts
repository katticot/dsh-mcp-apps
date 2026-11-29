import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CallToolResultSchema, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'

interface DemoServer {
  url: string
  port: number
  clientId: string
  clientSecret: string
  close: () => Promise<void>
}

interface StartDemoServer {
  startDemoServer: (options?: { port?: number; clientId?: string; clientSecret?: string }) => Promise<DemoServer>
}

let server: DemoServer
let connect: (accessToken: string) => Promise<{ client: Client; transport: StreamableHTTPClientTransport }>

function basicAuth(clientId: string, clientSecret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`
}

async function requestToken(clientId = server.clientId, clientSecret = server.clientSecret) {
  const response = await fetch(`${server.url}/token`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: basicAuth(clientId, clientSecret),
    },
    body: 'grant_type=client_credentials',
  })
  const body = await response.json() as { access_token?: string; token_type?: string; expires_in?: number; error?: string }
  return { response, body }
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type?: string; text?: string }[] } | undefined)?.content ?? []
  return content.filter(item => item.type === 'text').map(item => item.text ?? '').join('\n')
}

beforeAll(async () => {
  // The demo server is a standalone ESM script with no type declarations, so it
  // is imported dynamically by path and narrowed here.
  const scriptPath = fileURLToPath(new URL('../scripts/demo-all-in-one-server.mjs', import.meta.url))
  const module = await import(pathToFileURL(scriptPath).href) as StartDemoServer
  server = await module.startDemoServer({ port: 0 })

  connect = async (accessToken: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    })
    const client = new Client(
      { name: 'demo-server-smoke', version: '1.0.0' },
      { capabilities: { elicitation: { form: {}, url: {} } } },
    )
    await client.connect(transport)
    return { client, transport }
  }
}, 20_000)

afterAll(async () => {
  await server?.close()
})

describe('demo-all-in-one-server', () => {
  it('exposes OAuth discovery metadata for the MCP resource', async () => {
    const resourceResponse = await fetch(`${server.url}/.well-known/oauth-protected-resource/mcp`)
    expect(resourceResponse.status).toBe(200)
    expect(await resourceResponse.json()).toEqual({
      resource: `${server.url}/mcp`,
      authorization_servers: [server.url],
    })

    const authResponse = await fetch(`${server.url}/.well-known/oauth-authorization-server`)
    expect(authResponse.status).toBe(200)
    expect(await authResponse.json()).toMatchObject({
      issuer: server.url,
      token_endpoint: `${server.url}/token`,
      grant_types_supported: ['client_credentials'],
      token_endpoint_auth_methods_supported: ['client_secret_basic'],
    })
  })

  it('issues a Bearer token for client_credentials and rejects bad credentials', async () => {
    const { response, body } = await requestToken()
    expect(response.status).toBe(200)
    expect(body.token_type).toBe('Bearer')
    expect(body.expires_in).toBe(300)
    expect(body.access_token).toBeTruthy()

    const bad = await requestToken(server.clientId, 'wrong-secret')
    expect(bad.response.status).toBe(401)
    expect(bad.response.headers.get('www-authenticate')).toContain('Basic')
    expect(bad.body.error).toBe('invalid_client')
  })

  it('rejects an MCP request without a Bearer token using a resource_metadata challenge', async () => {
    const response = await fetch(`${server.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(response.status).toBe(401)
    const challenge = response.headers.get('www-authenticate') ?? ''
    expect(challenge).toContain('resource_metadata=')
    expect(challenge).toContain('/.well-known/oauth-protected-resource')
  })

  it('lists every demo tool and runs demo_long_task through the task path', async () => {
    const { body } = await requestToken()
    const { client } = await connect(body.access_token!)
    try {
      const { tools } = await client.listTools()
      const names = tools.map(tool => tool.name)
      expect(names).toEqual(expect.arrayContaining([
        'demo_form_elicit',
        'demo_url_elicit',
        'demo_oob_auth',
        'reset_oob_auth',
        'expire_token',
        'demo_long_task',
        'demo_optional_task',
      ]))
      expect(tools.find(tool => tool.name === 'demo_long_task')?.execution?.taskSupport).toBe('required')
      expect(tools.find(tool => tool.name === 'demo_optional_task')?.execution?.taskSupport).toBe('optional')

      let sawTaskCreated = false
      let resultText = ''
      const stream = client.experimental.tasks.callToolStream(
        { name: 'demo_long_task', arguments: { steps: 2, stepMs: 100 } },
        CallToolResultSchema,
        { task: { ttl: 30_000 } },
      )
      for await (const message of stream) {
        if (message.type === 'taskCreated') sawTaskCreated = true
        if (message.type === 'error') throw message.error
        if (message.type === 'result') {
          expect(message.result.isError).toBeFalsy()
          resultText = textOf(message.result)
        }
      }
      expect(sawTaskCreated).toBe(true)
      expect(resultText).toContain('Demo task complete: 2 step(s) of 100ms')
    } finally {
      await client.close()
    }
  }, 20_000)

  it('completes the out-of-band URL flow through /connect', async () => {
    const { body } = await requestToken()
    const { client, transport } = await connect(body.access_token!)
    try {
      const sessionId = transport.sessionId
      expect(sessionId).toBeTruthy()

      let failure: unknown
      try {
        await client.callTool({ name: 'demo_oob_auth', arguments: {} })
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(McpError)
      const mcpError = failure as McpError
      expect(mcpError.code).toBe(ErrorCode.UrlElicitationRequired)

      const elicitations = (mcpError.data as { elicitations?: { elicitationId: string; url: string }[] } | undefined)?.elicitations ?? []
      expect(elicitations).toHaveLength(1)
      const { elicitationId, url } = elicitations[0]
      const connectUrl = new URL(url)
      expect(connectUrl.pathname).toBe('/connect')
      expect(connectUrl.searchParams.get('session')).toBe(sessionId)

      const page = await fetch(url)
      expect(page.status).toBe(200)
      expect(page.headers.get('content-type')).toContain('text/html')
      expect(await page.text()).toContain(elicitationId)

      const complete = await fetch(`${server.url}/connect/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ elicitationId, sessionId }),
      })
      expect(complete.status).toBe(200)
      expect(await complete.json()).toMatchObject({ ok: true, sessionId, elicitationId })

      const retried = await client.callTool({ name: 'demo_oob_auth', arguments: {} })
      expect(retried.isError).toBeFalsy()
      expect(textOf(retried)).toBe('connected')
    } finally {
      await client.close()
    }
  }, 20_000)
})

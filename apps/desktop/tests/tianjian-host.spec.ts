/**
 * TianJian Host authentication integration (spec #126): a real HTTP Host that
 * rejects every request without the `dsh-desktop-session` cookie proves the
 * shell authenticates local Host RPC explicitly instead of relying on an
 * ambient cookie jar or the removed launch-token exchange.
 *
 * The fake Host records the exact Cookie header it received; a request without
 * the startup cookie is answered 401, so a passing RPC cannot be explained by a
 * `?token=` fixture.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-host
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { connectTianjianBackend, type TianjianDesktopConfig } from '../src/tianjian-backend.ts'
import { probeTianjianSession } from '../src/tianjian-session.ts'

const HOST_COOKIE = 'dsh-desktop-session=integration-secret'
const GATEWAY_TOKEN = 'gateway-session-token'
const CONFIG: TianjianDesktopConfig = {
  version: 1,
  account: { id: 7, username: 'minjing001', display_name: null, role: 'user' },
  gateway: { origin: 'http://gateway.invalid' },
  llm: {
    providers: {},
    defaultModel: { route: 'tianjian', model: 'deepseek-v4-flash' },
  },
}

interface Recorded {
  readonly url: string
  readonly cookie: string | undefined
  readonly authorization: string | undefined
  readonly body: string
}

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close((error) => { if (error === undefined) resolve(); else reject(error) })
  })))
})

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.on('end', () => { resolve(body) })
    request.on('error', reject)
  })
}

async function listen(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<{ origin: string; requests: Recorded[] }> {
  const requests: Recorded[] = []
  const server = createServer((request, response) => {
    void readBody(request).then((body) => {
      requests.push({
        url: request.url ?? '', cookie: request.headers.cookie,
        authorization: request.headers.authorization, body,
      })
      handler(request, response, body)
    }).catch((error: unknown) => {
      response.writeHead(500).end(String(error))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('fake Host did not bind a TCP port')
  return { origin: `http://127.0.0.1:${String(address.port)}`, requests }
}

function rpc(request: Recorded, value: unknown): string {
  const parsed = JSON.parse(request.body) as { rpcId: string }
  return JSON.stringify({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value } })
}

/** Host requiring the exact startup cookie on every RPC. */
async function fakeHost(): Promise<{ origin: string; requests: Recorded[] }> {
  return await listen((request, response, body) => {
    if (request.headers.cookie !== HOST_COOKIE) { response.writeHead(401).end(); return }
    const record = { url: request.url ?? '', cookie: request.headers.cookie, authorization: request.headers.authorization, body }
    const method = new URL(record.url, 'http://host').pathname.replace('/api/', '')
    if (method === 'settings/describe') {
      response.writeHead(200, { 'content-type': 'application/json' })
        .end(rpc(record, { namespaces: [{ ns: 'locale', value: { preference: 'zh-CN' } }] }))
      return
    }
    if (method === 'credentials/set' || method === 'settings/replace' || method === 'settings/update' || method === 'credentials/unset') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(rpc(record, null))
      return
    }
    response.writeHead(404).end()
  })
}

/** Gateway that accepts only the Bearer session token. */
async function fakeGateway(): Promise<{ origin: string; requests: Recorded[] }> {
  return await listen((request, response, _body) => {
    if (request.url === '/api/auth/desktop-config') {
      if (request.headers.authorization !== `Bearer ${GATEWAY_TOKEN}`) { response.writeHead(401).end(); return }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(CONFIG))
      return
    }
    if (request.url === '/api/auth/me') {
      const authorization = request.headers.authorization
      response.writeHead(authorization === `Bearer ${GATEWAY_TOKEN}` ? 200 : 401).end()
      return
    }
    response.writeHead(404).end()
  })
}

describe('local Host RPC authentication', () => {
  it('reads settings, writes credentials and updates settings with only the startup Host cookie', async () => {
    const host = await fakeHost()
    const backend = connectTianjianBackend(`${host.origin}/`, HOST_COOKIE, fetch, host.origin)
    await expect(backend.readLocalePreference()).resolves.toBe('zh-CN')
    await backend.applyConfiguration(GATEWAY_TOKEN, CONFIG)
    await backend.unsetGatewayToken()
    expect(host.requests.map(request => request.url)).toEqual([
      '/api/settings/describe',
      '/api/credentials/set',
      '/api/settings/replace',
      '/api/settings/update',
      '/api/credentials/unset',
    ])
    for (const request of host.requests) {
      expect(request.cookie).toBe(HOST_COOKIE)
      expect(request.url).not.toContain('token=')
    }
    expect(JSON.parse(host.requests[1]!.body)).toMatchObject({
      method: 'credentials/set', payload: { args: { ref: 'DSH_TIANJIAN_GATEWAY_TOKEN', value: GATEWAY_TOKEN } },
    })
  })

  it('fails when the Host cookie does not match the startup cookie', async () => {
    const host = await fakeHost()
    const backend = connectTianjianBackend(`${host.origin}/`, 'dsh-desktop-session=wrong', fetch, host.origin)
    await expect(backend.readLocalePreference()).rejects.toThrow('Web request failed')
    expect(host.requests[0]!.cookie).toBe('dsh-desktop-session=wrong')
  })

  it('fetches desktop-config from the gateway with the Bearer token, not the Host cookie', async () => {
    const gateway = await fakeGateway()
    const backend = connectTianjianBackend('http://127.0.0.1:1/', HOST_COOKIE, fetch, gateway.origin)
    await expect(backend.fetchDesktopConfig(GATEWAY_TOKEN)).resolves.toMatchObject({ version: 1 })
    expect(gateway.requests[0]).toMatchObject({
      url: '/api/auth/desktop-config', authorization: `Bearer ${GATEWAY_TOKEN}`,
    })
  })
})

describe('session probing over the gateway origin', () => {
  it('maps real /api/auth/me responses onto valid / invalid / unreachable', async () => {
    const gateway = await fakeGateway()
    await expect(probeTianjianSession(gateway.origin, GATEWAY_TOKEN, fetch)).resolves.toBe('valid')
    await expect(probeTianjianSession(gateway.origin, 'stale-token', fetch)).resolves.toBe('invalid')
    await expect(probeTianjianSession('http://127.0.0.1:1', GATEWAY_TOKEN, fetch)).resolves.toBe('unreachable')
  })
})

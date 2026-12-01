/**
 * TianJian Host RPC facade (spec #126): the local Host is authenticated with the
 * explicit `dsh-desktop-session` cookie returned by Host startup, never through
 * an ambient cookie jar or the removed launch-token exchange.
 *
 * Behavior under test: exact RPC payloads and order (credentials → settings
 * replace → settings update), the explicit cookie on every Host call, the
 * Bearer gateway call for desktop-config, response JSON validation, locale
 * read, and credential unset on sign-out.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-backend
 */

import { describe, expect, it, vi } from 'vitest'
import { connectTianjianBackend, TianjianConfigUnauthorizedError, type TianjianDesktopConfig } from '../src/tianjian-backend.ts'
import { TIANJIAN_DESKTOP_CONFIG_PATH, TIANJIAN_GATEWAY_TOKEN_REF } from '../src/tianjian-gateway.ts'

const HOST_URL = 'http://127.0.0.1:19387/'
const HOST_COOKIE = 'dsh-desktop-session=host-secret'
const GATEWAY = 'http://gateway.internal.test:8080'

const CONFIG: TianjianDesktopConfig = {
  version: 1,
  account: { id: 7, username: 'minjing001', display_name: null, role: 'user' },
  gateway: { origin: GATEWAY },
  llm: {
    providers: {
      tianjian: {
        displayName: 'TianJian model gateway',
        baseURL: `${GATEWAY}/api/desktop/llm/tianjian`,
        apiKeyEnv: TIANJIAN_GATEWAY_TOKEN_REF,
      },
    },
    defaultModel: { route: 'tianjian', model: 'deepseek-v4-flash' },
  },
}

function rpcResponse(rpcId: string, value: unknown): Response {
  return Response.json({ type: 'server-response', rpcId, result: { ok: true, value } })
}

/** Record every `send` with URL + parsed request body for exact payload/order assertions. */
function recorder(respond: (url: string, request: { rpcId: string; args?: Record<string, unknown> }) => Response) {
  const calls: Array<{ url: string; init: RequestInit | undefined; body: unknown }> = []
  const send = vi.fn(async (input: string, init?: RequestInit) => {
    const url = input
    const parsed = init?.body === undefined ? undefined : JSON.parse(init.body as string) as {
      rpcId?: string
      payload?: { args?: Record<string, unknown> }
    }
    const body = parsed
    calls.push({ url, init, body })
    const rpcId = body?.rpcId ?? ''
    const args = body?.payload?.args
    return respond(url, args === undefined ? { rpcId } : { rpcId, args })
  })
  return { calls, send }
}

const okReply = (_url: string, request: { rpcId: string }): Response => rpcResponse(request.rpcId, {})

function connect(send: ReturnType<typeof recorder>['send']) {
  return connectTianjianBackend(HOST_URL, HOST_COOKIE, send, GATEWAY)
}

describe('connectTianjianBackend', () => {
  it('authenticates every Host RPC with the explicit Host cookie and no cookie jar', async () => {
    const { calls, send } = recorder((url, request) => url.endsWith('/api/settings/describe')
      ? rpcResponse(request.rpcId, { namespaces: [{ ns: 'locale', value: {} }] })
      : okReply(url, request))
    const backend = connect(send)
    await backend.readLocalePreference()
    await backend.applyConfiguration('session-token', CONFIG)
    await backend.unsetGatewayToken()
    const hostCalls = calls.filter(call => call.url.startsWith(HOST_URL))
    expect(hostCalls.length).toBeGreaterThanOrEqual(5)
    for (const call of hostCalls) {
      expect(call.url).not.toContain('token=')
      expect(call.init).toMatchObject({ redirect: 'error', headers: { cookie: HOST_COOKIE } })
      expect(call.init).not.toHaveProperty('credentials')
    }
  })

  it('orders the three handoff RPCs and sends their exact payloads', async () => {
    const { calls, send } = recorder((url, request) => okReply(url, request))
    const backend = connect(send)
    await backend.applyConfiguration('session-token', CONFIG)
    expect(calls.map(call => call.url)).toEqual([
      `${HOST_URL}api/credentials/set`,
      `${HOST_URL}api/settings/replace`,
      `${HOST_URL}api/settings/update`,
    ])
    expect(calls[0]!.body).toMatchObject({
      type: 'client-request', method: 'credentials/set',
      payload: { args: { ref: 'DSH_TIANJIAN_GATEWAY_TOKEN', value: 'session-token' } },
    })
    expect(calls[1]!.body).toMatchObject({
      type: 'client-request', method: 'settings/replace',
      payload: { args: { ns: 'llm-pi-ai', section: { providers: CONFIG.llm.providers } } },
    })
    expect(calls[2]!.body).toMatchObject({
      type: 'client-request', method: 'settings/update',
      payload: { args: { ns: 'agent-default-model', patch: { provider: 'tianjian', model: 'deepseek-v4-flash' } } },
    })
    for (const call of calls) {
      expect((call.body as { rpcId: string }).rpcId).toMatch(/^[0-9a-f-]{36}$/u)
    }
  })

  it('applies a 200 desktop-config in the fixed handoff order after the gateway read', async () => {
    const { calls, send } = recorder((url, request) => {
      if (url === `${GATEWAY}${TIANJIAN_DESKTOP_CONFIG_PATH}`) return Response.json(CONFIG)
      return okReply(url, request)
    })
    const backend = connect(send)
    const config = await backend.fetchDesktopConfig('session-token')
    await backend.applyConfiguration('session-token', config)
    expect(calls.map(call => call.url)).toEqual([
      `${GATEWAY}${TIANJIAN_DESKTOP_CONFIG_PATH}`,
      `${HOST_URL}api/credentials/set`,
      `${HOST_URL}api/settings/replace`,
      `${HOST_URL}api/settings/update`,
    ])
    expect(calls[0]!.init).toMatchObject({
      method: 'GET', headers: { authorization: 'Bearer session-token' },
    })
    expect(calls[1]!.body).toMatchObject({
      method: 'credentials/set',
      payload: { args: { ref: TIANJIAN_GATEWAY_TOKEN_REF, value: 'session-token' } },
    })
    expect(calls[2]!.body).toMatchObject({
      method: 'settings/replace',
      payload: { args: { ns: 'llm-pi-ai', section: { providers: CONFIG.llm.providers } } },
    })
    expect(calls[3]!.body).toMatchObject({
      method: 'settings/update',
      payload: { args: { ns: 'agent-default-model', patch: { provider: 'tianjian', model: 'deepseek-v4-flash' } } },
    })
  })

  it('stops the handoff when an earlier RPC fails (no later writes)', async () => {
    const { calls, send } = recorder((url, request) => {
      if (url.endsWith('/api/credentials/set')) {
        return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: false } })
      }
      return okReply(url, request)
    })
    const backend = connect(send)
    await expect(backend.applyConfiguration('session-token', CONFIG)).rejects.toThrow('Web RPC failed')
    expect(calls.map(call => call.url)).toEqual([`${HOST_URL}api/credentials/set`])
  })

  it('surfaces a partial handoff without attempting later writes (the next replay overwrites)', async () => {
    const { calls, send } = recorder((url, request) => {
      if (url.endsWith('/api/settings/replace')) {
        return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: false } })
      }
      return okReply(url, request)
    })
    const backend = connect(send)
    await expect(backend.applyConfiguration('session-token', CONFIG)).rejects.toThrow('Web RPC failed')
    // Credentials landed before the failure, so a failed cold-start replay can
    // leave that write behind; the next start replays all three steps and
    // overwrites it. There is no compensating rollback.
    expect(calls.map(call => call.url)).toEqual([
      `${HOST_URL}api/credentials/set`,
      `${HOST_URL}api/settings/replace`,
    ])
  })

  it('fetches desktop-config from the gateway with the Bearer session token and validates the response fields', async () => {
    const { calls, send } = recorder((url) => {
      if (url.includes('desktop-config')) return Response.json(CONFIG)
      return okReply(url, { rpcId: '' })
    })
    const backend = connect(send)
    const config = await backend.fetchDesktopConfig('session-token')
    const gatewayCall = calls.find(call => call.url.includes('desktop-config'))!
    expect(gatewayCall.url).toBe(`${GATEWAY}/api/auth/desktop-config`)
    expect(gatewayCall.init?.headers).toEqual({ authorization: 'Bearer session-token' })
    expect(config.version).toBe(1)
    expect(config.llm.defaultModel).toEqual({ route: 'tianjian', model: 'deepseek-v4-flash' })
  })

  it('rejects a malformed desktop-config response', async () => {
    const { send } = recorder((url) => {
      if (url.includes('desktop-config')) return Response.json({ version: 2 })
      return okReply(url, { rpcId: '' })
    })
    const backend = connect(send)
    await expect(backend.fetchDesktopConfig('t')).rejects.toThrow('invalid desktop-config')
  })

  it('reports a rejected gateway credential as a typed unauthorized error', async () => {
    for (const status of [401, 403]) {
      const { send } = recorder((url) => {
        if (url.includes('desktop-config')) return new Response(null, { status })
        return okReply(url, { rpcId: '' })
      })
      const backend = connect(send)
      const failure = await backend.fetchDesktopConfig('t').catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(TianjianConfigUnauthorizedError)
      expect((failure as TianjianConfigUnauthorizedError).status).toBe(status)
      expect((failure as Error).message).toContain(`desktop-config HTTP ${String(status)}`)
    }
  })

  it('reads the locale preference from the settings document', async () => {
    const { send } = recorder((url, request) => {
      if (url.endsWith('/api/settings/describe')) {
        return rpcResponse(request.rpcId, { namespaces: [{ ns: 'locale', value: { preference: 'zh-CN' } }, { ns: 'other', value: {} }] })
      }
      return okReply(url, request)
    })
    const backend = connect(send)
    await expect(backend.readLocalePreference()).resolves.toBe('zh-CN')
  })

  it('unsets the gateway token reference on sign-out', async () => {
    const { calls, send } = recorder((url, request) => okReply(url, request))
    const backend = connect(send)
    await backend.unsetGatewayToken()
    const unset = calls.find(call => call.url.endsWith('/api/credentials/unset'))!
    expect(unset.body).toMatchObject({
      type: 'client-request', method: 'credentials/unset',
      payload: { args: { ref: 'DSH_TIANJIAN_GATEWAY_TOKEN' } },
    })
    expect((unset.body as { rpcId: string }).rpcId).toMatch(/^[0-9a-f-]{36}$/u)
  })

  it('rejects a Host response that is not a matching RPC envelope', async () => {
    const { send } = recorder(() => Response.json({ type: 'server-response', rpcId: 'other', result: { ok: true } }))
    const backend = connect(send)
    await expect(backend.readLocalePreference()).rejects.toThrow('Web RPC failed')
  })
})

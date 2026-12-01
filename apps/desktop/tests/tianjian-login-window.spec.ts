/**
 * TianJian login window (spec #126): a sandboxed, preload-free window over the
 * gateway login page with a dedicated persistent partition.
 *
 * Behavior under test: window options, the official product-name title, the
 * load URL, destroy on load failure, the same-origin navigation guard, and the
 * partition cookie helpers.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-login-window
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const electron = vi.hoisted(() => ({
  create: vi.fn<(options: unknown) => unknown>(),
  loadURL: vi.fn<(url: string) => Promise<void>>(),
  partitionSession: { cookies: { get: vi.fn(), remove: vi.fn() } },
}))

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(function BrowserWindowCtor(options: unknown) {
    return electron.create(options)
  }),
  session: { fromPartition: vi.fn(() => electron.partitionSession) },
}))

const { openTianjianLoginWindow, readTianjianSessionToken, clearTianjianSessionToken, tianjianLoginWindowOptions } = await import('../src/tianjian-login-window.ts')

/** One registered Electron listener; the arguments are untyped fakes. */
type Listener = (...args: unknown[]) => void

function createWindow() {
  return {
    webContents: {
      setWindowOpenHandler: vi.fn<(handler: () => { action: string }) => void>(),
      on: vi.fn<(event: string, listener: Listener) => void>(),
    },
    on: vi.fn<(event: string, listener: Listener) => void>(),
    loadURL: electron.loadURL,
    isDestroyed: vi.fn(() => false),
    show: vi.fn(),
    destroy: vi.fn(),
  }
}

let window: ReturnType<typeof createWindow>

beforeEach(() => {
  electron.create.mockReset()
  electron.loadURL.mockReset().mockResolvedValue(undefined)
  electron.partitionSession.cookies.get.mockReset().mockResolvedValue([])
  electron.partitionSession.cookies.remove.mockReset().mockResolvedValue(undefined)
  window = createWindow()
  electron.create.mockReturnValue(window)
})

const LOCALE = { messages: { aboutProduct: 'DeepSeek Harness' } } as never
const ORIGIN = 'http://gateway.internal.test:8080'

describe('tianjianLoginWindowOptions', () => {
  it('uses the dedicated persistent partition with no preload and full sandboxing', () => {
    const options = tianjianLoginWindowOptions(LOCALE, 'win32')
    expect(options).toMatchObject({
      width: 600,
      height: 700,
      show: false,
      title: 'DeepSeek Harness',
      webPreferences: {
        partition: 'persist:tianjian-gateway',
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    })
    expect(options.webPreferences?.preload).toBeUndefined()
  })

  it('keeps the platform chrome of the window it replaces', () => {
    expect(tianjianLoginWindowOptions(LOCALE, 'win32').titleBarOverlay).toMatchObject({ height: 42 })
    expect(tianjianLoginWindowOptions(LOCALE, 'darwin').vibrancy).toBe('menu')
    expect(tianjianLoginWindowOptions(LOCALE, 'linux').backgroundColor).toBe('#FFFFFF')
  })
})

describe('openTianjianLoginWindow', () => {
  it('loads the gateway login page and shows the window', async () => {
    const opened = await openTianjianLoginWindow(ORIGIN, LOCALE)
    expect(opened).toBe(window)
    expect(electron.loadURL).toHaveBeenCalledWith(`${ORIGIN}/login`)
    expect(window.show).toHaveBeenCalledOnce()
    expect(window.webContents.setWindowOpenHandler.mock.calls[0]![0]()).toEqual({ action: 'deny' })
  })

  it('destroys the window when the login page fails to load', async () => {
    electron.loadURL.mockRejectedValue(new Error('ERR_CONNECTION_REFUSED'))
    await expect(openTianjianLoginWindow(ORIGIN, LOCALE)).rejects.toThrow('ERR_CONNECTION_REFUSED')
    expect(window.destroy).toHaveBeenCalledOnce()
    expect(window.show).not.toHaveBeenCalled()
  })

  it('keeps the official product-name window title when the login page sets its own', async () => {
    await openTianjianLoginWindow(ORIGIN, LOCALE)
    const registration = window.on.mock.calls.find(([name]) => name === 'page-title-updated')
    expect(registration).toBeDefined()
    const event = { preventDefault: vi.fn() }
    registration![1](event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })

  it('blocks navigation away from the gateway origin', async () => {
    await openTianjianLoginWindow(ORIGIN, LOCALE)
    const registration = window.webContents.on.mock.calls.find(([name]) => name === 'will-navigate')
    expect(registration).toBeDefined()
    const handler = registration![1]
    const internal = { preventDefault: vi.fn() }
    handler(internal, `${ORIGIN}/portal`)
    expect(internal.preventDefault).not.toHaveBeenCalled()
    const external = { preventDefault: vi.fn() }
    handler(external, 'https://evil.example/login')
    expect(external.preventDefault).toHaveBeenCalledOnce()
  })

  it('blocks a redirect away from the gateway origin', async () => {
    await openTianjianLoginWindow(ORIGIN, LOCALE)
    const registration = window.webContents.on.mock.calls.find(([name]) => name === 'will-redirect')
    expect(registration).toBeDefined()
    const handler = registration![1]
    const internal = { preventDefault: vi.fn() }
    handler(internal, `${ORIGIN}/portal`)
    expect(internal.preventDefault).not.toHaveBeenCalled()
    const external = { preventDefault: vi.fn() }
    handler(external, 'https://evil.example/login')
    expect(external.preventDefault).toHaveBeenCalledOnce()
  })
})

describe('session-token cookie helpers', () => {
  it('reads and clears the tj_session cookie in the login partition', async () => {
    electron.partitionSession.cookies.get.mockResolvedValue([{ value: ' token-1 ' }])
    await expect(readTianjianSessionToken(ORIGIN, electron.partitionSession as never)).resolves.toBe('token-1')
    expect(electron.partitionSession.cookies.get).toHaveBeenCalledWith({ url: ORIGIN, name: 'tj_session' })
    await readTianjianSessionToken(ORIGIN)
    expect(electron.partitionSession.cookies.get).toHaveBeenCalledTimes(2)
    await clearTianjianSessionToken(ORIGIN, electron.partitionSession as never)
    expect(electron.partitionSession.cookies.remove).toHaveBeenCalledWith(ORIGIN, 'tj_session')
  })

  it('treats a missing or empty cookie as no session', async () => {
    electron.partitionSession.cookies.get.mockResolvedValue([])
    await expect(readTianjianSessionToken(ORIGIN, electron.partitionSession as never)).resolves.toBeUndefined()
  })
})

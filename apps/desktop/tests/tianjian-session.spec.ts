/**
 * TianJian session controller (spec #126): login-window lifecycle + session
 * probing. Electron is fully injected; fake timers drive the poll loop.
 *
 * Behavior under test: cold start (valid/invalid/unreachable/missing session),
 * login-window polling (success, config failure keeps the login window and
 * retries), window-close/dispose semantics for in-flight handoffs, and sign-out.
 * The HTTP probe mapping (200/401/403/5xx/transport) is pinned separately.
 *
 * Failure semantics differ by entry (spec #126 review): a **first-login**
 * handoff failure stays on the login window and retries, while a **cold-start**
 * replay failure logs and still enters the workspace offline (#108). The
 * `#131` "no workspace on any failure" wording covers the first login only.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-session
 */

/* oxlint-disable typescript/unbound-method -- injected dependencies are plain callbacks, not methods bound to a receiver */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TianjianSessionController,
  probeTianjianSession,
  type TianjianLoginWindow,
  type TianjianSessionDeps,
} from '../src/tianjian-session.ts'

interface FakeLoginWindow extends TianjianLoginWindow {
  isDestroyed(): boolean
  onClosed(listener: () => void): void
  close(): void
  /** Invoke the registered closed listener (as the real window would). */
  emitClosed(): void
}

function makeWindow(): FakeLoginWindow {
  let closedListener: (() => void) | undefined
  return {
    isDestroyed: vi.fn(() => false),
    onClosed: vi.fn((listener: () => void) => { closedListener = listener }),
    close: vi.fn(() => { closedListener?.() }),
    emitClosed(): void { closedListener?.() },
  }
}

interface FakeDeps extends TianjianSessionDeps {
  windows: FakeLoginWindow[]
  calls: string[]
}

function makeDeps(): FakeDeps {
  const windows: FakeLoginWindow[] = []
  const calls: string[] = []
  return {
    windows,
    calls,
    readCookie: vi.fn(async () => undefined),
    clearCookie: vi.fn(async () => { calls.push('clearCookie') }),
    probe: vi.fn(async () => 'valid' as const),
    prepare: vi.fn(async () => { calls.push('poll:prepare'); return 'applied' as const }),
    showLogin: vi.fn(async () => {
      calls.push('showLogin')
      const window = makeWindow()
      windows.push(window)
      return window
    }),
    closeLogin: vi.fn((window: FakeLoginWindow) => {
      calls.push('closeLogin')
      window.close()
    }),
    showLoginFailure: vi.fn(async () => 'exit' as const),
    enterWorkspace: vi.fn(async () => { calls.push('enterWorkspace') }),
    leaveWorkspace: vi.fn(async () => { calls.push('leaveWorkspace') }),
    unsetCredential: vi.fn(async () => { calls.push('unsetCredential') }),
    exit: vi.fn(() => { calls.push('exit') }),
    log: vi.fn(),
    pollIntervalMs: 10,
  }
}

let deps: FakeDeps
let controller: TianjianSessionController

beforeEach(() => {
  vi.useFakeTimers()
  deps = makeDeps()
  controller = new TianjianSessionController(deps)
})

afterEach(() => {
  controller.dispose()
  vi.useRealTimers()
})

describe('cold start', () => {
  it('no cookie → opens the login window (and starts polling)', async () => {
    const outcome = await controller.start()
    expect(outcome).toBe('login')
    expect(deps.calls).toEqual(['showLogin'])
    expect(deps.windows).toHaveLength(1)
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
  })

  it('valid cookie → replays the configuration before entering the workspace', async () => {
    deps.readCookie = vi.fn(async () => 'token-a')
    const outcome = await controller.start()
    expect(outcome).toBe('workspace')
    expect(deps.calls).toEqual(['poll:prepare', 'enterWorkspace'])
    expect(vi.mocked(deps.showLogin)).not.toHaveBeenCalled()
  })

  it('invalid cookie (401) → clears the cookie and opens the login window', async () => {
    deps.readCookie = vi.fn(async () => 'expired')
    deps.probe = vi.fn(async () => 'invalid' as const)
    const outcome = await controller.start()
    expect(outcome).toBe('login')
    expect(deps.calls).toEqual(['clearCookie', 'showLogin'])
  })

  it('desktop-config 401 on the cold-start replay → clears the cookie and opens the login window', async () => {
    // A session can expire between the probe and the config read. The stale
    // `tj_session` must not survive into the next poll, and the workspace never opens.
    deps.readCookie = vi.fn(async () => 'expired-between-probe-and-config')
    deps.prepare = vi.fn(async () => { deps.calls.push('prepare'); return 'unauthorized' as const })
    const outcome = await controller.start()
    expect(outcome).toBe('login')
    expect(deps.calls).toEqual(['prepare', 'clearCookie', 'showLogin'])
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
  })

  it('unreachable gateway → enters the workspace without writing any configuration', async () => {
    deps.readCookie = vi.fn(async () => 'token-b')
    deps.probe = vi.fn(async () => 'unreachable' as const)
    const outcome = await controller.start()
    expect(outcome).toBe('workspace')
    expect(deps.calls).toEqual(['enterWorkspace'])
    expect(vi.mocked(deps.prepare)).not.toHaveBeenCalled()
  })

  it('startup replay failure → logs and still enters the workspace offline', async () => {
    deps.readCookie = vi.fn(async () => 'token-c')
    deps.prepare = vi.fn(async () => { throw new Error('host RPC failed') })
    const outcome = await controller.start()
    expect(outcome).toBe('workspace')
    expect(vi.mocked(deps.enterWorkspace)).toHaveBeenCalledOnce()
    // #108: a cold start with an effective session never falls back to a login
    // window when the replay fails; local work continues on the last config.
    expect(vi.mocked(deps.showLogin)).not.toHaveBeenCalled()
    expect(vi.mocked(deps.log)).toHaveBeenCalledWith(expect.stringContaining('startup config push failed'))
  })
})

describe('login-window polling', () => {
  it('cookie appears → probe valid → prepare → enter workspace → close login', async () => {
    let reads = 0
    deps.readCookie = vi.fn(async () => {
      reads += 1
      return reads === 1 ? undefined : 'token-d'
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(20)
    // The workspace entry must precede the close: the shell's window-closed
    // handler treats a close before `enteredWorkspace` as a user cancel
    // (`app.quit()` / drop the main window).
    expect(deps.calls).toEqual(['showLogin', 'poll:prepare', 'enterWorkspace', 'closeLogin'])
    expect(vi.mocked(deps.probe)).toHaveBeenCalledWith('token-d')
    expect(deps.windows[0]!.close).toHaveBeenCalledOnce()
  })

  it('does not close the login window a second time when the workspace entry closed it', async () => {
    let reads = 0
    deps.readCookie = vi.fn(async () => {
      reads += 1
      return reads === 1 ? undefined : 'token-d2'
    })
    deps.enterWorkspace = vi.fn(async () => {
      deps.calls.push('enterWorkspace')
      // The shell's enterWorkspace closes the login window itself.
      deps.windows[0]!.emitClosed()
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(20)
    expect(deps.calls).toEqual(['showLogin', 'poll:prepare', 'enterWorkspace'])
    expect(vi.mocked(deps.closeLogin)).not.toHaveBeenCalled()
  })

  it('user closes the login window during the handoff → no workspace entry, no close of the destroyed window', async () => {
    const handoff = Promise.withResolvers<undefined>()
    let reads = 0
    deps.readCookie = vi.fn(async () => {
      reads += 1
      return reads === 2 ? 'token-g' : undefined
    })
    deps.prepare = vi.fn(async () => {
      deps.calls.push('poll:prepare')
      await handoff.promise
      return 'applied' as const
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(5)
    expect(deps.calls).toEqual(['showLogin', 'poll:prepare'])
    deps.windows[0]!.emitClosed()
    handoff.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    // The handoff result is discarded: the controller neither enters the
    // workspace nor calls `closeLogin` on the window the user closed.
    expect(deps.calls).toEqual(['showLogin', 'poll:prepare'])
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
    expect(vi.mocked(deps.closeLogin)).not.toHaveBeenCalled()
  })

  it('a stale handoff never acts on a replacement login window', async () => {
    const handoff = Promise.withResolvers<undefined>()
    let reads = 0
    deps.readCookie = vi.fn(async () => {
      reads += 1
      return reads === 2 ? 'token-generation' : undefined
    })
    deps.prepare = vi.fn(async () => {
      deps.calls.push('poll:prepare')
      await handoff.promise
      return 'applied' as const
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(5)
    deps.windows[0]!.emitClosed()
    // A new login window opens while the old handoff is still in flight.
    await controller.showLogin()
    handoff.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
    expect(vi.mocked(deps.closeLogin)).not.toHaveBeenCalled()
    expect(deps.windows).toHaveLength(2)
  })

  it('dispose during the handoff stops the poll and never enters the workspace', async () => {
    const handoff = Promise.withResolvers<undefined>()
    let reads = 0
    deps.readCookie = vi.fn(async () => {
      reads += 1
      return reads === 2 ? 'token-h' : undefined
    })
    deps.prepare = vi.fn(async () => {
      deps.calls.push('poll:prepare')
      await handoff.promise
      return 'applied' as const
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(5)
    controller.dispose()
    handoff.resolve(undefined)
    await vi.advanceTimersByTimeAsync(50)
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
    expect(vi.mocked(deps.closeLogin)).not.toHaveBeenCalled()
    expect(deps.readCookie).toHaveBeenCalledTimes(2)
  })

  it('cookie appears but the gateway session is invalid → clears the cookie and keeps waiting', async () => {
    let reads = 0
    deps.readCookie = vi.fn(async () => {
      reads += 1
      return reads === 2 ? 'stale' : undefined
    })
    deps.probe = vi.fn(async () => 'invalid' as const)
    await controller.start()
    await vi.advanceTimersByTimeAsync(20)
    expect(deps.calls).toEqual(['showLogin', 'clearCookie'])
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
  })

  it('desktop-config 401 during the login handoff → clears the cookie and waits for a fresh login', async () => {
    // The login page wrote a token, but the gateway rejects it while reading the
    // config. The cookie is cleared so the next poll cannot replay the same token
    // and the user can sign in again; the workspace never opens.
    let token: string | undefined
    deps.readCookie = vi.fn(async () => token)
    deps.clearCookie = vi.fn(async () => {
      deps.calls.push('clearCookie')
      token = undefined
    })
    deps.prepare = vi.fn(async () => { deps.calls.push('prepare'); return 'unauthorized' as const })
    await controller.start()
    token = 'stale-token'
    await vi.advanceTimersByTimeAsync(30)
    expect(deps.calls).toEqual(['showLogin', 'prepare', 'clearCookie'])
    expect(vi.mocked(deps.prepare)).toHaveBeenCalledOnce()
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
    expect(deps.windows[0]!.isDestroyed()).toBe(false)
  })

  it('re-showing the login window keeps a single poll loop', async () => {
    // `showLogin` reuses the open window (for example a cancelled quit). The
    // schedulePoll call must replace the pending timer instead of stacking a
    // second loop that would double every cookie read.
    let reads = 0
    deps.readCookie = vi.fn(async () => { reads += 1; return undefined })
    await controller.start()
    await controller.showLogin()
    await vi.advanceTimersByTimeAsync(25)
    // One cold-start read plus polls at 0/10/20; a stacked loop would double them.
    expect(reads).toBe(4)
  })

  it('prepare fails → stays on the login window and retries the whole handoff', async () => {
    let reads = 0
    deps.readCookie = vi.fn(async () => {
      reads += 1
      return reads === 1 ? undefined : 'token-e'
    })
    let failures = 0
    deps.prepare = vi.fn(async () => {
      deps.calls.push('poll:prepare')
      failures += 1
      if (failures < 2) throw new Error('RPC failed')
      return 'applied' as const
    })
    await controller.start()
    // First poll: the handoff fails → the login window stays and a retry is scheduled.
    await vi.advanceTimersByTimeAsync(5)
    expect(deps.calls).toEqual(['showLogin', 'poll:prepare'])
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
    expect(vi.mocked(deps.log)).toHaveBeenCalledWith(expect.stringContaining('config push failed'))
    // Second poll (next interval): the handoff succeeds → workspace.
    await vi.advanceTimersByTimeAsync(10)
    expect(deps.calls).toEqual(['showLogin', 'poll:prepare', 'poll:prepare', 'enterWorkspace', 'closeLogin'])
    expect(vi.mocked(deps.enterWorkspace)).toHaveBeenCalledOnce()
  })

  it('user closes the login window → polling stops and no side effects run', async () => {
    await controller.start()
    const window = deps.windows[0]!
    window.emitClosed()
    deps.readCookie = vi.fn(async () => 'token-f')
    await vi.advanceTimersByTimeAsync(50)
    expect(deps.calls).toEqual(['showLogin'])
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
  })

  it('login window cannot load → failure prompt decides retry or exit', async () => {
    // First failure: the user picks Retry, and the retry attempt succeeds because
    // the (injected) showLogin succeeds from the second call on.
    const throwing = vi.fn(async () => { throw new Error('ERR_NAME_NOT_RESOLVED') })
    deps.showLogin = throwing
    deps.showLoginFailure = vi.fn(async () => {
      if (deps.showLogin === throwing) {
        deps.showLogin = vi.fn(async () => {
          const window = makeWindow()
          deps.windows.push(window)
          return window
        })
      }
      return 'retry' as const
    })
    const first = await controller.start()
    expect(first).toBe('login')
    expect(vi.mocked(deps.showLoginFailure)).toHaveBeenCalledOnce()
    expect(deps.windows).toHaveLength(1)
    // A continuing failure lets the user choose exit, which the shell turns into quit.
    deps.showLogin = vi.fn(async () => { throw new Error('ERR_NETWORK') })
    deps.showLoginFailure = vi.fn(async () => 'exit' as const)
    await controller.showLogin()
    expect(vi.mocked(deps.exit)).toHaveBeenCalledOnce()
  })
})

describe('sign out', () => {
  it('clears cookie + credential, hides the workspace, shows the login window', async () => {
    const outcome = await controller.signOut()
    expect(outcome).toBe('login')
    expect(deps.calls).toEqual(['clearCookie', 'unsetCredential', 'leaveWorkspace', 'showLogin'])
    expect(vi.mocked(deps.enterWorkspace)).not.toHaveBeenCalled()
  })
})

describe('probeTianjianSession', () => {
  const origin = 'http://gateway.internal.test:8080'

  it.each([
    [200, 'valid'],
    [401, 'invalid'],
    // 403 is an authorization verdict, not a transport outage: the credential
    // is unusable, so the login window must come back with a cleared cookie.
    [403, 'invalid'],
    // 5xx keeps the offline-usable semantics (gateway temporarily down).
    [500, 'unreachable'],
    [503, 'unreachable'],
  ] as const)('maps HTTP %i onto %s', async (status, outcome) => {
    const send = vi.fn(async () => new Response(null, { status }))
    await expect(probeTianjianSession(origin, 'token-a', send)).resolves.toBe(outcome)
  })

  it('maps a transport failure onto unreachable', async () => {
    const send = vi.fn(async () => { throw new Error('ECONNREFUSED') })
    await expect(probeTianjianSession(origin, 'token-a', send)).resolves.toBe('unreachable')
  })

  it('probes the gateway /api/auth/me route with the Bearer session token', async () => {
    const send = vi.fn(async (_input: string, _init?: RequestInit) => new Response(null, { status: 200 }))
    await probeTianjianSession(origin, 'token-a', send)
    expect(send).toHaveBeenCalledExactlyOnceWith(`${origin}/api/auth/me`, expect.objectContaining({
      headers: { authorization: 'Bearer token-a' },
    }))
  })
})

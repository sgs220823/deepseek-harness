/**
 * TianJian session controller (spec #126): login-window lifecycle + session
 * probing + configuration push. All side effects go through injected
 * dependencies, so main-process unit tests can pin the state machine.
 *
 * State machine:
 * - {@link start} (cold start): existing partition token -> `probe`:
 *   - `valid` -> replay the configuration (failure is logged only, local work is
 *     not blocked) -> enter the workspace; a `401`/`403` from `desktop-config`
 *     itself (`prepare` answers `unauthorized`) clears the cookie and shows the
 *     login window instead;
 *   - `invalid` -> clear the cookie -> show the login window;
 *   - `unreachable` -> **no config writes**, enter the workspace (offline usable);
 *   no token -> show the login window.
 * - login-window polling: token appears -> `probe`:
 *   - `valid` -> push the configuration (all three steps) -> enter the
 *     workspace -> close the login window (in that order: the shell's
 *     window-closed handler must see the workspace entry, or a successful
 *     programmatic close would be treated as a user cancel);
 *   - push failure -> **stay on the login window and retry** (the next poll reruns
 *     the whole handoff; no workspace);
 *   - `unauthorized` (`desktop-config` 401/403) -> clear the cookie and keep
 *     waiting so a fresh login can replace the rejected token;
 *   - `invalid` -> clear the cookie and keep waiting (the login page can retry).
 *   A handoff whose result arrives after the user closed the login window, after
 *   a replacement window opened, or after {@link dispose} is discarded: no
 *   workspace entry and no close of an already-closed window.
 * - {@link signOut}: clear cookie + unset the token reference -> hide the
 *   workspace -> show the login window (instance stays alive, pushed providers
 *   stay untouched).
 * - the user closes the login window: polling stops and the shell applies its
 *   existing platform semantics (Windows quits, macOS drops the main window); the
 *   controller produces no further side effects.
 *
 * Failure semantics are entry-specific (spec #126 review): a cold-start replay
 * failure only logs (`#108`: the local workspace stays usable), while a
 * first-login handoff failure never opens the workspace (`#131` contract).
 * An unreachable gateway performs no configuration write at all; a replay whose
 * RPCs fail after the first step may leave earlier writes behind, and the next
 * start replays the whole configuration over them (no rollback, no transaction).
 * @module @deepseek-ai/dsh-desktop/tianjian-session
 */

/** Session probe outcome (`unreachable` = the gateway is temporarily down, not a credential problem). */
export type SessionProbeResult = 'valid' | 'invalid' | 'unreachable'

/** Minimal login-window handle (subset of Electron's BrowserWindow). */
export interface TianjianLoginWindow {
  isDestroyed(): boolean
  onClosed(listener: () => void): void
  close(): void
}

/** Controller dependencies (production = main.ts wiring; tests = fakes). */
export interface TianjianSessionDeps {
  /** Read the `tj_session` cookie from the login partition. */
  readCookie(): Promise<string | undefined>
  /** Clear the `tj_session` cookie from the login partition. */
  clearCookie(): Promise<void>
  /** Probe the session (Bearer `/api/auth/me` semantics): 200 / 401 / unreachable. */
  probe(token: string): Promise<SessionProbeResult>
  /**
   * Fetch desktop-config and push it in contract order.
   * @param token - the `tj_session` value.
   * @returns `applied` when the configuration landed, `unauthorized` when the
   *   gateway rejected the token itself (401/403) and the session must be cleared.
   * @throws on any other failure (the entry-specific failure semantics apply).
   */
  prepare(token: string): Promise<'applied' | 'unauthorized'>
  /** Clear a cached account identity (the session is gone; the next login repopulates it). */
  clearSessionIdentity?(): void
  /** Show the gateway login window (resolves when loaded; undefined when it cannot be shown, e.g. quitting). */
  showLogin(): Promise<TianjianLoginWindow | undefined>
  /** Close the login window. */
  closeLogin(window: TianjianLoginWindow): void
  /** Retry entry when the login window cannot load (native prompt). */
  showLoginFailure(error: unknown): Promise<'retry' | 'exit'>
  /** Enter the workspace (show the main window). */
  enterWorkspace(): Promise<void>
  /** Hide the workspace (sign-out; the instance is not stopped). */
  leaveWorkspace(): Promise<void>
  /** Unset the local credential reference (sign-out). */
  unsetCredential(): Promise<void>
  /** Quit the application (user cancels the first login). */
  exit(): void
  /** Diagnostic log (never contains the token). */
  log?(message: string): void
  /** Login-window poll interval (ms), default 500. */
  pollIntervalMs?: number
}

/** Where a cold start / sign-out lands. */
export type SessionStartResult = 'workspace' | 'login' | 'exited'

/** TianJian session controller. */
export class TianjianSessionController {
  private readonly deps: TianjianSessionDeps
  private readonly pollIntervalMs: number
  private loginWindow: TianjianLoginWindow | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private windowClosed = false
  private disposed = false

  /**
   * @param deps - side effects owned by the shell (window, cookie store, Host RPC).
   */
  constructor(deps: TianjianSessionDeps) {
    this.deps = deps
    this.pollIntervalMs = deps.pollIntervalMs ?? 500
  }

  /**
   * Cold-start entry: existing token -> probe/replay then workspace; otherwise show the login window.
   * @returns the landing spot (workspace / login window / exited).
   */
  async start(): Promise<SessionStartResult> {
    const token = await this.deps.readCookie().catch((error: unknown) => {
      this.deps.log?.(`reading the session cookie failed: ${messageOf(error)}`)
      return undefined
    })
    if (token === undefined) return await this.openLogin()
    const probe = await this.deps.probe(token)
    if (probe === 'unreachable') {
      // The gateway is temporarily down: no config writes, straight to the workspace (offline work).
      await this.deps.enterWorkspace()
      return 'workspace'
    }
    if (probe === 'invalid') {
      // The session is already unusable; a failed clear must not block re-login.
      await this.deps.clearCookie().catch(() => undefined)
      this.deps.clearSessionIdentity?.()
      return await this.openLogin()
    }
    try {
      const outcome = await this.deps.prepare(token)
      if (outcome === 'unauthorized') {
        // The token expired between the probe and the config read: clear it so
        // the login page starts a fresh session instead of reusing a dead one.
        await this.deps.clearCookie().catch(() => undefined)
        this.deps.clearSessionIdentity?.()
        return await this.openLogin()
      }
    } catch (error) {
      // A startup replay failure must not block local work; the next start replays again.
      this.deps.log?.(`startup config push failed: ${messageOf(error)}`)
    }
    await this.deps.enterWorkspace()
    return 'workspace'
  }

  /**
   * Sign out: clear cookie + unset the credential reference -> hide the workspace -> show the login window.
   * The local instance is not stopped and pushed providers are not changed (the next sign-in overwrites them).
   * @returns the landing spot (login window / exited).
   */
  async signOut(): Promise<SessionStartResult> {
    await this.deps.clearCookie().catch((error: unknown) => {
      this.deps.log?.(`clearing the session cookie failed: ${messageOf(error)}`)
    })
    await this.deps.unsetCredential().catch((error: unknown) => {
      this.deps.log?.(`unsetting the credential reference failed: ${messageOf(error)}`)
    })
    await this.deps.leaveWorkspace()
    return await this.openLogin()
  }

  /**
   * Show the login window proactively (e.g. a cancelled quit returns to the login page).
   * @returns the landing spot (login window / exited).
   */
  async showLogin(): Promise<SessionStartResult> {
    return await this.openLogin()
  }

  /**
   * Stop polling (host teardown / window destruction; idempotent).
   */
  dispose(): void {
    this.disposed = true
    this.stopPolling()
  }

  /** Open the login window and start polling. */
  private async openLogin(): Promise<SessionStartResult> {
    if (this.disposed) return 'login'
    // A sign-out or a repeated showLogin can arrive while a poll loop is still
    // pending; replace it instead of stacking a second loop on the same window.
    this.stopPolling()
    let window: TianjianLoginWindow | undefined
    try {
      window = await this.deps.showLogin()
    } catch (error) {
      const action = await this.deps.showLoginFailure(error)
      if (action === 'retry') return await this.openLogin()
      this.deps.exit()
      return 'exited'
    }
    // oxlint-disable-next-line typescript/no-unnecessary-condition -- showLogin may resolve undefined while quitting.
    if (window === undefined || this.disposed) return 'login'
    this.loginWindow = window
    this.windowClosed = false
    window.onClosed(() => {
      this.windowClosed = true
      this.stopPolling()
      if (this.loginWindow === window) this.loginWindow = undefined
    })
    this.schedulePoll(0)
    return 'login'
  }

  /** Schedule the next cookie poll (nothing is scheduled once the window closed or the controller is disposed). */
  private schedulePoll(delayMs: number): void {
    if (this.disposed || this.windowClosed) return
    this.timer = setTimeout(() => { void this.poll() }, delayMs)
  }

  /** Stop polling (the login window itself is owned by the shell). */
  private stopPolling(): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** One poll: token appears -> probe -> push config -> enter the workspace -> close the login window. */
  private async poll(): Promise<void> {
    this.timer = undefined
    if (this.disposed || this.windowClosed) return
    const window = this.loginWindow
    if (window === undefined || window.isDestroyed()) {
      this.stopPolling()
      return
    }
    const token = await this.deps.readCookie().catch(() => undefined)
    if (this.stale(window)) return
    if (token !== undefined) {
      const probe = await this.deps.probe(token)
      if (this.stale(window)) return
      if (probe === 'valid') {
        let outcome: 'applied' | 'unauthorized'
        try {
          outcome = await this.deps.prepare(token)
        } catch (error) {
          // First-login handoff failure: stay on the login window and retry (the
          // next poll reruns the whole handoff; never enter the workspace).
          if (!this.stale(window)) {
            this.deps.log?.(`config push failed, staying on the login window: ${messageOf(error)}`)
            this.schedulePoll(this.pollIntervalMs)
          }
          return
        }
        if (outcome === 'unauthorized') {
          // The gateway rejected the token itself (401/403). Clear it so the next
          // poll cannot replay it; the login page can write a fresh session.
          if (!this.stale(window)) {
            await this.deps.clearCookie().catch(() => undefined)
            this.deps.clearSessionIdentity?.()
            this.schedulePoll(this.pollIntervalMs)
          }
          return
        }
        // The user may have closed this window (or a replacement replaced it)
        // while the configuration was in flight; discard the completed handoff.
        if (this.stale(window)) return
        this.stopPolling()
        // Enter before closing: the shell's window-closed handler treats a close
        // before `enteredWorkspace` as a user cancel (quit / drop the main window).
        try {
          await this.deps.enterWorkspace()
        } catch (error) {
          // The login window is still visible; retry the handoff on the next poll.
          if (!this.stale(window)) {
            this.deps.log?.(`entering the workspace failed: ${messageOf(error)}`)
            this.schedulePoll(this.pollIntervalMs)
          }
          return
        }
        // `enterWorkspace` closes the login window itself in production; the
        // window's closed listener then flags it. Only close a surviving window.
        if (this.owns(window)) this.deps.closeLogin(window)
        this.loginWindow = undefined
        return
      }
      if (probe === 'invalid') {
        await this.deps.clearCookie().catch(() => undefined) // Stale session; keep waiting for a fresh login.
        this.deps.clearSessionIdentity?.()
      }
    }
    if (!this.stale(window)) this.schedulePoll(this.pollIntervalMs)
  }

  /**
   * Whether a poll result is obsolete: disposed, its login window closed, or a
   * replacement window took over (generation change).
   * @param window - the login window captured when the poll started.
   */
  private stale(window: TianjianLoginWindow): boolean {
    return !this.owns(window)
  }

  /**
   * Whether this controller still owns a usable login window.
   * @param window - the login window captured when the poll started.
   */
  private owns(window: TianjianLoginWindow): boolean {
    return !this.disposed && !this.windowClosed && this.loginWindow === window && !window.isDestroyed()
  }
}

/** Error message (logs never contain the token; callers pass the error object only). */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Probe a gateway session with its Bearer token.
 * @param gatewayOrigin - build-time gateway origin.
 * @param token - the `tj_session` value.
 * @param send - HTTP client (Electron `net.fetch` in production; tests inject).
 * @returns `valid` on 200, `invalid` on 401/403 (credential verdicts), and
 *   `unreachable` for server errors (5xx: keep the offline-usable semantics) or
 *   transport failures.
 */
export async function probeTianjianSession(
  gatewayOrigin: string,
  token: string,
  send: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<SessionProbeResult> {
  try {
    const response = await send(`${gatewayOrigin}/api/auth/me`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (response.ok) return 'valid'
    // 401 expired and 403 revoked/forbidden are both unusable credentials: clear
    // the cookie and return to the login page instead of entering the workspace.
    return response.status === 401 || response.status === 403 ? 'invalid' : 'unreachable'
  } catch {
    return 'unreachable'
  }
}

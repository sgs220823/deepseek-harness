/**
 * Desktop account bridge (spec #126, ticket #132): the workbench account menu in
 * the shared `tianjian-web` plugin needs the signed-in identity the shell already
 * fetched with `desktop-config`, and the sign-out effect the application menu
 * owns. Both cross the renderer boundary as one narrow preload API; the browser
 * half of the plugin detects it and uses it instead of the gateway's same-origin
 * HTTP endpoints. The profile seeding inserts that plugin's `src/host.ts`.
 *
 * The last identity is also cached next to the user data so an offline cold start
 * (gateway unreachable) still renders the account menu with the last known
 * account. The cache holds identity fields only: never the session token, a
 * cookie, or any credential.
 * @module @deepseek-ai/dsh-desktop/tianjian-account
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Gateway roles the account menu can render. */
export const TIANJIAN_ROLES = ['super-admin', 'org-admin', 'user'] as const

/** Gateway role the account menu can render. */
export type TianjianAccountRole = typeof TIANJIAN_ROLES[number]

/**
 * Whether a value is a gateway role this product renders.
 * @param value - a value from parsed JSON or an RPC payload.
 * @returns true only for one of {@link TIANJIAN_ROLES}.
 */
export function isTianjianAccountRole(value: unknown): value is TianjianAccountRole {
  return typeof value === 'string' && (TIANJIAN_ROLES as readonly string[]).includes(value)
}

/** Signed-in identity rendered by the workbench account menu. */
export interface TianjianAccountInfo {
  /** Gateway login name (fallback when no display name is set). */
  readonly username: string
  /** Gateway display name; null when unset. */
  readonly displayName: string | null
  /** Gateway role id. */
  readonly role: TianjianAccountRole
}

/** Bridge installed as `window.__DSH_TIANJIAN_ACCOUNT__` on the application document. */
export interface TianjianAccountBridge {
  /**
   * Read the identity from the last successful `desktop-config` push.
   * @returns the signed-in identity, or null before sign-in / after sign-out.
   */
  read(): Promise<TianjianAccountInfo | null>
  /**
   * Sign out with the application-menu effect: clear the session cookie, unset the
   * credential reference, hide the workspace, and show the gateway login window.
   * @returns resolves once the shell handed the session over to the login window.
   */
  signOut(): Promise<void>
}

/** Identity cache file inside the Electron user-data directory. */
export const TIANJIAN_ACCOUNT_CACHE_FILE = 'tianjian-account.json'

/** Validate the cached identity fields (unknown files are ignored, not trusted). */
function parseAccount(value: unknown): TianjianAccountInfo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const candidate = value as Record<string, unknown>
  if (typeof candidate.username !== 'string' || candidate.username === '') return undefined
  if (candidate.displayName !== null && typeof candidate.displayName !== 'string') return undefined
  if (!isTianjianAccountRole(candidate.role)) return undefined
  return {
    username: candidate.username,
    displayName: candidate.displayName,
    role: candidate.role,
  }
}

/**
 * Read the last rendered identity (offline cold start).
 * @param userDataDir - Electron user-data directory.
 * @returns the cached identity, or undefined when absent/unreadable/malformed.
 */
export function readCachedTianjianAccount(userDataDir: string): TianjianAccountInfo | undefined {
  try {
    return parseAccount(JSON.parse(readFileSync(join(userDataDir, TIANJIAN_ACCOUNT_CACHE_FILE), 'utf8')))
  } catch {
    return undefined
  }
}

/**
 * Persist the identity of the last successful configuration push.
 * @param userDataDir - Electron user-data directory.
 * @param account - the identity from `desktop-config.account`.
 */
export function writeCachedTianjianAccount(userDataDir: string, account: TianjianAccountInfo): void {
  writeFileSync(join(userDataDir, TIANJIAN_ACCOUNT_CACHE_FILE), `${JSON.stringify(account)}\n`, { mode: 0o600 })
}

/**
 * Drop the cached identity (sign-out / rejected session).
 * @param userDataDir - Electron user-data directory.
 */
export function clearCachedTianjianAccount(userDataDir: string): void {
  rmSync(join(userDataDir, TIANJIAN_ACCOUNT_CACHE_FILE), { force: true })
}

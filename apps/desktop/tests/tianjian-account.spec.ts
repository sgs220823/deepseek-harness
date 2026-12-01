/**
 * TianJian account bridge (spec #126, ticket #132): the shell caches the last
 * `desktop-config.account` identity so an offline cold start still renders the
 * workbench account menu. Only non-sensitive identity fields are persisted.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-account
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  TIANJIAN_ACCOUNT_CACHE_FILE,
  clearCachedTianjianAccount,
  readCachedTianjianAccount,
  writeCachedTianjianAccount,
} from '../src/tianjian-account.ts'

function withDirectory(action: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), 'tianjian-account-'))
  try {
    action(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('cached account identity', () => {
  it('round-trips the identity and persists no session token', () => {
    withDirectory((directory) => {
      const account = { username: 'minjing001', displayName: '张警官', role: 'org-admin' } as const
      writeCachedTianjianAccount(directory, account)
      expect(readCachedTianjianAccount(directory)).toEqual(account)
      const contents = readFileSync(join(directory, TIANJIAN_ACCOUNT_CACHE_FILE), 'utf8')
      expect(contents).not.toMatch(/token|session|cookie/iu)
    })
  })

  it('returns undefined when the cache is missing or malformed', () => {
    withDirectory((directory) => {
      expect(readCachedTianjianAccount(directory)).toBeUndefined()
      writeFileSync(join(directory, TIANJIAN_ACCOUNT_CACHE_FILE), '{broken')
      expect(readCachedTianjianAccount(directory)).toBeUndefined()
      writeFileSync(join(directory, TIANJIAN_ACCOUNT_CACHE_FILE), JSON.stringify({ username: 'x', role: 'admin' }))
      expect(readCachedTianjianAccount(directory)).toBeUndefined()
    })
  })

  it('clears the cached identity on sign-out', () => {
    withDirectory((directory) => {
      writeCachedTianjianAccount(directory, { username: 'minjing001', displayName: null, role: 'user' })
      clearCachedTianjianAccount(directory)
      expect(readCachedTianjianAccount(directory)).toBeUndefined()
      // Clearing an absent cache is a no-op.
      expect(() => { clearCachedTianjianAccount(directory) }).not.toThrow()
    })
  })
})

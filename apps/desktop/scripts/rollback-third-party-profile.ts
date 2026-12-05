/**
 * Restore the previous third-party plugin layer kept by a profile presetting
 * (#145). The desktop application must be quit: the command touches the same
 * profile the running application owns and does not take its process lock.
 *
 * Usage: `pnpm --dir apps/desktop run rollback:third-party-profile [-- --profile <dir>]`
 * @module @deepseek-ai/dsh-desktop/scripts/rollback-third-party-profile
 */

import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { resolveDesktopPaths } from '../src/paths.ts'
import { restoreThirdPartyProfileBackup } from '../src/tianjian-third-party-profile.ts'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function main(): void {
  const { values } = parseArgs({ options: { profile: { type: 'string' } } })
  const requested = values.profile?.trim()
  if (requested !== undefined && requested !== '' && !isAbsolute(requested)) {
    throw new Error('rollback-third-party-profile: --profile must be an absolute directory')
  }
  const profile = requested === undefined || requested === '' ? resolveDesktopPaths().profile : resolve(requested)
  if (!existsSync(profile) || !statSync(profile).isDirectory()) {
    throw new Error(`rollback-third-party-profile: profile directory does not exist: ${profile}`)
  }
  const stamp = restoreThirdPartyProfileBackup(profile, (message) => { console.log(message) })
  console.log(`rollback-third-party-profile: restored third-party profile ${stamp.revision} in ${profile}`)
}

try {
  main()
} catch (error) {
  console.error(`rollback-third-party-profile: ${messageOf(error)}`)
  process.exitCode = 1
}

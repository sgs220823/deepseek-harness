/**
 * TianJian packaging gate (spec #126, ticket #131): the gateway origin is baked
 * into the main bundle, so a missing or non-origin `DSH_TIANJIAN_GATEWAY_URL`
 * must abort `--check` and the packaging configuration stage before any build.
 * @module @deepseek-ai/dsh-desktop/tests/package-target-tianjian
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { TIANJIAN_THIRD_PARTY_MANIFEST_FIXTURE, TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE } from './fixtures/tianjian-third-party-release.ts'

const state = vi.hoisted(() => ({ environment: {} as NodeJS.ProcessEnv, root: '', directory: '' }))
vi.mock('../scripts/desktop-package-environment.mjs', async (importOriginal) => {
  const original = await importOriginal<typeof import('../scripts/desktop-package-environment.mjs')>()
  return {
    ...original,
    loadDesktopPackageEnvironment: () => state.environment,
    resolveTianjianWebPluginDir: () => 'C:\\fixture\\tianjian-web',
    validateDesktopPackageEnvironment: () => {},
  }
})
vi.mock('../scripts/desktop-toolchain-preflight.ts', () => ({ requireDesktopToolchain: async () => {} }))
vi.mock('../scripts/packaging-run.mjs', async (importOriginal) => {
  const original = await importOriginal<typeof import('../scripts/packaging-run.mjs')>()
  return { ...original, createPackagingRun: (...args: Parameters<typeof original.createPackagingRun>) => {
    const run = original.createPackagingRun(state.root, args[1], args[2])
    state.directory = run.directory
    return run
  } }
})

interface Scenario {
  readonly environment: NodeJS.ProcessEnv
  readonly check: boolean
  readonly error: RegExp
}

const SCENARIOS: readonly Scenario[] = [
  { environment: {}, check: true, error: /DSH_TIANJIAN_GATEWAY_URL is required/u },
  { environment: { DSH_TIANJIAN_GATEWAY_URL: 'not a url' }, check: true, error: /not a valid URL/u },
  {
    // Ticket #145: a Windows package must name the platform plugin manifest that
    // generates the shipped template — the check fails before any build starts.
    environment: { DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal:8080' },
    check: true, error: /DSH_TIANJIAN_THIRD_PARTY_PLUGINS_LOCK is required/u,
  },
  {
    // A prebuilt template is verified against the manifest before packaging; the
    // static packaging fixture does not come from the platform manifest.
    environment: {
      DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal:8080',
      DSH_TIANJIAN_THIRD_PARTY_PLUGINS_LOCK: TIANJIAN_THIRD_PARTY_MANIFEST_FIXTURE,
      DSH_TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_DIR: TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE,
    },
    check: true, error: /prebuilt third-party profile template failed verification/u,
  },
  { environment: {}, check: false, error: /DSH_TIANJIAN_GATEWAY_URL is required/u },
  {
    environment: { DSH_TIANJIAN_GATEWAY_URL: 'http://user:secret@gateway.internal:8080' },
    check: false, error: /bare gateway origin/u,
  },
]

it.each(SCENARIOS)('aborts %j (check: $check) before packaging', async ({ environment, check, error }) => {
  state.root = await mkdtemp(join(tmpdir(), 'package-tianjian-'))
  state.environment = environment
  const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  const savedArch = Object.getOwnPropertyDescriptor(process, 'arch')!
  const savedArgv = process.argv
  const savedExit = process.exitCode
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    Object.defineProperty(process, 'platform', { ...savedPlatform, value: 'win32' })
    Object.defineProperty(process, 'arch', { ...savedArch, value: 'x64' })
    process.argv = [process.execPath, fileURLToPath(new URL('../scripts/package-target.ts', import.meta.url)),
      'win-x64', ...(check ? ['--check'] : [])]
    vi.resetModules()
    if (check) {
      // `--check` is a preflight: the failure escapes instead of starting a run.
      await expect(import('../scripts/package-target.ts')).rejects.toThrow(error)
      expect(state.directory).toBe('')
      return
    }
    await import('../scripts/package-target.ts')
    expect(process.exitCode).toBe(1)
    const events = await readFile(join(state.directory, 'events.jsonl'), 'utf8')
    expect(events).toContain(error.source.replaceAll('\\', ''))
    expect(JSON.parse(await readFile(join(state.directory, 'result.json'), 'utf8'))).toMatchObject({
      success: false,
      stages: [{ stage: 'configuration', success: false }],
    })
  } finally {
    Object.defineProperty(process, 'platform', savedPlatform)
    Object.defineProperty(process, 'arch', savedArch)
    process.argv = savedArgv
    process.exitCode = savedExit
    stderr.mockRestore()
    consoleLog.mockRestore()
    await rm(state.root, { recursive: true, force: true })
  }
})

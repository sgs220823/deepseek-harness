/**
 * Generate (or verify a prebuilt) Windows desktop third-party plugin profile
 * template from the platform plugin manifest (#145).
 *
 * Packaging runs this after the DSH runtime is prepared and before
 * electron-builder: the output lands under the target build directory and
 * electron-builder copies it into the application resources. The step needs
 * the build host's network (pnpm install) once; the shipped template is
 * offline, and the platform repository's Linux template is never reused
 * because native packages are platform-bound.
 *
 * `DSH_TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_DIR` selects a prebuilt template
 * for Windows CI reuse instead; it is verified against the manifest before
 * packaging and generation is skipped. Platforms whose package carries no
 * template (macOS) skip this step.
 *
 * @module @deepseek-ai/dsh-desktop/scripts/prepare-third-party-profile
 */

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { desktopTargetBuildPaths, desktopTargetPlatform, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import {
  TIANJIAN_THIRD_PARTY_PLUGINS_LOCK_ENV,
  TIANJIAN_THIRD_PARTY_PROFILE_PLATFORMS,
  TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_ENV,
} from './desktop-package-environment.mjs'
import {
  buildThirdPartyProfileTemplate,
  loadThirdPartyPluginsLock,
  thirdPartyFamilyVersionMismatch,
  verifyThirdPartyProfileTemplate,
  type ThirdPartyProfileCommandRunner,
} from './third-party-profile-template.ts'

const APP_ROOT = resolve(import.meta.dirname, '..')
const REPOSITORY_ROOT = resolve(APP_ROOT, '..', '..')
/** Domestic mirror default (the packaging environment normally sets DSH_DESKTOP_NPM_REGISTRY). */
const DEFAULT_REGISTRY = 'https://registry.npmmirror.com'

/**
 * Production runner: package-manager invocations go through the pnpm entry that
 * launched this packaging command (`npm_execpath`), falling back to `pnpm`.
 * @param environment - Process environment (also the child environment).
 * @returns Command runner for the template builder.
 */
export function productionCommandRunner(environment: NodeJS.ProcessEnv = process.env): ThirdPartyProfileCommandRunner {
  const entry = environment.npm_execpath
  const command = entry === undefined || entry === '' ? (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm') : process.execPath
  const prefix = entry === undefined || entry === '' ? [] : [entry]
  return {
    run(_command, args, options) {
      const result = spawnSync(command, [...prefix, ...args], {
        cwd: options.cwd, env: environment, encoding: 'utf8', windowsHide: true,
      })
      if (result.error !== undefined) return { status: null, stdout: result.stdout ?? '', stderr: result.error.message }
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function familyVersion(): string {
  const manifest = JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'package.json'), 'utf8')) as { version?: unknown }
  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error('desktop third-party template: the fork root package.json has no version')
  }
  return manifest.version
}

async function main(): Promise<void> {
  try {
    const manifestPath = process.env[TIANJIAN_THIRD_PARTY_PLUGINS_LOCK_ENV]?.trim()
    if (manifestPath === undefined || manifestPath === '') {
      throw new Error(`${TIANJIAN_THIRD_PARTY_PLUGINS_LOCK_ENV} is required (point it at the platform deploy/third-party-plugins.lock.json)`)
    }
    const version = familyVersion()
    const lock = loadThirdPartyPluginsLock({ manifestPath })
    const mismatch = thirdPartyFamilyVersionMismatch(lock.targetFamilyVersion, version)
    if (mismatch !== undefined) throw new Error(mismatch)
    const provided = process.env[TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_ENV]?.trim()
    if (provided !== undefined && provided !== '') {
      const verified = verifyThirdPartyProfileTemplate({ templateDir: provided, manifestPath, familyVersion: version })
      if (!verified.ok) {
        throw new Error(`prebuilt third-party profile template failed verification:\n${verified.failures.join('\n')}`)
      }
      console.log(`third-party profile template: verified ${verified.meta!.revision} (${verified.meta!.plugins.length} plugins) -> ${provided}`)
      return
    }
    const target = resolveDesktopBuildTarget(process.env)
    if (!TIANJIAN_THIRD_PARTY_PROFILE_PLATFORMS.includes(desktopTargetPlatform(target).platform)) {
      console.log(`third-party profile template: skipped for ${target} (no package carries a template)`)
      return
    }
    const outDir = join(desktopTargetBuildPaths(target, process.env).thirdPartyProfile, 'template')
    const result = await buildThirdPartyProfileTemplate({
      manifestPath,
      outDir,
      familyVersion: version,
      registryUrl: process.env.DSH_DESKTOP_NPM_REGISTRY?.trim() || DEFAULT_REGISTRY,
      runner: productionCommandRunner(),
    })
    if (!result.ok) {
      for (const failure of result.failures) console.error(failure)
      process.exitCode = 1
      return
    }
    // Re-read the generated directory through the same contract gate the
    // prebuilt path uses, so a write that silently diverged cannot ship.
    const verified = verifyThirdPartyProfileTemplate({ templateDir: outDir, manifestPath, familyVersion: version })
    if (!verified.ok) {
      throw new Error(`generated third-party profile template failed verification:\n${verified.failures.join('\n')}`)
    }
    console.log(`third-party profile template: ${verified.meta!.revision} (${verified.meta!.plugins.length} plugins) -> ${outDir}`)
  } catch (error) {
    console.error(`third-party profile template: ${messageOf(error)}`)
    process.exitCode = 1
  }
}

if (import.meta.main) await main()

/**
 * TianJian desktop third-party profile template builder (#145).
 *
 * Contract under test: the Windows template is rendered from the platform
 * plugin manifest fixture with the same versions, bundle order, compatibility
 * exemption, manifest hash and revision formula the platform implementation
 * uses; generation is atomic and offline-ready (lockfile + installed tree),
 * and a failed generation keeps the previous template.
 * @module @deepseek-ai/dsh-desktop/tests/third-party-profile-template
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import { PROFILE_TEMPLATE_META_FILENAME } from '../src/tianjian-third-party-profile.ts'
import {
  buildThirdPartyProfileTemplate,
  computeThirdPartyProfileTemplateRevision,
  loadThirdPartyPluginsLock,
  renderThirdPartyProfileCompatibility,
  renderThirdPartyProfilePackageJson,
  thirdPartyManifestHash,
  verifyThirdPartyProfileTemplate,
  type ThirdPartyPlugin,
  type ThirdPartyProfileCommandRunner,
  type ThirdPartyPluginsLock,
} from '../scripts/third-party-profile-template.ts'

/** Snapshot of the platform manifest (`deploy/third-party-plugins.lock.json` at #142). */
const MANIFEST_FIXTURE = fileURLToPath(new URL('./fixtures/third-party-plugins.lock.json', import.meta.url))

/** Manifest hash computed by the platform implementation for the fixture. */
const FIXTURE_MANIFEST_HASH = '52e55544b6660939903bb62793c98cc8c76a78ef2b27d9cd8a406c0bcb7400a6'

const roots: string[] = []
function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Mutable deep clone of a lock (tests edit manifest fields before validating). */
function mutableLock(lock: ThirdPartyPluginsLock): {
  schemaVersion: number
  revision: number
  targetFamilyVersion: string
  plugins: Array<Record<string, unknown>>
} {
  return structuredClone(lock) as unknown as {
    schemaVersion: number
    revision: number
    targetFamilyVersion: string
    plugins: Array<Record<string, unknown>>
  }
}

/** Fixture runner: writes a lockfile, then materializes the installed tree. */
function fixtureRunner(options: {
  readonly versions: Readonly<Record<string, string>>
  readonly failOn?: 'lockfile' | 'install'
  readonly lockfile?: string
}): ThirdPartyProfileCommandRunner {
  return {
    run(command, args, { cwd }) {
      if (command !== 'pnpm') return { status: 1, stdout: '', stderr: `unexpected command ${command}` }
      if (args.includes('--lockfile-only')) {
        if (options.failOn === 'lockfile') return { status: 1, stdout: '', stderr: 'registry unreachable' }
        writeFileSync(join(cwd, 'pnpm-lock.yaml'), options.lockfile ?? "lockfileVersion: '9.0'\n")
        return { status: 0, stdout: '', stderr: '' }
      }
      if (args.includes('--frozen-lockfile')) {
        if (options.failOn === 'install') return { status: 1, stdout: '', stderr: 'install failed' }
        for (const [name, version] of Object.entries(options.versions)) {
          const directory = join(cwd, 'node_modules', name)
          mkdirSync(directory, { recursive: true })
          writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version }))
        }
        return { status: 0, stdout: '', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: 'unexpected pnpm arguments' }
    },
  }
}

function plugin(overrides: Partial<ThirdPartyPlugin> & Pick<ThirdPartyPlugin, 'id' | 'package' | 'version' | 'order'>): Record<string, unknown> {
  const { compatibility, ...rest } = overrides
  return {
    source: { type: 'npm' },
    integrity: 'sha512-AAAA',
    enabled: true,
    risk: 'test fixture',
    ...rest,
    // The platform manifest omits the field entirely when there is no exemption.
    ...(compatibility === undefined ? {} : { compatibility }),
  }
}

function writeManifest(path: string, lock: ThirdPartyPluginsLock): string {
  writeFileSync(path, `${JSON.stringify(lock, null, 2)}\n`)
  return path
}

const SIMPLE_LOCK = {
  schemaVersion: 1,
  revision: 2,
  targetFamilyVersion: '1.0.0',
  plugins: [
    plugin({ id: 'dsh-context', package: 'dsh-context', version: '0.90.1', order: 1 }),
    plugin({ id: 'dsh-mnemon', package: 'dsh-mnemon', version: '0.5.60', order: 2 }),
  ],
} as unknown as ThirdPartyPluginsLock

describe('platform plugin manifest contract', () => {
  it('reads the platform manifest with the exact nine plugins and pinned bundle order', () => {
    const lock = loadThirdPartyPluginsLock({ manifestPath: MANIFEST_FIXTURE })
    expect(lock.targetFamilyVersion).toBe('0.2.3-alpha.3-tj.3')
    expect(lock.revision).toBe(1)
    expect(lock.plugins.map(entry => `${entry.package}@${entry.version}`)).toEqual([
      'dshmarket@1.86.1',
      'dsh-purge-community@1.7.26',
      'dsh-context@0.90.1',
      'dsh-better-sidebar@0.33.0',
      '@liustack/modlens@3.27.6',
      'dsh-mnemon@0.5.60',
      '@liustack/modsearch@5.10.17',
      '@anionex/dsh-turn-rewind@0.3.15',
      'dsh-skill-mcp-panel@2.3.12',
    ])
  })

  it('pins the manifest hash computed by the platform implementation', () => {
    // Cross-repository contract: the fork must canonicalize exactly like the
    // platform (`thirdPartyManifestHash` in plugins/shared) — this literal was
    // produced by that implementation for the same manifest file.
    expect(thirdPartyManifestHash(loadThirdPartyPluginsLock({ manifestPath: MANIFEST_FIXTURE })))
      .toBe(FIXTURE_MANIFEST_HASH)
  })

  it('renders exact dependencies, the official bundle prefix and the turn-rewind exemption', () => {
    const lock = loadThirdPartyPluginsLock({ manifestPath: MANIFEST_FIXTURE })
    const packageJson = renderThirdPartyProfilePackageJson(lock)
    expect(packageJson.dependencies).toEqual({
      dshmarket: '1.86.1',
      'dsh-purge-community': 'https://github.com/kingcharleslzy-ai/dsh-purge/releases/download/v1.7.26/dsh-purge-community-1.7.26.tgz',
      'dsh-context': '0.90.1',
      'dsh-better-sidebar': '0.33.0',
      '@liustack/modlens': '3.27.6',
      'dsh-mnemon': '0.5.60',
      '@liustack/modsearch': '5.10.17',
      '@anionex/dsh-turn-rewind': '0.3.15',
      'dsh-skill-mcp-panel': '2.3.12',
    })
    expect(packageJson.dsh.profile.bundles).toEqual([
      ...PROFILE_TEMPLATES.web!.bundles,
      'dshmarket', 'dsh-purge-community', 'dsh-context', 'dsh-better-sidebar', '@liustack/modlens',
      'dsh-mnemon', '@liustack/modsearch', '@anionex/dsh-turn-rewind', 'dsh-skill-mcp-panel',
    ])
    expect(renderThirdPartyProfileCompatibility(lock))
      .toEqual({ '@anionex/dsh-turn-rewind@0.3.15': ['0.2.3-alpha.3-tj.3'] })
  })

  it('computes the platform template revision formula', () => {
    // The lockfile hash comes from the fake runner's fixture lockfile, so the
    // expected revision is a worked literal independent of the module's code.
    expect(computeThirdPartyProfileTemplateRevision({
      familyVersion: '0.2.3-alpha.3-tj.3',
      manifestRevision: 1,
      manifestHash: FIXTURE_MANIFEST_HASH,
      lockfileHash: 'f0bcde463fa201480015b9caa7db2017d3c1b6ca9c7e133df955038c54333d48',
    })).toBe('0.2.3-alpha.3-tj.3-r1-0ce3bd835535')
  })

  it('rejects latest/range versions and unknown manifest fields', () => {
    const latest = mutableLock(SIMPLE_LOCK)
    latest.plugins[0]!.version = 'latest'
    expect(() => loadThirdPartyPluginsLock({ manifestPath: writeManifest(join(temporaryRoot('manifest-'), 'latest.json'), latest as unknown as ThirdPartyPluginsLock) }))
      .toThrow(/exact version/u)
    const extra = { ...mutableLock(SIMPLE_LOCK), pinned: true }
    expect(() => loadThirdPartyPluginsLock({ manifestPath: writeManifest(join(temporaryRoot('manifest-'), 'extra.json'), extra as unknown as ThirdPartyPluginsLock) }))
      .toThrow(/unknown field "pinned"/u)
  })

  it('omits disabled plugins from dependencies, bundles and the template metadata', async () => {
    const disabled = mutableLock(SIMPLE_LOCK)
    disabled.plugins[1]!.enabled = false
    const lock = disabled as unknown as ThirdPartyPluginsLock
    expect(renderThirdPartyProfilePackageJson(lock).dependencies).toEqual({ 'dsh-context': '0.90.1' })
    expect(renderThirdPartyProfilePackageJson(lock).dsh.profile.bundles)
      .not.toContain('dsh-mnemon')
    const manifestPath = writeManifest(join(temporaryRoot('manifest-'), 'disabled.json'), lock)
    const result = await buildThirdPartyProfileTemplate({
      manifestPath,
      outDir: join(temporaryRoot('template-out-'), 'template'),
      familyVersion: '1.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: { 'dsh-context': '0.90.1' } }),
    })
    expect(result.ok).toBe(true)
    expect(result.meta!.plugins.map(entry => entry.package)).toEqual(['dsh-context'])
  })
})

describe('buildThirdPartyProfileTemplate', () => {
  it('writes a complete offline template and atomically replaces a previous output', async () => {
    const root = temporaryRoot('third-party-build-')
    const manifestPath = writeManifest(join(root, 'manifest.json'), SIMPLE_LOCK)
    const outDir = join(root, 'template')
    const options = {
      manifestPath,
      outDir,
      familyVersion: '1.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: { 'dsh-context': '0.90.1', 'dsh-mnemon': '0.5.60' } }),
    }
    const first = await buildThirdPartyProfileTemplate(options)
    expect(first.ok).toBe(true)
    expect(first.failures).toEqual([])
    expect(readFileSync(join(outDir, 'package.json'), 'utf8')).toContain('"dsh-context": "0.90.1"')
    expect(readFileSync(join(outDir, 'node_modules', 'dsh-mnemon', 'package.json'), 'utf8')).toContain('0.5.60')
    expect(JSON.parse(readFileSync(join(outDir, PROFILE_TEMPLATE_META_FILENAME), 'utf8'))).toEqual(first.meta)
    expect(first.meta).toMatchObject({
      schemaVersion: 1,
      familyVersion: '1.0.0',
      manifestRevision: 2,
      bundleOrder: [...PROFILE_TEMPLATES.web!.bundles, 'dsh-context', 'dsh-mnemon'],
    })
    expect(first.meta!.lockfileHash).toBe(createHash('sha256').update("lockfileVersion: '9.0'\n").digest('hex'))
    expect(existsSync(`${outDir}.staging`)).toBe(false)

    writeFileSync(join(outDir, 'stale.txt'), 'old build')
    const second = await buildThirdPartyProfileTemplate(options)
    expect(second.ok).toBe(true)
    expect(existsSync(join(outDir, 'stale.txt'))).toBe(false)
    expect(existsSync(`${outDir}.previous`)).toBe(false)
  })

  it('keeps the previous template and removes staging when the package manager fails', async () => {
    const root = temporaryRoot('third-party-build-')
    const manifestPath = writeManifest(join(root, 'manifest.json'), SIMPLE_LOCK)
    const outDir = join(root, 'template')
    const good = await buildThirdPartyProfileTemplate({
      manifestPath,
      outDir,
      familyVersion: '1.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: { 'dsh-context': '0.90.1', 'dsh-mnemon': '0.5.60' } }),
    })
    expect(good.ok).toBe(true)
    writeFileSync(join(outDir, 'sentinel.txt'), 'keep me')
    const failed = await buildThirdPartyProfileTemplate({
      manifestPath,
      outDir,
      familyVersion: '1.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: {}, failOn: 'install' }),
    })
    expect(failed.ok).toBe(false)
    expect(failed.failures.join('\n')).toMatch(/pnpm install --frozen-lockfile failed: install failed/u)
    expect(readFileSync(join(outDir, 'sentinel.txt'), 'utf8')).toBe('keep me')
    expect(existsSync(`${outDir}.staging`)).toBe(false)
  })

  it('rejects a manifest built for another family version', async () => {
    const root = temporaryRoot('third-party-build-')
    const manifestPath = writeManifest(join(root, 'manifest.json'), SIMPLE_LOCK)
    const result = await buildThirdPartyProfileTemplate({
      manifestPath,
      outDir: join(root, 'template'),
      familyVersion: '2.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: {} }),
    })
    expect(result.ok).toBe(false)
    expect(result.failures.join('\n')).toMatch(/targetFamilyVersion=1\.0\.0 does not match the fork family version 2\.0\.0/u)
    expect(existsSync(join(root, 'template'))).toBe(false)
  })

  it('verifies a GitHub release asset integrity before installing', async () => {
    const root = temporaryRoot('third-party-build-')
    const bytes = new TextEncoder().encode('fixture tarball bytes')
    const integrity = `sha256-${createHash('sha256').update(bytes).digest('base64')}`
    const githubLock = {
      schemaVersion: 1,
      revision: 1,
      targetFamilyVersion: '1.0.0',
      plugins: [plugin({
        id: 'dsh-purge-community', package: 'dsh-purge-community', version: '1.7.26', order: 1,
        source: {
          type: 'github-release',
          repository: 'https://github.com/example/dsh-purge',
          tag: 'v1.7.26',
          asset: 'dsh-purge-community-1.7.26.tgz',
          url: 'https://github.com/example/dsh-purge/releases/download/v1.7.26/dsh-purge-community-1.7.26.tgz',
        },
        integrity,
      })],
    }
    const manifestPath = writeManifest(join(root, 'manifest.json'), githubLock as unknown as ThirdPartyPluginsLock)
    const options = {
      manifestPath,
      outDir: join(root, 'template'),
      familyVersion: '1.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: { 'dsh-purge-community': '1.7.26' } }),
    }
    const matched = await buildThirdPartyProfileTemplate({ ...options, fetchArtifact: async () => bytes })
    expect(matched.ok).toBe(true)
    const tampered = await buildThirdPartyProfileTemplate({
      ...options,
      outDir: join(root, 'tampered'),
      fetchArtifact: async () => new TextEncoder().encode('other bytes'),
    })
    expect(tampered.ok).toBe(false)
    expect(tampered.failures.join('\n')).toMatch(/integrity mismatch/u)
    expect(existsSync(join(root, 'tampered'))).toBe(false)
  })

  it('rejects an installed version that differs from the manifest', async () => {
    const root = temporaryRoot('third-party-build-')
    const manifestPath = writeManifest(join(root, 'manifest.json'), SIMPLE_LOCK)
    const result = await buildThirdPartyProfileTemplate({
      manifestPath,
      outDir: join(root, 'template'),
      familyVersion: '1.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: { 'dsh-context': '0.90.1', 'dsh-mnemon': '9.9.9' } }),
    })
    expect(result.ok).toBe(false)
    expect(result.failures.join('\n')).toMatch(/dsh-mnemon expected 0\.5\.60, installed 9\.9\.9/u)
  })
})

describe('verifyThirdPartyProfileTemplate', () => {
  it('accepts the template it just built and rejects a template from a different manifest', async () => {
    const root = temporaryRoot('third-party-verify-')
    const manifestPath = writeManifest(join(root, 'manifest.json'), SIMPLE_LOCK)
    const outDir = join(root, 'template')
    const built = await buildThirdPartyProfileTemplate({
      manifestPath,
      outDir,
      familyVersion: '1.0.0',
      registryUrl: 'https://registry.example.test',
      runner: fixtureRunner({ versions: { 'dsh-context': '0.90.1', 'dsh-mnemon': '0.5.60' } }),
    })
    expect(built.ok).toBe(true)
    expect(verifyThirdPartyProfileTemplate({ templateDir: outDir, manifestPath, familyVersion: '1.0.0' }))
      .toMatchObject({ ok: true, failures: [] })
    // A template built from another manifest revision must not pass for this one.
    const stale = mutableLock(SIMPLE_LOCK)
    stale.revision = 3
    const staleManifest = writeManifest(join(root, 'stale.json'), stale as unknown as ThirdPartyPluginsLock)
    const staleResult = verifyThirdPartyProfileTemplate({ templateDir: outDir, manifestPath: staleManifest, familyVersion: '1.0.0' })
    expect(staleResult.ok).toBe(false)
    expect(staleResult.failures.join('\n')).toMatch(/manifestRevision/u)
    // A template whose package.json loosens the pinned versions must not ship.
    writeFileSync(join(outDir, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-context': 'latest', 'dsh-mnemon': '0.5.60' },
      dsh: { profile: { bundles: [...PROFILE_TEMPLATES.web!.bundles, 'dsh-context', 'dsh-mnemon'] } },
    }))
    const loosened = verifyThirdPartyProfileTemplate({ templateDir: outDir, manifestPath, familyVersion: '1.0.0' })
    expect(loosened.ok).toBe(false)
    expect(loosened.failures.join('\n')).toMatch(/dependencies do not match the manifest exact versions/u)
  })
})

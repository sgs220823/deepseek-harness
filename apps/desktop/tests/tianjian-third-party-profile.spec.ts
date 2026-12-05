/**
 * TianJian desktop third-party plugin profile presetting (#145): the installer
 * carries a profile template built from the platform plugin manifest; first
 * creation and template-revision changes materialize it into the desktop
 * profile with staging + version stamp + previous-layer backup, while owner
 * files (the seeded `cordis.patch.yml`, sessions/workspaces outside the profile,
 * plugin state data) are never rewritten.
 *
 * Behavior under test: first install, idempotency, revision upgrade with backup,
 * preservation of owner files, validation-before-touch, packaged resource lookup.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-third-party-profile
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { initProfile, readProfilePlugins } from '@deepseek-ai/dsh-app-boot'
import {
  PROFILE_TEMPLATE_META_FILENAME,
  THIRD_PARTY_PROFILE_PREVIOUS_DIR,
  THIRD_PARTY_PROFILE_STAMP_FILENAME,
  TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR,
  applyThirdPartyProfileTemplate,
  readProfileTemplateMeta,
  resolveTianjianThirdPartyProfileTemplateDir,
  restoreThirdPartyProfileBackup,
} from '../src/tianjian-third-party-profile.ts'
import {
  TEMPLATE_FAMILY_VERSION,
  TEMPLATE_OFFICIAL_BUNDLES,
  writeThirdPartyProfileTemplate,
} from './fixtures/third-party-profile-template.ts'

const RUNTIME_VERSION = TEMPLATE_FAMILY_VERSION
const OFFICIAL_BUNDLES = TEMPLATE_OFFICIAL_BUNDLES

const roots: string[] = []
function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** Initialize a desktop profile the way `createPluginProfile` does. */
function initializedProfile(): string {
  const profile = join(temporaryRoot('tianjian-third-party-profile-'), 'profiles', 'desktop')
  initProfile(profile, OFFICIAL_BUNDLES)
  return profile
}

function readManifest(profileDir: string) {
  return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) as {
    name?: string
    dependencies: Record<string, string>
    dsh: { profile: { bundles: string[] } }
  }
}

/** Enabled plugin versions as the shared profile loader reports them. */
function pluginVersions(profileDir: string): { name: string; version: string; enabled: boolean }[] {
  return readProfilePlugins({
    binName: 'dsh',
    profileDir,
    installAnchor: join(profileDir, 'package.json'),
  }).dependencies.map(({ name, version, enabled }) => ({ name, version, enabled }))
}

describe('applyThirdPartyProfileTemplate', () => {
  it('installs the template layer on first creation and keeps the desktop profile name', () => {
    const profile = initializedProfile()
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template'), {
      compatibility: { 'dsh-context@0.90.1': [RUNTIME_VERSION] },
    }).root
    const log = vi.fn<(message: string) => void>()
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION, log })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/third-party profile preset rev-a$/u))
    const manifest = readManifest(profile)
    expect(manifest.name).toBe('dsh-profile-desktop')
    expect(manifest.dependencies).toEqual({ 'dsh-context': '0.90.1' })
    expect(manifest.dsh.profile.bundles).toEqual([...OFFICIAL_BUNDLES, 'dsh-context'])
    expect(JSON.parse(readFileSync(join(profile, 'compatibility.json'), 'utf8')))
      .toEqual({ 'dsh-context@0.90.1': [RUNTIME_VERSION] })
    expect(readFileSync(join(profile, 'pnpm-lock.yaml'), 'utf8')).toBe("lockfileVersion: '9.0'\n")
    expect(readFileSync(join(profile, 'node_modules', 'dsh-context', 'package.json'), 'utf8'))
      .toContain('0.90.1')
    expect(JSON.parse(readFileSync(join(profile, THIRD_PARTY_PROFILE_STAMP_FILENAME), 'utf8')))
      .toMatchObject({ revision: 'rev-a', familyVersion: RUNTIME_VERSION })
  })

  it('is idempotent: a current stamp leaves owner files and plugin state untouched', () => {
    const profile = initializedProfile()
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template')).root
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION })
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: owner-edit\n')
    writeFileSync(join(profile, 'node_modules', 'dsh-context', 'state.txt'), 'owner state\n')
    writeFileSync(join(profile, 'session-marker'), 'sessions live elsewhere\n')
    const log = vi.fn<(message: string) => void>()
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION, log })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/third-party profile rev-a is current/u))
    expect(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')).toBe('- id: owner-edit\n')
    expect(readFileSync(join(profile, 'node_modules', 'dsh-context', 'state.txt'), 'utf8')).toBe('owner state\n')
    expect(readFileSync(join(profile, 'session-marker'), 'utf8')).toBe('sessions live elsewhere\n')
  })

  it('reapplies when the stamped plugin layer is incomplete', () => {
    const profile = initializedProfile()
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template')).root
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION })
    rmSync(join(profile, 'node_modules', 'dsh-context'), { recursive: true, force: true })
    const log = vi.fn<(message: string) => void>()
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION, log })
    // The same revision is re-materialized because its layer was incomplete; the
    // stamp revision is still reported as the layer that was replaced.
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/third-party profile preset rev-a \(previous rev-a\)$/u))
    expect(existsSync(join(profile, 'node_modules', 'dsh-context', 'package.json'))).toBe(true)
  })

  it('upgrades to a new revision, backs up the previous layer, and preserves owner files', () => {
    const profile = initializedProfile()
    const firstTemplate = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'first'), {
      revision: 'rev-a',
      plugins: [{ id: 'dsh-context', package: 'dsh-context', version: '0.90.1' }],
    }).root
    applyThirdPartyProfileTemplate(profile, { templateDir: firstTemplate, runtimeVersion: RUNTIME_VERSION })
    writeFileSync(join(profile, 'cordis.patch.yml'), '- insert:\n    - id: owner\n')
    writeFileSync(join(profile, 'node_modules', 'dsh-context', 'state.txt'), 'plugin state\n')
    const secondTemplate = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'second'), {
      revision: 'rev-b',
      plugins: [
        { id: 'dsh-context', package: 'dsh-context', version: '0.95.0' },
        { id: 'dsh-mnemon', package: 'dsh-mnemon', version: '0.5.60' },
      ],
    }).root
    const log = vi.fn<(message: string) => void>()
    applyThirdPartyProfileTemplate(profile, { templateDir: secondTemplate, runtimeVersion: RUNTIME_VERSION, log })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/third-party profile preset rev-b \(previous rev-a\)$/u))
    const manifest = readManifest(profile)
    expect(manifest.dependencies).toEqual({ 'dsh-context': '0.95.0', 'dsh-mnemon': '0.5.60' })
    expect(manifest.dsh.profile.bundles).toEqual([...OFFICIAL_BUNDLES, 'dsh-context', 'dsh-mnemon'])
    expect(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')).toBe('- insert:\n    - id: owner\n')
    // The previous plugin layer is retained under the backup directory.
    const backup = join(profile, THIRD_PARTY_PROFILE_PREVIOUS_DIR)
    expect(readFileSync(join(backup, 'package.json'), 'utf8')).toContain('0.90.1')
    expect(readFileSync(join(backup, 'node_modules', 'dsh-context', 'package.json'), 'utf8')).toContain('0.90.1')
    expect(JSON.parse(readFileSync(join(backup, THIRD_PARTY_PROFILE_STAMP_FILENAME), 'utf8')))
      .toMatchObject({ revision: 'rev-a' })
  })

  it('rejects a template built for another family version before touching the profile', () => {
    const profile = initializedProfile()
    const before = readFileSync(join(profile, 'package.json'), 'utf8')
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template'), {
      familyVersion: '0.2.2-alpha.3-tj.1',
    }).root
    expect(() => { applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION }) })
      .toThrow(/familyVersion 0\.2\.2-alpha\.3-tj\.1 does not match runtime 0\.2\.3-alpha\.3-tj\.3/u)
    expect(readFileSync(join(profile, 'package.json'), 'utf8')).toBe(before)
    expect(existsSync(join(profile, THIRD_PARTY_PROFILE_STAMP_FILENAME))).toBe(false)
    expect(existsSync(join(profile, THIRD_PARTY_PROFILE_PREVIOUS_DIR))).toBe(false)
  })

  it('rejects an incomplete template before touching the profile', () => {
    const profile = initializedProfile()
    const before = readFileSync(join(profile, 'package.json'), 'utf8')
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template')).root
    rmSync(join(template, 'node_modules', 'dsh-context'), { recursive: true, force: true })
    expect(() => { applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION }) })
      .toThrow(/missing dsh-context@0\.90\.1/u)
    expect(readFileSync(join(profile, 'package.json'), 'utf8')).toBe(before)
  })

  it('rejects a corrupt profile manifest without replacing it', () => {
    const profile = initializedProfile()
    writeFileSync(join(profile, 'package.json'), '{broken')
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template')).root
    expect(() => { applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION }) })
      .toThrow(/package\.json is not valid JSON/u)
    expect(readFileSync(join(profile, 'package.json'), 'utf8')).toBe('{broken')
  })

  it('validates the template metadata shape', () => {
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template')).root
    expect(readProfileTemplateMeta(template)).toMatchObject({ revision: 'rev-a', familyVersion: RUNTIME_VERSION })
    writeFileSync(join(template, PROFILE_TEMPLATE_META_FILENAME), JSON.stringify({
      schemaVersion: 1, revision: 'rev-a', familyVersion: RUNTIME_VERSION, manifestRevision: 1,
      manifestHash: 'a'.repeat(64), lockfileHash: 'b'.repeat(64), bundleOrder: OFFICIAL_BUNDLES,
      plugins: [{ id: 'dsh-context', package: 'dsh-context', version: 'latest', order: 1, integrity: 'sha512-AAAA' }],
    }))
    expect(() => readProfileTemplateMeta(template)).toThrow(/exact version/u)
  })

  it('re-materializes a layer whose stamp is corrupt instead of trusting it', () => {
    const profile = initializedProfile()
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'template')).root
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION })
    // The shape validator rejects a partial stamp; the layer is rebuilt and the
    // reason is reported instead of failing startup with a half-read stamp.
    writeFileSync(join(profile, THIRD_PARTY_PROFILE_STAMP_FILENAME), JSON.stringify({ schemaVersion: 1, revision: 'rev-a' }))
    const log = vi.fn<(message: string) => void>()
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION, log })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/is unreadable.*re-presetting the plugin layer/u))
    expect(JSON.parse(readFileSync(join(profile, THIRD_PARTY_PROFILE_STAMP_FILENAME), 'utf8')))
      .toMatchObject({ revision: 'rev-a', familyVersion: RUNTIME_VERSION })
  })
})

describe('restoreThirdPartyProfileBackup', () => {
  const firstTemplate = () => writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'first'), {
    revision: 'rev-a',
    plugins: [{ id: 'dsh-context', package: 'dsh-context', version: '0.90.1' }],
  }).root
  const secondTemplate = () => writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'second'), {
    revision: 'rev-b',
    plugins: [
      { id: 'dsh-context', package: 'dsh-context', version: '0.95.0' },
      { id: 'dsh-mnemon', package: 'dsh-mnemon', version: '0.5.60' },
    ],
  }).root

  it('restores the previous layer, keeps owner files, and stays current for the old template', () => {
    const profile = initializedProfile()
    const first = firstTemplate()
    applyThirdPartyProfileTemplate(profile, { templateDir: first, runtimeVersion: RUNTIME_VERSION })
    writeFileSync(join(profile, 'cordis.patch.yml'), '- insert:\n    - id: owner\n')
    applyThirdPartyProfileTemplate(profile, { templateDir: secondTemplate(), runtimeVersion: RUNTIME_VERSION })
    expect(pluginVersions(profile)).toEqual([
      { name: 'dsh-context', version: '0.95.0', enabled: true },
      { name: 'dsh-mnemon', version: '0.5.60', enabled: true },
    ])

    const log = vi.fn<(message: string) => void>()
    expect(restoreThirdPartyProfileBackup(profile, log)).toMatchObject({ revision: 'rev-a', familyVersion: RUNTIME_VERSION })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/third-party profile rolled back to rev-a/u))
    expect(readManifest(profile).dependencies).toEqual({ 'dsh-context': '0.90.1' })
    expect(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')).toBe('- insert:\n    - id: owner\n')
    // The rolled-back-from layer is now the backup, so the command can roll forward again.
    const backup = join(profile, THIRD_PARTY_PROFILE_PREVIOUS_DIR)
    expect(readFileSync(join(backup, 'package.json'), 'utf8')).toContain('0.95.0')
    expect(JSON.parse(readFileSync(join(backup, THIRD_PARTY_PROFILE_STAMP_FILENAME), 'utf8')))
      .toMatchObject({ revision: 'rev-b' })
    // The restored layer is complete and current for the template it came from.
    const currentLog = vi.fn<(message: string) => void>()
    applyThirdPartyProfileTemplate(profile, { templateDir: first, runtimeVersion: RUNTIME_VERSION, log: currentLog })
    expect(currentLog).toHaveBeenCalledWith(expect.stringMatching(/third-party profile rev-a is current/u))
    expect(pluginVersions(profile)).toEqual([{ name: 'dsh-context', version: '0.90.1', enabled: true }])
  })

  it('fails without touching the profile when no previous layer exists', () => {
    const profile = initializedProfile()
    const template = firstTemplate()
    applyThirdPartyProfileTemplate(profile, { templateDir: template, runtimeVersion: RUNTIME_VERSION })
    const before = readFileSync(join(profile, 'package.json'), 'utf8')
    expect(() => restoreThirdPartyProfileBackup(profile)).toThrow(/no previous third-party plugin layer/u)
    expect(readFileSync(join(profile, 'package.json'), 'utf8')).toBe(before)
  })
})

describe('plugin state retention across template revisions', () => {
  it('preserves DSH_HOME plugin state, sessions and workspaces during an upgrade', () => {
    const profile = initializedProfile()
    const home = dirname(dirname(profile))
    // State locations inspected from the nine plugins: dsh-context/mnemon/sidebar
    // use the Harness storage service, dshmarket keeps `.dsh-market` beside the
    // profile manifest, and the skill/panel/purge plugins read DSH_HOME/skills and
    // sessions/workspaces. None of these live in the swapped plugin layer.
    const stateFiles = [
      join(home, 'storages', 'dsh-context', 'context.json'),
      join(home, 'storages', 'dsh-mnemon', 'memory.json'),
      join(home, 'skills', 'dsh-skill-mcp-panel', 'SKILL.md'),
      join(home, 'sessions', 'session-1.json'),
      join(home, 'workspaces', 'default.json'),
      join(profile, '.dsh-market', 'state.json'),
      join(profile, 'cordis.patch.yml'),
    ]
    for (const [index, path] of stateFiles.entries()) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `state-${index}\n`)
    }
    applyThirdPartyProfileTemplate(profile, {
      templateDir: writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'first'), {
        revision: 'rev-a',
        plugins: [{ id: 'dsh-context', package: 'dsh-context', version: '0.90.1' }],
      }).root,
      runtimeVersion: RUNTIME_VERSION,
    })
    applyThirdPartyProfileTemplate(profile, {
      templateDir: writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-template-'), 'second'), {
        revision: 'rev-b',
        plugins: [{ id: 'dsh-context', package: 'dsh-context', version: '0.95.0' }],
      }).root,
      runtimeVersion: RUNTIME_VERSION,
    })
    for (const [index, path] of stateFiles.entries()) {
      expect(readFileSync(path, 'utf8'), path).toBe(`state-${index}\n`)
    }
  })
})

describe('resolveTianjianThirdPartyProfileTemplateDir', () => {
  it('skips development without a directory and rejects a relative one', () => {
    const log = vi.fn<(message: string) => void>()
    expect(resolveTianjianThirdPartyProfileTemplateDir(false, 'resources', undefined, log)).toBeUndefined()
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/is not set; third-party plugins are not preset/u))
    expect(() => resolveTianjianThirdPartyProfileTemplateDir(false, 'resources', 'relative/template', log))
      .toThrow(/must be an absolute directory/u)
  })

  it('warns and skips an incomplete development template (optional in development)', () => {
    const root = temporaryRoot('third-party-dev-')
    const log = vi.fn<(message: string) => void>()
    expect(resolveTianjianThirdPartyProfileTemplateDir(false, 'resources', root, log)).toBeUndefined()
    expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/missing .*template-meta\.json/u))
  })

  it('resolves a complete development template', () => {
    const template = writeThirdPartyProfileTemplate(join(temporaryRoot('third-party-dev-'), 'template')).root
    const log = vi.fn<(message: string) => void>()
    expect(resolveTianjianThirdPartyProfileTemplateDir(false, 'resources', ` ${template} `, log)).toBe(template)
    expect(log).not.toHaveBeenCalled()
  })

  it('requires the packaged template on Windows resources', () => {
    const resources = temporaryRoot('third-party-resources-')
    expect(() => resolveTianjianThirdPartyProfileTemplateDir(true, resources, undefined, () => {}, 'win32'))
      .toThrow(new RegExp(`packaged third-party profile template is missing .*${PROFILE_TEMPLATE_META_FILENAME}`))
    const template = writeThirdPartyProfileTemplate(join(resources, TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR)).root
    expect(resolveTianjianThirdPartyProfileTemplateDir(true, resources, undefined, () => {}, 'win32')).toBe(template)
  })

  it('skips a missing packaged template on non-Windows builds', () => {
    const resources = temporaryRoot('third-party-resources-')
    const log = vi.fn<(message: string) => void>()
    expect(resolveTianjianThirdPartyProfileTemplateDir(true, resources, undefined, log, 'darwin')).toBeUndefined()
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/packaged third-party profile template is missing/u))
  })

  it('fails a packaged build whose template metadata is corrupt', () => {
    const resources = temporaryRoot('third-party-resources-')
    const template = writeThirdPartyProfileTemplate(join(resources, TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR)).root
    writeFileSync(join(template, PROFILE_TEMPLATE_META_FILENAME), '{broken')
    expect(() => resolveTianjianThirdPartyProfileTemplateDir(true, resources, undefined, () => {}, 'win32'))
      .toThrow(/template-meta\.json is not valid JSON/u)
  })
})

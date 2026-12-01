/**
 * TianJian desktop-profile seeding (spec #126): the profile's own patch layer
 * disables the official DeepSeek LLM/account rows on first creation and inserts
 * the shared `tianjian-web` account-menu plugin (ticket #132).
 *
 * Behavior under test: the golden patch text, create-once semantics (exclusive
 * create), a directory at the patch path, and the absolute `file://` plugin entry.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-profile
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PROFILE_PATCH_FILE,
  TIANJIAN_WEB_PLUGIN_ID,
  TIANJIAN_WEB_PLUGIN_RESOURCE_DIR,
  resolveTianjianWebPluginEntry,
  seedTianjianProfilePatch,
  tianjianProfilePatchYaml,
} from '../src/tianjian-profile.ts'

const DISABLED_ROWS_PATCH = [
  '# TianJian desktop profile: the platform gateway is the only LLM provider and',
  '# the official account surface is not part of this product (spec #126).',
  '# Seeded once; later edits in this file are owner-controlled.',
  '- id: llm-deepseek',
  '  disabled: true',
  '- id: llm-deepseek-account',
  '  disabled: true',
  '- id: ui-settings-account',
  '  disabled: true',
  '',
].join('\n')

/** Platform-absolute plugin path (a POSIX path is drive-relative on Windows). */
const PLUGIN_ENTRY = process.platform === 'win32' ? 'C:\\tianjian\\web\\src\\host.ts' : '/opt/tianjian/web/src/host.ts'
const PLUGIN_URL = process.platform === 'win32' ? 'file:///C:/tianjian/web/src/host.ts' : 'file:///opt/tianjian/web/src/host.ts'

const pluginPatch = (url: string): string => [
  '# TianJian desktop profile: the platform gateway is the only LLM provider and',
  '# the official account surface is not part of this product (spec #126).',
  '# Seeded once; later edits in this file are owner-controlled.',
  '- id: llm-deepseek',
  '  disabled: true',
  '- id: llm-deepseek-account',
  '  disabled: true',
  '- id: ui-settings-account',
  '  disabled: true',
  '# TianJian desktop: workbench account menu (same tianjian-web plugin as Web)',
  '- insert:',
  `    - id: ${TIANJIAN_WEB_PLUGIN_ID}`,
  `      name: '${url}'`,  '',
].join('\n')

describe('tianjianProfilePatchYaml', () => {
  it('seeds the golden disabled-row patch without a plugin entry', () => {
    expect(tianjianProfilePatchYaml()).toBe(DISABLED_ROWS_PATCH)
  })

  it('appends the tianjian-web insert with an absolute file URL', () => {
    expect(tianjianProfilePatchYaml(PLUGIN_ENTRY)).toBe(pluginPatch(PLUGIN_URL))
  })

  it('escapes apostrophes in the plugin path so the YAML stays a single scalar', () => {
    // A checkout can live under a directory like `tianjian's web`; an unescaped
    // quote would break the patch (or inject YAML), so the scalar doubles it.
    const entry = process.platform === 'win32'
      ? "C:\\tianjian's web\\src\\host.ts"
      : "/opt/tianjian's web/src/host.ts"
    const url = process.platform === 'win32'
      ? "file:///C:/tianjian's%20web/src/host.ts"
      : "file:///opt/tianjian's%20web/src/host.ts"
    expect(tianjianProfilePatchYaml(entry))
      .toBe(pluginPatch(url.replaceAll("'", "''")))
  })
})

describe('resolveTianjianWebPluginEntry', () => {
  it('requires an absolute development plugin directory', () => {
    expect(() => resolveTianjianWebPluginEntry(false, 'resources', 'relative/web'))
      .toThrow(/must be an absolute directory/u)
  })

  it('skips a development directory without src/host.ts (the account menu is optional in development)', () => {
    const root = mkdtempSync(join(tmpdir(), 'tianjian-plugin-dev-'))
    try {
      expect(resolveTianjianWebPluginEntry(false, 'resources', root)).toBeUndefined()
      expect(resolveTianjianWebPluginEntry(false, 'resources', undefined)).toBeUndefined()
      // Absolute and complete → the node half is inserted.
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src', 'host.ts'), '')
      expect(resolveTianjianWebPluginEntry(false, 'resources', ` ${root} `))
        .toBe(join(root, 'src', 'host.ts'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('fails a packaged build whose resources lack the plugin node half', () => {
    const resources = mkdtempSync(join(tmpdir(), 'tianjian-resources-'))
    try {
      expect(() => resolveTianjianWebPluginEntry(true, resources, undefined))
        .toThrow(/packaged tianjian-web plugin is missing/u)
      const plugin = join(resources, TIANJIAN_WEB_PLUGIN_RESOURCE_DIR)
      mkdirSync(join(plugin, 'src'), { recursive: true })
      writeFileSync(join(plugin, 'src', 'host.ts'), '')
      expect(resolveTianjianWebPluginEntry(true, resources, undefined))
        .toBe(join(plugin, 'src', 'host.ts'))
    } finally {
      rmSync(resources, { recursive: true, force: true })
    }
  })
})

describe('seedTianjianProfilePatch', () => {
  it('creates the golden profile patch once and never touches an existing file', () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'tianjian-profile-'))
    try {
      expect(seedTianjianProfilePatch(profileDir)).toBe(true)
      expect(readFileSync(join(profileDir, PROFILE_PATCH_FILE), 'utf8')).toBe(DISABLED_ROWS_PATCH)
      // A user edit after the first creation is owner-controlled: seeding is a no-op.
      writeFileSync(join(profileDir, PROFILE_PATCH_FILE), '- id: custom-row\n')
      expect(seedTianjianProfilePatch(profileDir)).toBe(false)
      expect(readFileSync(join(profileDir, PROFILE_PATCH_FILE), 'utf8')).toBe('- id: custom-row\n')
    } finally {
      rmSync(profileDir, { recursive: true, force: true })
    }
  })

  it('creates the profile directory when it does not exist yet', () => {
    const parent = mkdtempSync(join(tmpdir(), 'tianjian-profile-parent-'))
    const profileDir = join(parent, 'profiles', 'desktop')
    try {
      expect(seedTianjianProfilePatch(profileDir, PLUGIN_ENTRY)).toBe(true)
      expect(readFileSync(join(profileDir, PROFILE_PATCH_FILE), 'utf8')).toBe(pluginPatch(PLUGIN_URL))
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('fails loud when a directory occupies the patch path', () => {
    // The Host treats the path as a patch file; silently accepting a directory
    // would let it read an unrelated entry and mask the real profile state.
    const profileDir = mkdtempSync(join(tmpdir(), 'tianjian-profile-dir-'))
    try {
      mkdirSync(join(profileDir, PROFILE_PATCH_FILE))
      expect(() => seedTianjianProfilePatch(profileDir)).toThrow(/EISDIR|directory/u)
      expect(statSync(join(profileDir, PROFILE_PATCH_FILE)).isDirectory()).toBe(true)
    } finally {
      rmSync(profileDir, { recursive: true, force: true })
    }
  })
})

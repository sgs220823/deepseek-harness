/**
 * TianJian desktop-profile seeding (spec #126): the profile's own patch layer
 * disables the official DeepSeek LLM/account rows on first creation.
 *
 * Behavior under test: create-once semantics (exclusive create), the seeded row
 * list, and that an existing patch file is never touched. The account-menu
 * plugin insert belongs to the desktop account-menu work, not this seed.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-profile
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PROFILE_PATCH_FILE,
  TIANJIAN_DISABLED_PROFILE_ROWS,
  seedTianjianProfilePatch,
  tianjianProfilePatchYaml,
} from '../src/tianjian-profile.ts'

describe('tianjianProfilePatchYaml', () => {
  it('lists exactly the official LLM/account rows as disabled', () => {
    expect(TIANJIAN_DISABLED_PROFILE_ROWS).toEqual([
      'llm-deepseek',
      'llm-deepseek-account',
      'ui-settings-account',
    ])
    expect(tianjianProfilePatchYaml()).toBe([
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
    ].join('\n'))
  })
})

describe('seedTianjianProfilePatch', () => {
  it('creates the profile patch once and never touches an existing file', () => {
    const profileDir = mkdtempSync(join(tmpdir(), 'tianjian-profile-'))
    try {
      expect(seedTianjianProfilePatch(profileDir)).toBe(true)
      expect(readFileSync(join(profileDir, PROFILE_PATCH_FILE), 'utf8')).toBe(tianjianProfilePatchYaml())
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
      expect(seedTianjianProfilePatch(profileDir)).toBe(true)
      expect(readFileSync(join(profileDir, PROFILE_PATCH_FILE), 'utf8')).toBe(tianjianProfilePatchYaml())
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })
})

/**
 * TianJian desktop-profile seeding (spec #126): turn off the official DeepSeek
 * LLM rows and the official account settings surface on the very first profile
 * creation, and insert the shared `tianjian-web` account-menu plugin (ticket #132).
 *
 * The profile patch is `$DSH_HOME/profiles/desktop/cordis.patch.yml` (the same
 * file the Host's `initProfile` creates; the file name is imported from the Host
 * so both sides cannot drift). Seeding only happens when the file does not exist
 * yet: `writeFileSync` uses the exclusive flag, so a user's later edits (including
 * re-enabling a row) are never overwritten.
 * @module @deepseek-ai/dsh-desktop/tianjian-profile
 */

import { PROFILE_PATCH_FILENAME } from '@deepseek-ai/dsh-app-boot'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Rows the desktop profile disables on first creation. */
export const TIANJIAN_DISABLED_PROFILE_ROWS = [
  'llm-deepseek',
  'llm-deepseek-account',
  'ui-settings-account',
] as const

/** Shared workbench plugin id (the same id the TianJian gateway inserts). */
export const TIANJIAN_WEB_PLUGIN_ID = 'tianjian-web'

/** Installed location of the shared plugin package inside the application resources. */
export const TIANJIAN_WEB_PLUGIN_RESOURCE_DIR = join('tianjian-plugins', TIANJIAN_WEB_PLUGIN_ID)

/** File name of a profile's own patch layer (Host constant `PROFILE_PATCH_FILENAME`). */
export const PROFILE_PATCH_FILE = PROFILE_PATCH_FILENAME

/**
 * Resolve the shared plugin's Loader entry (its node half; the browser half comes
 * from the package's `dsh.client` metadata).
 *
 * The packaged application carries the platform repository's `tianjian-web`
 * package so web and desktop load the same account-menu plugin. Unpackaged
 * development resolves `DSH_TIANJIAN_WEB_PLUGIN_DIR` (the platform checkout's
 * `web` directory); unset means the workspace runs without the plugin.
 * @param packaged - whether the application runs from a packaged build.
 * @param resourcesPath - packaged resources directory (`process.resourcesPath`).
 * @param devPluginDir - development override (platform checkout's `web` directory).
 * @returns absolute node-half path, or undefined when no plugin is available.
 */
export function resolveTianjianWebPluginEntry(
  packaged: boolean,
  resourcesPath: string,
  devPluginDir: string | undefined,
): string | undefined {
  const root = packaged ? join(resourcesPath, TIANJIAN_WEB_PLUGIN_RESOURCE_DIR) : devPluginDir?.trim()
  if (root === undefined || root === '') return undefined
  return join(root, 'src', 'host.ts')
}

/**
 * Build the seeding patch text.
 * @param pluginEntry - shared `tianjian-web` node-half path (inserted when present).
 * @returns YAML patch list disabling the official LLM rows and account surface,
 *   plus the shared account-menu plugin insert.
 */
export function tianjianProfilePatchYaml(pluginEntry?: string): string {
  return [
    '# TianJian desktop profile: the platform gateway is the only LLM provider and',
    '# the official account surface is not part of this product (spec #126).',
    '# Seeded once; later edits in this file are owner-controlled.',
    ...TIANJIAN_DISABLED_PROFILE_ROWS.flatMap(row => [`- id: ${row}`, '  disabled: true']),
    // Ticket #132: the same `tianjian-web` plugin the web instances load provides
    // the workbench account menu; its browser half reads the shell bridge.
    ...pluginEntry === undefined ? [] : [
      '# TianJian desktop: workbench account menu (same tianjian-web plugin as Web)',
      '- insert:',
      `    - id: ${TIANJIAN_WEB_PLUGIN_ID}`,
      `      name: '${pathToFileURL(pluginEntry).href}'`,
    ],
    '',
  ].join('\n')
}

/**
 * Seed the desktop profile patch when it does not exist yet.
 *
 * A missing profile directory is created once; the second exclusive create then
 * either wins or reports the file another writer created (EEXIST), and a
 * directory at the patch path is owner-controlled rather than fatal. The seed
 * runs inside `DesktopProjectManager.applyRelease`'s profile lock.
 * @param profileDir - Desktop profile directory (`DSH_HOME/profiles/desktop`).
 * @param pluginEntry - shared `tianjian-web` node-half path (ticket #132).
 * @returns true when this call created the patch; false when a file already existed.
 */
export function seedTianjianProfilePatch(profileDir: string, pluginEntry?: string): boolean {
  const path = join(profileDir, PROFILE_PATCH_FILE)
  for (let attempt = 0; ; attempt += 1) {
    try {
      writeFileSync(path, tianjianProfilePatchYaml(pluginEntry), { flag: 'wx', mode: 0o600 })
      return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'EISDIR') return false
      if (code !== 'ENOENT' || attempt > 0) throw error
      mkdirSync(profileDir, { recursive: true })
    }
  }
}

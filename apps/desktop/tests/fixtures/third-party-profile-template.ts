/** Temporary third-party profile templates for Desktop presetting tests (#145). */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import {
  PROFILE_TEMPLATE_META_FILENAME,
  type ProfileTemplateMeta,
} from '../../src/tianjian-third-party-profile.ts'

/** DSH family version every fixture template is built for. */
export const TEMPLATE_FAMILY_VERSION = '0.2.3-alpha.3-tj.3'

/** Official web profile bundles (the template prefix). */
export const TEMPLATE_OFFICIAL_BUNDLES = PROFILE_TEMPLATES.web!.bundles

export interface TemplatePluginFixture {
  readonly id: string
  readonly package: string
  readonly version: string
  readonly integrity?: string
}

export interface TemplateFixtureOptions {
  readonly revision?: string
  readonly familyVersion?: string
  readonly plugins?: readonly TemplatePluginFixture[]
  readonly compatibility?: Record<string, string[]>
}

/**
 * Write a complete template in the shape the build script produces: manifest,
 * lockfile, compatibility exemptions, metadata and installed packages.
 * @param root - New template directory.
 * @param options - Revision/platform/plugins/compatibility overrides.
 * @returns The template directory and the metadata written.
 */
export function writeThirdPartyProfileTemplate(root: string, options: TemplateFixtureOptions = {}): {
  root: string
  meta: ProfileTemplateMeta
} {
  const plugins = options.plugins ?? [{ id: 'dsh-context', package: 'dsh-context', version: '0.90.1' }]
  const revision = options.revision ?? 'rev-a'
  const familyVersion = options.familyVersion ?? TEMPLATE_FAMILY_VERSION
  const bundleOrder = [...TEMPLATE_OFFICIAL_BUNDLES, ...plugins.map(plugin => plugin.id)]
  const dependencies = Object.fromEntries(plugins.map(plugin => [plugin.package, plugin.version]))
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies,
    dsh: { profile: { bundles: bundleOrder } },
  }, null, 2)}\n`)
  writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
  writeFileSync(join(root, 'compatibility.json'), `${JSON.stringify(options.compatibility ?? {}, null, 2)}\n`)
  const meta: ProfileTemplateMeta = {
    schemaVersion: 1,
    revision,
    familyVersion,
    manifestRevision: 1,
    manifestHash: 'a'.repeat(64),
    lockfileHash: 'b'.repeat(64),
    bundleOrder,
    plugins: plugins.map((plugin, index) => ({
      id: plugin.id,
      package: plugin.package,
      version: plugin.version,
      order: index + 1,
      integrity: plugin.integrity ?? 'sha512-AAAA',
    })),
  }
  writeFileSync(join(root, PROFILE_TEMPLATE_META_FILENAME), `${JSON.stringify(meta, null, 2)}\n`)
  for (const plugin of plugins) {
    const directory = join(root, 'node_modules', plugin.package)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: plugin.package, version: plugin.version }))
    writeFileSync(join(directory, 'state.txt'), `${plugin.version}\n`)
  }
  return { root, meta }
}

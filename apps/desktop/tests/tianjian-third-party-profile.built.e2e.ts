/**
 * Seeded third-party plugin profile actually activates in the built Desktop
 * Host (#145). The template carries one bundle per plugin from the platform
 * manifest; each fixture package registers an exact route through the real
 * Loader, so nine responding routes prove every seeded bundle mounted.
 *
 * Offline limitation: the packages are route probes named after the manifest
 * entries, not the published third-party code. Their real content is pinned by
 * the manifest integrity and the packaging-time installed-version checks; this
 * test owns the "seed -> Host loads every bundle" seam only. Run after
 * `pnpm run build` (it self-skips without the built Host).
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-third-party-profile.built.e2e
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopHostProcess } from '../src/host-process.ts'
import { applyThirdPartyProfileTemplate } from '../src/tianjian-third-party-profile.ts'
import { builtHost, prepareDesktopHome, repository } from './harness.ts'
import { writeThirdPartyProfileTemplate } from './fixtures/third-party-profile-template.ts'
import { loadThirdPartyPluginsLock } from '../scripts/third-party-profile-template.ts'

/** Snapshot of the platform manifest; its entries name the seeded bundles. */
const MANIFEST_FIXTURE = fileURLToPath(new URL('./fixtures/third-party-plugins.lock.json', import.meta.url))
/** Family version the synthetic project and desktop package share. */
const FAMILY_VERSION = (JSON.parse(readFileSync(join(repository, 'apps/desktop/package.json'), 'utf8')) as { version: string }).version

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Replace one template package with a route probe the real Host loader mounts. */
function installRouteProbe(templateDir: string, id: string, route: string, packageName: string, version: string): void {
  const directory = join(templateDir, 'node_modules', ...packageName.split('/'))
  writeFileSync(join(directory, 'package.json'), JSON.stringify({
    name: packageName,
    version,
    type: 'module',
    exports: './index.js',
    dsh: { bundle: { patch: './bundle.yml' } },
  }))
  writeFileSync(join(directory, 'index.js'), `
export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/third-party-probe/${route}', async handler(_request, response) {
    response.end(${JSON.stringify(packageName)})
  } }))
}
`)
  writeFileSync(join(directory, 'bundle.yml'), `- insert:\n    - id: ${id}\n      name: ${JSON.stringify(packageName)}\n      inject: [webServer]\n`)
}

describe.skipIf(!existsSync(builtHost))('built Desktop Host third-party profile activation', () => {
  it('mounts every bundle seeded from the platform manifest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-desktop-third-party-'))
    roots.push(root)
    const { project, paths } = await prepareDesktopHome(root)
    const lock = loadThirdPartyPluginsLock({ manifestPath: MANIFEST_FIXTURE })
    expect(lock.targetFamilyVersion).toBe(FAMILY_VERSION)
    const plugins = lock.plugins.filter(plugin => plugin.enabled)
    // The platform set is the nine manifest plugins; every one must mount.
    expect(plugins).toHaveLength(9)
    const template = writeThirdPartyProfileTemplate(join(root, 'template'), {
      familyVersion: FAMILY_VERSION,
      plugins: plugins.map(plugin => ({
        id: plugin.id,
        package: plugin.package,
        version: plugin.version,
        integrity: plugin.integrity,
      })),
    }).root
    // Insert ids and paths stay ASCII-safe; scoped package names contain a slash.
    plugins.forEach((plugin, index) => {
      installRouteProbe(template, `probe-${index}`, `probe-${index}`, plugin.package, plugin.version)
    })
    applyThirdPartyProfileTemplate(paths.profile, { templateDir: template, runtimeVersion: FAMILY_VERSION })
    // The profile manifest must enable every seeded bundle before the Host starts.
    const manifest = JSON.parse(readFileSync(join(paths.profile, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    for (const plugin of plugins) expect(manifest.dsh.profile.bundles).toContain(plugin.id)

    const failures: Error[] = []
    const host = new DesktopHostProcess(process.execPath, project, paths.profile, {
      primaryRuntime: join(root, 'runtime', 'primary-runtime'),
      onFailure: (error) => { failures.push(error) },
    })
    try {
      const { url, authenticationCookie } = await host.start()
      for (const [index, plugin] of plugins.entries()) {
        const response = await fetch(new URL(`/third-party-probe/probe-${index}`, url), { headers: { cookie: authenticationCookie } })
        const body = await response.text()
        expect(response.status, plugin.package).toBe(200)
        expect(body, plugin.package).toBe(plugin.package)
      }
      expect(failures).toEqual([])
    } finally {
      await host.stop()
    }
  }, 180_000)
})

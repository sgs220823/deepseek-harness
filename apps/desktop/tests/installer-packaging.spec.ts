import { readInstallerLocales } from '../scripts/installer-locales.mjs'
import { TIANJIAN_WEB_PLUGIN_FIXTURE } from './fixtures/tianjian-web-plugin.ts'
import { THIRD_PARTY_RELEASE_ENVIRONMENT, TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE } from './fixtures/tianjian-third-party-release.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { PROFILE_TEMPLATE_PIECES, readProfileTemplateMeta, TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR } from '../src/tianjian-third-party-profile.ts'
import { Arch, Platform } from 'electron-builder'
import { AppInfo, Packager } from 'app-builder-lib'
import { expandMacro } from 'app-builder-lib/out/util/macroExpander.js'
import { describe, expect, it, vi } from 'vitest'

const { execute, write } = vi.hoisted(() => ({ execute: vi.fn(async () => undefined), write: vi.fn(async () => undefined) }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), writeFile: write,
}))

describe('installer preparation preserves application dependencies', () => {
  it('refuses to create the release configuration without a valid TianJian gateway origin', async () => {
    // electron-builder loads `electron-builder.config.mjs` directly; a direct
    // invocation must fail like `package-target` does instead of shipping an
    // app whose baked gateway is empty.
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const base = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_TIANJIAN_WEB_PLUGIN_DIR: TIANJIAN_WEB_PLUGIN_FIXTURE,
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
    }
    expect(() => createElectronBuilderConfig(base, 'win32', 'x64'))
      .toThrow(/DSH_TIANJIAN_GATEWAY_URL is required/u)
    expect(() => createElectronBuilderConfig({ ...base, DSH_TIANJIAN_GATEWAY_URL: 'ftp://gateway.internal:8080' }, 'win32', 'x64'))
      .toThrow(/only supports http\/https/u)
  })
  it.each(['win32', 'darwin'] as const)('rejects a missing production policy before signing on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    expect(() => createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_TIANJIAN_WEB_PLUGIN_DIR: TIANJIAN_WEB_PLUGIN_FIXTURE,
      DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal.test:8080',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.com',
    }, platform, 'x64')).toThrow('DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN')
  })
  it.each(['win32', 'darwin'] as const)('preserves installer metadata and dependency ownership on %s', async (platform) => {
    execute.mockClear()
    write.mockClear()
    const env = {
      ...THIRD_PARTY_RELEASE_ENVIRONMENT,
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_TIANJIAN_WEB_PLUGIN_DIR: TIANJIAN_WEB_PLUGIN_FIXTURE,
      DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal.test:8080',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: platform,
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: platform === 'win32' ? '1' : '0',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
      DOWNLOAD_TEST_ORIGIN: 'https://desktop-updates.example.com', DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    try {
      const { createElectronBuilderConfig } = await import('../electron-builder.config.mjs')
      const config = createElectronBuilderConfig(env, platform, 'x64')
      const metadataPackager = new Packager({ projectDir: tmpdir() })
      const metadata: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
      Object.defineProperties(metadataPackager, {
        config: { value: config },
        metadata: { value: metadata },
      })
      const appInfo = new AppInfo(metadataPackager, undefined)
      expect(appInfo.companyName).toBe('Hangzhou DeepSeek Artificial Intelligence Co., Ltd.')
      expect(appInfo.copyright).toBe(`Copyright © ${new Date().getFullYear()} DeepSeek Harness`)
      if (platform === 'win32') {
        expect(expandMacro(config.nsis.uninstallDisplayName, null, appInfo, {}, false)).toBe('DeepSeek Harness')
        expect(config.nsis.installerLanguages).toEqual(readInstallerLocales().map(locale => locale.id))
      }
      const aboutIcon = config.extraResources.find(resource => resource.to === 'icon.png')
      expect(aboutIcon).toBeDefined()
      expect(readFileSync(aboutIcon!.from)).toEqual(readFileSync(new URL('../resources/icon-windows.png', import.meta.url)))
      // Only the Windows package carries the tray bitmaps; macOS keeps the Dock.
      const trayIcon = config.extraResources.find(resource => resource.to === 'tray.ico')
      if (platform === 'win32') {
        expect(readFileSync(trayIcon!.from)).toEqual(readFileSync(new URL('../resources/tray-windows.ico', import.meta.url)))
      } else {
        expect(trayIcon).toBeUndefined()
      }
      const packager = new Packager({ projectDir: tmpdir() })
      // A foreign source-build target avoids rebuilding modules; the real dependency ownership decision still runs.
      Object.defineProperties(packager, {
        config: { value: { beforeBuild: config.beforeBuild, buildDependenciesFromSource: true } },
        framework: { value: { isNpmRebuildRequired: true, version: '42.0.0' } },
        appInfo: { value: { type: 'module' } },
      })
      vi.spyOn(packager, 'getWorkspaceRoot').mockResolvedValue(tmpdir())
      await packager.installAppDependencies(process.platform === 'win32' ? Platform.LINUX : Platform.WINDOWS, Arch.x64)
      expect(packager.areNodeModulesHandledExternally).toBe(false)
      expect(execute).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      expect(write).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      if (platform === 'win32') {
        expect(write).toHaveBeenCalledWith(expect.stringMatching(/installer-ui[\\/]strings\.nsh$/u),
          expect.stringContaining('LangString INSTALLER_INSTALL ${LANG_JAPANESE}'), 'utf8')
      }
    } finally {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    }
  })

  it('names unsigned Windows artifacts so they cannot pass for release builds', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      ...THIRD_PARTY_RELEASE_ENVIRONMENT,
      DSH_TIANJIAN_WEB_PLUGIN_DIR: TIANJIAN_WEB_PLUGIN_FIXTURE,
      DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal.test:8080',
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(config.artifactName).toBe('deepseek-harness-${version}-${os}-${arch}-unsigned.${ext}')
  })

  it('copies the shared tianjian-web plugin pieces when the release setting is present', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const root = mkdtempSync(join(tmpdir(), 'tianjian-web-plugin-'))
    try {
      mkdirSync(join(root, 'src'))
      mkdirSync(join(root, 'dist'))
      writeFileSync(join(root, 'package.json'), '{}')
      writeFileSync(join(root, 'src', 'host.ts'), '')
      writeFileSync(join(root, 'dist', 'client.js'), '')
      const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
      const config = createElectronBuilderConfig({
        ...THIRD_PARTY_RELEASE_ENVIRONMENT,
        DSH_DESKTOP_APP_ID: 'com.example.installer',
        DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
        DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
        DSH_DESKTOP_TARGET_PLATFORM: 'win32',
        DSH_DESKTOP_TARGET_ARCH: 'x64',
        DSH_DESKTOP_UNSIGNED: '1',
        DSH_TIANJIAN_WEB_PLUGIN_DIR: root,
        DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal.test:8080',
      }, 'win32', 'x64')
      expect(config.extraResources).toContainEqual({
        from: root,
        to: 'tianjian-plugins/tianjian-web',
        filter: ['package.json', 'src/host.ts', 'dist/client.js'],
      })
      expect(config.extraResources.some((resource: { to?: string }) => resource.to?.startsWith('tianjian-plugins/') === true)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('bundles the third-party profile template generated from the platform manifest', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const base = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_TIANJIAN_WEB_PLUGIN_DIR: TIANJIAN_WEB_PLUGIN_FIXTURE,
      DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal.test:8080',
    }
    const config = createElectronBuilderConfig({ ...base, ...THIRD_PARTY_RELEASE_ENVIRONMENT }, 'win32', 'x64')
    // The template travels in resources under the directory the runtime resolves,
    // and every piece the runtime materializes is present in the fixture.
    expect(config.extraResources).toContainEqual({
      from: TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE,
      to: TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR,
    })
    for (const piece of PROFILE_TEMPLATE_PIECES) {
      expect(existsSync(join(TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE, piece)), piece).toBe(true)
    }
    const desktopVersion = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version
    expect(readProfileTemplateMeta(TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE)).toMatchObject({
      familyVersion: desktopVersion,
      manifestRevision: 1,
    })
    // A Windows package without the template must never be produced: the
    // installer is the only delivery path for the platform plugin set.
    expect(() => createElectronBuilderConfig(base, 'win32', 'x64'))
      .toThrow(/third-party profile template is missing template-meta\.json/u)
  })

  it('packages every preload entry point the shell loads', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const sourceDirectory = new URL('../src/', import.meta.url)
    const referenced = new Set<string>()
    for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      for (const match of readFileSync(new URL(entry.name, sourceDirectory), 'utf8').matchAll(/preload-[a-z-]+\.cjs/gu)) referenced.add(match[0])
    }
    expect(referenced.size).toBeGreaterThan(0)
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_TIANJIAN_WEB_PLUGIN_DIR: TIANJIAN_WEB_PLUGIN_FIXTURE,
      DSH_TIANJIAN_GATEWAY_URL: 'http://gateway.internal.test:8080',
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://harness-test.deepseek.com',
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
    }, 'darwin', 'arm64')
    const packaged = new Set(config.files.filter((entry): entry is string => typeof entry === 'string'))
    for (const name of referenced) expect(packaged.has(`lib/${name}`)).toBe(true)
  })
})

/** Select local test defaults or platform release settings without changing the caller's environment. */

/**
 * Select local macOS test defaults without reading dotenv files or inheriting release settings.
 * @param environment Parent environment, retained for build tools and networking.
 * @returns Unsigned build environment with the standard application identifier and no update policy.
 */
export function localMacOSPackageEnvironment(environment?: NodeJS.ProcessEnv): NodeJS.ProcessEnv

/**
 * Read a machine preset when selected, otherwise the target's required dotenv; no ambient release fallback.
 * PACKAGE_TEST_RELEASE_ID overrides the test preset only; blank retains its configured ID.
 * PACKAGE_MACOS_ZIP_COMPRESSION_LEVEL overrides the Mac file setting with 3 or 7; an empty value is invalid.
 * Any defined Mac ZIP override rejects Windows, including an empty value; nonempty Windows overrides reject macOS.
 * PACKAGE_WINDOWS_COMPRESSION_LEVEL selects 3 or 7 for Windows workflow builds; blank retains the file setting.
 * @param platform Target platform.
 * @param environment Parent environment, retained only for unrelated build tools.
 * @param appRoot Desktop application directory; relative credential paths resolve here.
 * @param options Unsigned presets and Windows preparation-only presets never read signing credentials.
 * @returns Isolated environment with file-owned release settings.
 */
export function loadDesktopPackageEnvironment(
  platform: 'win32' | 'darwin',
  environment?: NodeJS.ProcessEnv,
  appRoot?: string,
  options?: { unsigned?: boolean, prepareOnly?: boolean },
): NodeJS.ProcessEnv

/**
 * Require a valid TianJian gateway origin: packaged builds fail without it — the
 * address is baked into the main bundle and cannot be changed at runtime.
 * @param environment Selected release settings.
 * @returns The normalized gateway origin.
 */
export function resolveTianjianGatewayUrl(environment: NodeJS.ProcessEnv): string

/**
 * Resolve the packaged shared workbench plugin (spec #126, ticket #132): the
 * directory is required for every package build and its three package pieces
 * must be complete.
 * @param environment Selected release settings.
 * @returns Absolute plugin directory.
 */
export function resolveTianjianWebPluginDir(environment: NodeJS.ProcessEnv): string

/** Files of the shared workbench plugin carried into the application resources. */
export const TIANJIAN_WEB_PLUGIN_PIECES: readonly string[]

/** Destination of the shared workbench plugin inside the application resources. */
export const TIANJIAN_WEB_PLUGIN_RESOURCE_DIR: string

/** Destination of the third-party profile template inside the application resources (#145). */
export const TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR: string

/** Platform plugin manifest consumed by the build (`deploy/third-party-plugins.lock.json`). */
export const TIANJIAN_THIRD_PARTY_PLUGINS_LOCK_ENV: string

/** Optional prebuilt template directory for Windows CI reuse (fully verified against the manifest). */
export const TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_ENV: string

/** Platforms whose package carries the generated template; the runtime mirrors this list. */
export const TIANJIAN_THIRD_PARTY_PROFILE_PLATFORMS: readonly NodeJS.Platform[]

/** Template files the runtime materializes; the packaged copy must be complete. */
export const TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_PIECES: readonly string[]

/**
 * Require the platform plugin manifest for Windows packaging: the third-party
 * profile template is generated from it at build time.
 * @param environment Selected release settings.
 * @param platform Target platform; platforms that carry no template may leave the setting unset.
 * @returns Absolute manifest path, or undefined when optional and unset.
 */
export function resolveTianjianThirdPartyPluginsLock(
  environment: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
): string | undefined

/**
 * Resolve the third-party profile template shipped by a package. Only platforms
 * that carry a template resolve one; they require the generated directory (or
 * the explicitly verified prebuilt override) with every piece present.
 * @param environment Selected release settings.
 * @param platform Target platform.
 * @param defaultDirectory Template directory generated for this target.
 * @returns Absolute template directory, or undefined when this platform ships none.
 */
export function resolveTianjianThirdPartyProfileTemplateDir(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  defaultDirectory: string,
): string | undefined

/**
 * Validate the packaging mode before preparation without invoking a token or Apple's services.
 * @param environment Selected local defaults or file-owned release settings.
 * @param target Selected release target.
 * @param options Explicit packaging mode.
 * @returns Nothing.
 */
export function validateDesktopPackageEnvironment(
  environment: NodeJS.ProcessEnv,
  target: { platform: 'win32' | 'darwin', arch: string },
  options?: { unsigned?: boolean, prepareOnly?: boolean, skipNotarization?: boolean },
): void

/**
 * TianJian desktop third-party profile template builder (#145).
 *
 * The template is generated at packaging time from the platform plugin
 * manifest (`deploy/third-party-plugins.lock.json` in the platform repository,
 * #142): exact versions, integrity, bundle order and compatibility exemptions
 * all come from that one file, and this module never widens them. `node_modules`
 * is installed on the Windows build host (native packages are platform-bound,
 * so the platform repository's Linux template must not be shipped).
 *
 * Contract: `template-meta.json` carries the same revision formula and manifest
 * hash as the platform implementation (`plugins/shared/src/instance/third-party-plugins.ts`);
 * the fixture test pins the hash of the platform manifest so the two ends cannot
 * drift silently.
 * @module @deepseek-ai/dsh-desktop/scripts/third-party-profile-template
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'
import {
  PROFILE_TEMPLATE_COMPATIBILITY_FILENAME,
  PROFILE_TEMPLATE_LOCKFILE_FILENAME,
  PROFILE_TEMPLATE_META_FILENAME,
  PROFILE_TEMPLATE_NODE_MODULES,
  PROFILE_TEMPLATE_PACKAGE_FILENAME,
  readProfileTemplateMeta,
  type ProfileTemplateMeta,
} from '../src/tianjian-third-party-profile.ts'

/** Profile pnpm settings (same contract as the platform web profile template). */
export const PROFILE_WORKSPACE_YAML = [
  'packages:',
  '  - .',
  '',
  'nodeLinker: hoisted',
  'autoInstallPeers: false',
  '',
].join('\n')

/** Profile name the desktop template declares (the runtime keeps the profile's own name). */
export const DESKTOP_PROFILE_NAME = 'dsh-profile-desktop'

/** Plugin source: npm registry or a fixed GitHub release asset. */
export type ThirdPartyPluginSourceType = 'npm' | 'github-release'

export interface ThirdPartyPluginSource {
  readonly type: ThirdPartyPluginSourceType
  readonly repository?: string
  readonly tag?: string
  readonly asset?: string
  readonly url?: string
}

export interface ThirdPartyPluginCompatibility {
  readonly runtimeVersions: readonly string[]
}

export interface ThirdPartyPlugin {
  readonly id: string
  readonly package: string
  readonly version: string
  readonly source: ThirdPartyPluginSource
  readonly integrity: string
  readonly order: number
  readonly enabled: boolean
  /** Present only when the manifest declares an exemption (omitted means none). */
  readonly compatibility?: ThirdPartyPluginCompatibility
  readonly risk: string
}

export interface ThirdPartyPluginsLock {
  readonly schemaVersion: number
  readonly revision: number
  readonly targetFamilyVersion: string
  readonly plugins: readonly ThirdPartyPlugin[]
}

export interface ProfilePackageJson {
  readonly name: string
  readonly private: true
  readonly dependencies: Record<string, string>
  readonly dsh: { readonly profile: { readonly bundles: string[] } }
}

const EXACT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i
const SRI = /^(sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/
const GITHUB_REPOSITORY = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const ASSET_NAME = /^[A-Za-z0-9._-]+$/

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Strict key set: the manifest is the accounting source, so unknown fields are rejected. */
function assertExactKeys(record: JsonRecord, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new Error(`desktop third-party template: ${where} has unknown field "${key}" (allowed: ${allowed.join('/')})`)
    }
  }
}

function requireString(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`desktop third-party template: ${where} must be a non-empty string`)
  }
  return value
}

function requireExactVersion(value: unknown, where: string): string {
  const text = requireString(value, where)
  if (!EXACT_SEMVER.test(text)) {
    throw new Error(`desktop third-party template: ${where} must be an exact version (latest/ranges drift), got "${text}"`)
  }
  return text
}

function requireInteger(value: unknown, where: string, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`desktop third-party template: ${where} must be an integer >= ${min}, got ${String(value)}`)
  }
  return value
}

function parseSource(raw: unknown, version: string, where: string): ThirdPartyPluginSource {
  if (!isRecord(raw)) throw new Error(`desktop third-party template: ${where} must be an object`)
  const type = raw.type
  if (type === 'npm') {
    assertExactKeys(raw, ['type'], where)
    return { type: 'npm' }
  }
  if (type !== 'github-release') {
    throw new Error(`desktop third-party template: ${where}.type must be npm|github-release, got ${String(type)}`)
  }
  assertExactKeys(raw, ['type', 'repository', 'tag', 'asset', 'url'], where)
  const repository = requireString(raw.repository, `${where}.repository`)
  if (!GITHUB_REPOSITORY.test(repository)) {
    throw new Error(`desktop third-party template: ${where}.repository must be https://github.com/<owner>/<repo> without a trailing slash`)
  }
  const tag = requireString(raw.tag, `${where}.tag`)
  if (tag !== version && tag !== `v${version}`) {
    throw new Error(`desktop third-party template: ${where}.tag must pin the manifest version (${version} or v${version}), got "${tag}"`)
  }
  const asset = requireString(raw.asset, `${where}.asset`)
  if (!ASSET_NAME.test(asset)) {
    throw new Error(`desktop third-party template: ${where}.asset must be a bare filename, got "${asset}"`)
  }
  const expectedUrl = `${repository}/releases/download/${tag}/${asset}`
  const url = requireString(raw.url, `${where}.url`)
  if (url !== expectedUrl) {
    throw new Error(`desktop third-party template: ${where}.url must be recomputed as "${expectedUrl}" (no latest/drifting URL), got "${url}"`)
  }
  return { type: 'github-release', repository, tag, asset, url }
}

function parseCompatibility(raw: unknown, where: string): ThirdPartyPluginCompatibility {
  if (raw === undefined) return { runtimeVersions: [] }
  if (!isRecord(raw)) throw new Error(`desktop third-party template: ${where} must be an object`)
  assertExactKeys(raw, ['runtimeVersions'], where)
  const versions = raw.runtimeVersions
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error(`desktop third-party template: ${where}.runtimeVersions must be a non-empty array (omit compatibility for no exemption)`)
  }
  return {
    runtimeVersions: versions.map((value, index) =>
      requireExactVersion(value, `${where}.runtimeVersions[${index}]`)),
  }
}

function parsePlugin(raw: unknown, index: number): ThirdPartyPlugin {
  const where = `plugins[${index}]`
  if (!isRecord(raw)) throw new Error(`desktop third-party template: ${where} must be an object`)
  assertExactKeys(raw, ['id', 'package', 'version', 'source', 'integrity', 'order', 'enabled', 'compatibility', 'risk'], where)
  const id = requireString(raw.id, `${where}.id`)
  if (!PACKAGE_NAME.test(id)) throw new Error(`desktop third-party template: ${where}.id must be a valid bundle id`)
  const packageName = requireString(raw.package, `${where}.package`)
  if (!PACKAGE_NAME.test(packageName)) throw new Error(`desktop third-party template: ${where}.package must be a valid package name`)
  const version = requireExactVersion(raw.version, `${where}.version`)
  const source = parseSource(raw.source, version, `${where}.source`)
  const integrity = requireString(raw.integrity, `${where}.integrity`)
  const integrityMatch = SRI.exec(integrity)
  if (integrityMatch === null) {
    throw new Error(`desktop third-party template: ${where}.integrity must be SRI (sha512-…/sha256-…), got "${integrity}"`)
  }
  const expectedAlgorithm = source.type === 'npm' ? 'sha512' : 'sha256'
  if (integrityMatch[1] !== expectedAlgorithm) {
    throw new Error(`desktop third-party template: ${where}.integrity must use ${expectedAlgorithm} (npm=sha512 / GitHub release=sha256)`)
  }
  const order = requireInteger(raw.order, `${where}.order`, 1)
  if (typeof raw.enabled !== 'boolean') throw new Error(`desktop third-party template: ${where}.enabled must be boolean`)
  const risk = requireString(raw.risk, `${where}.risk`)
  return {
    id,
    package: packageName,
    version,
    source,
    integrity,
    order,
    enabled: raw.enabled,
    compatibility: parseCompatibility(raw.compatibility, `${where}.compatibility`),
    risk,
  }
}

/**
 * Parse and strictly validate the platform manifest. Plugins are returned in
 * `order`; the hash is therefore stable against array reordering.
 * @param raw - Parsed JSON.
 * @returns Normalized manifest.
 * @throws On any drift from the platform contract (unknown fields, ranges, bad integrity, non-contiguous order).
 */
export function parseThirdPartyPluginsLock(raw: unknown): ThirdPartyPluginsLock {
  if (!isRecord(raw)) throw new Error('desktop third-party template: the plugin manifest must be a JSON object')
  assertExactKeys(raw, ['schemaVersion', 'revision', 'targetFamilyVersion', 'plugins'], 'the plugin manifest')
  if (raw.schemaVersion !== 1) {
    throw new Error(`desktop third-party template: schemaVersion must be 1, got ${String(raw.schemaVersion)}`)
  }
  const revision = requireInteger(raw.revision, 'revision', 1)
  const targetFamilyVersion = requireExactVersion(raw.targetFamilyVersion, 'targetFamilyVersion')
  if (!Array.isArray(raw.plugins) || raw.plugins.length === 0) {
    throw new Error('desktop third-party template: plugins must be a non-empty array')
  }
  const plugins = raw.plugins.map((entry, index) => parsePlugin(entry, index))
  const seenIds = new Set<string>()
  const seenPackages = new Set<string>()
  for (const plugin of plugins) {
    if (seenIds.has(plugin.id)) throw new Error(`desktop third-party template: duplicate plugin id ${plugin.id}`)
    seenIds.add(plugin.id)
    if (seenPackages.has(plugin.package)) throw new Error(`desktop third-party template: duplicate package ${plugin.package}`)
    seenPackages.add(plugin.package)
  }
  const orders = plugins.map(plugin => plugin.order).sort((left, right) => left - right)
  for (const [index, order] of orders.entries()) {
    if (order !== index + 1) {
      throw new Error(`desktop third-party template: order must be contiguous from 1 (bundle order), position ${index + 1} is ${order}`)
    }
  }
  plugins.sort((left, right) => left.order - right.order)
  return { schemaVersion: 1, revision, targetFamilyVersion, plugins }
}

/** Load and validate the manifest from disk with an actionable error. */
export function loadThirdPartyPluginsLock(input: { readonly manifestPath: string }): ThirdPartyPluginsLock {
  const { manifestPath } = input
  if (!existsSync(manifestPath)) {
    throw new Error(`desktop third-party template: ${manifestPath} does not exist (the platform plugin manifest is a release input)`)
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown
  } catch (error) {
    throw new Error(`desktop third-party template: ${manifestPath} is not valid JSON: ${messageOf(error)}`)
  }
  return parseThirdPartyPluginsLock(raw)
}

/** Recursively key-sorted canonical JSON (stable against field/array-order edits). */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(entry => canonicalJson(entry)).join(',')}]`
  if (isRecord(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Manifest content hash (SHA-256 hex; one input of the template revision). */
export function thirdPartyManifestHash(lock: ThirdPartyPluginsLock): string {
  return createHash('sha256').update(canonicalJson(lock), 'utf8').digest('hex')
}

/**
 * Compare the manifest target family with the fork family version.
 *
 * One helper owns the compatibility-bump instruction so `package-target`,
 * `prepare-third-party-profile` and the template builder cannot drift.
 * @param targetFamilyVersion - `targetFamilyVersion` from the platform manifest.
 * @param familyVersion - Running fork/desktop family version.
 * @returns An actionable mismatch message, or undefined when they match.
 */
export function thirdPartyFamilyVersionMismatch(
  targetFamilyVersion: string,
  familyVersion: string,
): string | undefined {
  if (targetFamilyVersion === familyVersion) return undefined
  return `third-party plugin manifest targetFamilyVersion=${targetFamilyVersion} does not match the fork family version ${familyVersion}; `
    + 're-check the compatibility exemptions before bumping'
}

/** Inputs of the template revision (mirrors the platform formula). */
export interface ProfileTemplateRevisionInput {
  readonly familyVersion: string
  readonly manifestRevision: number
  readonly manifestHash: string
  readonly lockfileHash: string
}

/** `<familyVersion>-r<manifestRevision>-<content hash prefix 12>` (platform contract). */
export function computeThirdPartyProfileTemplateRevision(input: ProfileTemplateRevisionInput): string {
  const contentHash = createHash('sha256')
    .update(`${input.manifestHash}\n${input.lockfileHash}`, 'utf8')
    .digest('hex')
  return `${input.familyVersion}-r${input.manifestRevision}-${contentHash.slice(0, 12)}`
}

/** Enabled plugins in bundle order. */
function enabledPluginsInOrder(lock: ThirdPartyPluginsLock): ThirdPartyPlugin[] {
  return lock.plugins.filter(plugin => plugin.enabled)
}

/**
 * Render the template package.json: exact versions (GitHub assets as fixed
 * URLs) and the official web bundles followed by the enabled plugins' ids.
 * @param lock - Validated manifest.
 * @returns Profile manifest to write into the template.
 */
export function renderThirdPartyProfilePackageJson(lock: ThirdPartyPluginsLock): ProfilePackageJson {
  const enabled = enabledPluginsInOrder(lock)
  const dependencies: Record<string, string> = {}
  for (const plugin of enabled) {
    dependencies[plugin.package] = plugin.source.type === 'npm' ? plugin.version : plugin.source.url!
  }
  return {
    name: DESKTOP_PROFILE_NAME,
    private: true,
    dependencies,
    dsh: {
      profile: {
        bundles: [...PROFILE_TEMPLATES.web!.bundles, ...enabled.map(plugin => plugin.id)],
      },
    },
  }
}

/** Compatibility exemptions (`package@exactVersion` → allowed DSH versions). */
export function renderThirdPartyProfileCompatibility(lock: ThirdPartyPluginsLock): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const plugin of enabledPluginsInOrder(lock)) {
    const runtimeVersions = plugin.compatibility?.runtimeVersions
    if (runtimeVersions !== undefined && runtimeVersions.length > 0) {
      out[`${plugin.package}@${plugin.version}`] = [...runtimeVersions]
    }
  }
  return out
}

/** Command runner contract (production = pnpm; tests inject a fixture runner). */
export interface ThirdPartyProfileCommandRunner {
  run(
    command: string,
    args: readonly string[],
    options: { readonly cwd: string },
  ): { readonly status: number | null; readonly stdout: string; readonly stderr: string }
}

/** GitHub asset fetcher contract (production = fetch; tests inject fixture bytes). */
export type ThirdPartyArtifactFetcher = (url: string) => Promise<Uint8Array>

export interface BuildThirdPartyProfileTemplateOptions {
  /** Platform manifest path (`deploy/third-party-plugins.lock.json`). */
  readonly manifestPath: string
  /** Template output directory (replace atomically). */
  readonly outDir: string
  /** Running fork family version (must equal the manifest target). */
  readonly familyVersion: string
  /** Build-host npm registry (dependencies are installed at build time; runtime is offline). */
  readonly registryUrl: string
  readonly runner: ThirdPartyProfileCommandRunner
  readonly fetchArtifact?: ThirdPartyArtifactFetcher
}

export interface BuildThirdPartyProfileTemplateOutcome {
  readonly ok: boolean
  readonly outDir: string
  readonly failures: string[]
  readonly meta?: ProfileTemplateMeta
}

export interface VerifyThirdPartyProfileTemplateOptions {
  /** Template directory to verify (a prebuilt template or the default build output). */
  readonly templateDir: string
  /** Platform manifest the template must have been built from. */
  readonly manifestPath: string
  /** Running fork family version the template must be built for. */
  readonly familyVersion: string
}

export interface VerifyThirdPartyProfileTemplateOutcome {
  readonly ok: boolean
  readonly failures: string[]
  readonly meta?: ProfileTemplateMeta
}

/**
 * Verify a template against the platform manifest before a package ships it.
 *
 * This is the contract gate for `DSH_TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_DIR`:
 * the prebuilt template must come from exactly this manifest (revision, content
 * hash, enabled plugin snapshot, bundle order and installed versions), so a
 * stale or hand-built template can never widen or narrow the platform set.
 * @param options - Template directory, manifest path and family version.
 * @returns Success flag, actionable failures and the metadata read.
 */
export function verifyThirdPartyProfileTemplate(
  options: VerifyThirdPartyProfileTemplateOptions,
): VerifyThirdPartyProfileTemplateOutcome {
  const failures: string[] = []
  let lock: ThirdPartyPluginsLock
  let meta: ProfileTemplateMeta
  try {
    lock = loadThirdPartyPluginsLock({ manifestPath: options.manifestPath })
  } catch (error) {
    return { ok: false, failures: [messageOf(error)] }
  }
  try {
    meta = readProfileTemplateMeta(options.templateDir)
  } catch (error) {
    return { ok: false, failures: [messageOf(error)] }
  }
  const manifestMismatch = thirdPartyFamilyVersionMismatch(lock.targetFamilyVersion, options.familyVersion)
  if (manifestMismatch !== undefined) failures.push(manifestMismatch)
  if (meta.familyVersion !== options.familyVersion) {
    failures.push(`template familyVersion=${meta.familyVersion} does not match the fork family version ${options.familyVersion}`)
  }
  if (meta.manifestRevision !== lock.revision) {
    failures.push(`template manifestRevision=${meta.manifestRevision} does not match the manifest revision ${lock.revision}`)
  }
  const manifestHash = thirdPartyManifestHash(lock)
  if (meta.manifestHash !== manifestHash) {
    failures.push(`template manifestHash=${meta.manifestHash} does not match the manifest content hash ${manifestHash}`)
  }
  const expectedPlugins = enabledPluginsInOrder(lock).map(plugin => ({
    id: plugin.id,
    package: plugin.package,
    version: plugin.version,
    order: plugin.order,
    integrity: plugin.integrity,
  }))
  if (JSON.stringify(meta.plugins) !== JSON.stringify(expectedPlugins)) {
    failures.push('template plugin snapshot does not match the enabled manifest plugins')
  }
  const expectedBundles = renderThirdPartyProfilePackageJson(lock).dsh.profile.bundles
  if (meta.bundleOrder.length !== expectedBundles.length
    || meta.bundleOrder.some((entry, index) => entry !== expectedBundles[index])) {
    failures.push('template bundleOrder does not match the official bundles plus the enabled manifest order')
  }
  // The template files themselves must agree with the manifest: a metadata block
  // that claims the right versions cannot excuse a package.json full of ranges
  // or a compatibility file that grants extra exemptions.
  try {
    const rendered = renderThirdPartyProfilePackageJson(lock)
    const templateManifest = readTemplateJson(join(options.templateDir, PROFILE_TEMPLATE_PACKAGE_FILENAME), 'template package.json')
    if (!isRecord(templateManifest) || !sameStringRecord(templateManifest.dependencies, rendered.dependencies)) {
      failures.push('template package.json dependencies do not match the manifest exact versions')
    }
    const templateBundles = isRecord(templateManifest) && isRecord(templateManifest.dsh) && isRecord(templateManifest.dsh.profile)
      ? templateManifest.dsh.profile.bundles
      : undefined
    if (!Array.isArray(templateBundles)
      || templateBundles.length !== rendered.dsh.profile.bundles.length
      || templateBundles.some((entry, index) => entry !== rendered.dsh.profile.bundles[index])) {
      failures.push('template package.json bundles do not match the official bundles plus the enabled manifest order')
    }
    const compatibility = readTemplateJson(join(options.templateDir, PROFILE_TEMPLATE_COMPATIBILITY_FILENAME), 'template compatibility.json')
    const expectedCompatibility = renderThirdPartyProfileCompatibility(lock)
    if (!isExemptionRecord(compatibility)
      || JSON.stringify(sortedEntries(compatibility)) !== JSON.stringify(sortedEntries(expectedCompatibility))) {
      failures.push('template compatibility.json does not match the manifest exemptions')
    }
  } catch (error) {
    failures.push(messageOf(error))
  }
  try {
    verifyInstalledVersions(options.templateDir, lock)
  } catch (error) {
    failures.push(messageOf(error))
  }
  return failures.length === 0
    ? { ok: true, failures: [], meta }
    : { ok: false, failures }
}

/** Production asset fetch over the build host's network (HTTP non-2xx fails). */
export async function fetchThirdPartyArtifact(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/** Recompute an SRI digest over asset bytes (sha256-/sha512-). */
function assertIntegrity(bytes: Uint8Array, integrity: string, url: string): void {
  const separator = integrity.indexOf('-')
  const algorithm = integrity.slice(0, separator)
  const actual = `${algorithm}-${createHash(algorithm).update(bytes).digest('base64')}`
  if (actual !== integrity) {
    throw new Error(`desktop third-party template: GitHub asset integrity mismatch for ${url}: expected ${integrity}, got ${actual}`)
  }
}

/** Post-install check: every enabled plugin's installed version equals the manifest. */
function verifyInstalledVersions(templateDir: string, lock: ThirdPartyPluginsLock): void {
  for (const plugin of enabledPluginsInOrder(lock)) {
    const manifestPath = join(templateDir, PROFILE_TEMPLATE_NODE_MODULES, plugin.package, PROFILE_TEMPLATE_PACKAGE_FILENAME)
    if (!existsSync(manifestPath)) {
      throw new Error(`desktop third-party template: node_modules is missing ${plugin.package}@${plugin.version} (install result incomplete)`)
    }
    const installed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
    if (installed.version !== plugin.version) {
      throw new Error(`desktop third-party template: ${plugin.package} expected ${plugin.version}, installed ${String(installed.version)}`)
    }
  }
}

/** Read one template JSON file with an actionable label. */
function readTemplateJson(path: string, label: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch (error) {
    throw new Error(`desktop third-party template: ${label} is not valid JSON (${path}): ${messageOf(error)}`)
  }
}

/** Compare a manifest record against the rendered contract (key order is irrelevant). */
function sameStringRecord(actual: unknown, expected: Record<string, string>): boolean {
  if (!isRecord(actual)) return false
  const actualEntries = Object.entries(actual)
  if (actualEntries.some(([, value]) => typeof value !== 'string')) return false
  if (actualEntries.length !== Object.keys(expected).length) return false
  return actualEntries.every(([key, value]) => expected[key] === value)
}

/** Whether a record maps exact package@version keys to string-version arrays. */
function isExemptionRecord(value: unknown): value is Record<string, string[]> {
  return isRecord(value) && Object.values(value).every(entry =>
    Array.isArray(entry) && entry.every(version => typeof version === 'string'))
}

/** Sorted `[key, value]` view so exemption file key order cannot matter. */
function sortedEntries(record: Record<string, readonly string[]>): Array<[string, string[]]> {
  return Object.keys(record).sort().map(key => [key, [...record[key]!]] as [string, string[]])
}

/**
 * Build the Windows/desktop profile template from the platform manifest.
 *
 * Dependencies are installed on this build host (network at build time; the
 * shipped template is offline). The output directory is replaced atomically:
 * a failure leaves the previous template untouched and removes staging.
 * @param options - Manifest, output, family version, registry, command runner and optional fetcher.
 * @returns Success flag, failures (actionable text) and the written metadata.
 */
export async function buildThirdPartyProfileTemplate(
  options: BuildThirdPartyProfileTemplateOptions,
): Promise<BuildThirdPartyProfileTemplateOutcome> {
  const { outDir } = options
  let lock: ThirdPartyPluginsLock
  try {
    lock = loadThirdPartyPluginsLock({ manifestPath: options.manifestPath })
  } catch (error) {
    return { ok: false, outDir, failures: [messageOf(error)] }
  }
  const familyMismatch = thirdPartyFamilyVersionMismatch(lock.targetFamilyVersion, options.familyVersion)
  if (familyMismatch !== undefined) {
    return { ok: false, outDir, failures: [`desktop third-party template: ${familyMismatch}`] }
  }
  if (options.registryUrl.trim() === '') {
    return { ok: false, outDir, failures: ['desktop third-party template: registry is empty; template dependencies are installed at build time'] }
  }
  const packageJson = renderThirdPartyProfilePackageJson(lock)
  const compatibility = renderThirdPartyProfileCompatibility(lock)
  const manifestHash = thirdPartyManifestHash(lock)
  const stagingDir = `${outDir}.staging`
  const previousDir = `${outDir}.previous`
  const fetchArtifact = options.fetchArtifact ?? fetchThirdPartyArtifact
  try {
    rmSync(stagingDir, { recursive: true, force: true })
    rmSync(previousDir, { recursive: true, force: true })
    mkdirSync(stagingDir, { recursive: true })
    writeFileSync(join(stagingDir, PROFILE_TEMPLATE_PACKAGE_FILENAME), `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8')
    writeFileSync(join(stagingDir, 'pnpm-workspace.yaml'), PROFILE_WORKSPACE_YAML, 'utf8')
    writeFileSync(join(stagingDir, PROFILE_TEMPLATE_COMPATIBILITY_FILENAME), `${JSON.stringify(compatibility, null, 2)}\n`, 'utf8')

    // Integrity gate: pnpm records no integrity for a bare tarball URL, so the
    // GitHub release asset is verified independently before pnpm downloads it.
    for (const plugin of lock.plugins) {
      if (!plugin.enabled || plugin.source.type !== 'github-release') continue
      const url = plugin.source.url!
      let bytes: Uint8Array
      try {
        bytes = await fetchArtifact(url)
      } catch (error) {
        throw new Error(`desktop third-party template: fetching GitHub asset failed: ${url}: ${messageOf(error)}`)
      }
      assertIntegrity(bytes, plugin.integrity, url)
    }

    const lockfileOnly = options.runner.run(
      'pnpm',
      ['install', '--lockfile-only', '--ignore-scripts', `--registry=${options.registryUrl}`],
      { cwd: stagingDir },
    )
    if (lockfileOnly.status !== 0) {
      throw new Error(`desktop third-party template: pnpm install --lockfile-only failed: ${lockfileOnly.stderr.trim() || lockfileOnly.stdout.trim()}`)
    }
    const lockfilePath = join(stagingDir, PROFILE_TEMPLATE_LOCKFILE_FILENAME)
    if (!existsSync(lockfilePath)) {
      throw new Error('desktop third-party template: pnpm install --lockfile-only produced no pnpm-lock.yaml')
    }
    const install = options.runner.run(
      'pnpm',
      ['install', '--frozen-lockfile', '--prod', '--ignore-scripts', `--registry=${options.registryUrl}`],
      { cwd: stagingDir },
    )
    if (install.status !== 0) {
      throw new Error(`desktop third-party template: pnpm install --frozen-lockfile failed: ${install.stderr.trim() || install.stdout.trim()}`)
    }
    verifyInstalledVersions(stagingDir, lock)

    const lockfileHash = createHash('sha256').update(readFileSync(lockfilePath)).digest('hex')
    const meta: ProfileTemplateMeta = {
      schemaVersion: 1,
      revision: computeThirdPartyProfileTemplateRevision({
        familyVersion: options.familyVersion,
        manifestRevision: lock.revision,
        manifestHash,
        lockfileHash,
      }),
      familyVersion: options.familyVersion,
      manifestRevision: lock.revision,
      manifestHash,
      lockfileHash,
      bundleOrder: packageJson.dsh.profile.bundles,
      plugins: enabledPluginsInOrder(lock).map(plugin => ({
        id: plugin.id,
        package: plugin.package,
        version: plugin.version,
        order: plugin.order,
        integrity: plugin.integrity,
      })),
    }
    writeFileSync(join(stagingDir, PROFILE_TEMPLATE_META_FILENAME), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')

    if (existsSync(outDir)) renameSync(outDir, previousDir)
    renameSync(stagingDir, outDir)
    try {
      rmSync(previousDir, { recursive: true, force: true })
    } catch {
      // Best effort: a leftover `.previous` never wins over the new template.
    }
    return { ok: true, outDir, failures: [], meta }
  } catch (error) {
    try {
      rmSync(stagingDir, { recursive: true, force: true })
    } catch {
      // Best effort; the failure below is the actionable one.
    }
    if (existsSync(previousDir)) {
      try {
        if (!existsSync(outDir)) renameSync(previousDir, outDir)
        else rmSync(previousDir, { recursive: true, force: true })
      } catch {
        // Best effort; the failure below is the actionable one.
      }
    }
    return { ok: false, outDir, failures: [messageOf(error)] }
  }
}

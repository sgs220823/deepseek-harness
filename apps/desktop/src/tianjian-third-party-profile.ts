/**
 * TianJian desktop third-party plugin profile presetting (#145).
 *
 * The platform plugin manifest (`deploy/third-party-plugins.lock.json`, #142)
 * is the single source of the nine plugins' exact versions, bundle order and
 * compatibility exemptions. The Windows installer carries a profile template
 * built from that manifest at packaging time and laid out like a web profile
 * template (`package.json` + `pnpm-lock.yaml` + `node_modules` +
 * `compatibility.json` + `template-meta.json`).
 *
 * This module materializes the template into the desktop profile with the same
 * semantics as the web gateway preset (#141): staging + version stamp +
 * previous-layer backup. It never rewrites owner files — the seeded
 * `cordis.patch.yml` (account menu / disabled official rows), sessions and
 * workspaces live outside this layer, and plugin state is untouched. The
 * platform plugin set is authoritative: a different revision replaces the
 * plugin layer wholesale and retains the previous layer under
 * `.third-party-profile-previous` for rollback.
 *
 * The desktop side never relaxes a version or a compatibility exemption: the
 * template is copied verbatim, and a template built for another DSH family
 * version is rejected before the profile is touched.
 * @module @deepseek-ai/dsh-desktop/tianjian-third-party-profile
 */

import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** Resource directory (packaged) that carries the platform-generated template. */
export const TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR = 'third-party-profile-template'

/** Development override pointing at a template built by `prepare:third-party-profile`. */
export const TIANJIAN_THIRD_PARTY_PROFILE_DIR_ENV = 'DSH_TIANJIAN_THIRD_PARTY_PROFILE_DIR'

/**
 * Platforms whose packaged application carries the generated profile template.
 * The Windows installer is the only current delivery path; macOS packages ship
 * none. The packaging side mirrors this list in
 * `TIANJIAN_THIRD_PARTY_PROFILE_PLATFORMS` and a contract test pins the two.
 */
export const TIANJIAN_THIRD_PARTY_PROFILE_PLATFORMS: readonly NodeJS.Platform[] = ['win32']

/** Template metadata file (written by the build script; read by runtime + packaging). */
export const PROFILE_TEMPLATE_META_FILENAME = 'template-meta.json'

/** Template profile manifest file. */
export const PROFILE_TEMPLATE_PACKAGE_FILENAME = 'package.json'

/** Template pnpm lockfile. */
export const PROFILE_TEMPLATE_LOCKFILE_FILENAME = 'pnpm-lock.yaml'

/** Template compatibility exemptions (`package@version` → allowed DSH versions). */
export const PROFILE_TEMPLATE_COMPATIBILITY_FILENAME = 'compatibility.json'

/** Template installed plugin tree. */
export const PROFILE_TEMPLATE_NODE_MODULES = 'node_modules'

/**
 * Template pieces the runtime copies. `pnpm-workspace.yaml` is deliberately
 * absent: the desktop profile owns its pnpm settings (`initProfile` /
 * `migrateProfileSettings`), and the template's copy would drop the desktop
 * build allowlist.
 */
export const PROFILE_TEMPLATE_PIECES = [
  PROFILE_TEMPLATE_META_FILENAME,
  PROFILE_TEMPLATE_PACKAGE_FILENAME,
  PROFILE_TEMPLATE_LOCKFILE_FILENAME,
  PROFILE_TEMPLATE_COMPATIBILITY_FILENAME,
  PROFILE_TEMPLATE_NODE_MODULES,
] as const

/** Version stamp inside the desktop profile (written last, after a complete layer). */
export const THIRD_PARTY_PROFILE_STAMP_FILENAME = 'third-party-profile.json'

/** Staging directory inside the profile; sibling of `node_modules` so the swap stays atomic. */
export const THIRD_PARTY_PROFILE_STAGING_DIR = '.third-party-profile-staging'

/** Previous plugin-layer backup inside the profile (manual rollback + failure restore). */
export const THIRD_PARTY_PROFILE_PREVIOUS_DIR = '.third-party-profile-previous'

const EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const SRI = /^(sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/

/** One enabled plugin recorded in the template metadata (also the contract snapshot). */
export interface ProfileTemplatePlugin {
  readonly id: string
  readonly package: string
  readonly version: string
  readonly order: number
  readonly integrity: string
}

/** `template-meta.json` written by the build script and consumed by runtime/packaging. */
export interface ProfileTemplateMeta {
  readonly schemaVersion: 1
  readonly revision: string
  readonly familyVersion: string
  readonly manifestRevision: number
  readonly manifestHash: string
  readonly lockfileHash: string
  readonly bundleOrder: readonly string[]
  readonly plugins: readonly ProfileTemplatePlugin[]
}

/** Stamp written into the desktop profile after a complete materialization. */
export interface ThirdPartyProfileStamp {
  readonly schemaVersion: 1
  readonly revision: string
  readonly familyVersion: string
  readonly manifestRevision: number
  readonly manifestHash: string
  readonly lockfileHash: string
}

export interface ApplyThirdPartyProfileOptions {
  /** Template directory (packaged resources or the development override). */
  readonly templateDir: string
  /** DSH family version of the running application (`readDesktopRuntime().release.version`). */
  readonly runtimeVersion: string
  /** Diagnostic sink (default: silent); the desktop shell wires it to its log. */
  readonly log?: (message: string) => void
}

type JsonRecord = Record<string, unknown>

/** Revision identity shared by `template-meta.json` and the profile stamp. */
interface TemplateIdentity {
  readonly revision: string
  readonly familyVersion: string
  readonly manifestRevision: number
  readonly manifestHash: string
  readonly lockfileHash: string
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function requireString(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`desktop tianjian: ${where} must be a non-empty string`)
  }
  return value
}

function requireExactVersion(value: unknown, where: string): string {
  const text = requireString(value, where)
  if (!EXACT_VERSION.test(text)) {
    throw new Error(`desktop tianjian: ${where} "${text}" is not an exact version (latest/ranges would drift between ends)`)
  }
  return text
}

function readJson(path: string, label: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`desktop tianjian: ${label} cannot be read (${path}): ${messageOf(error)}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new Error(`desktop tianjian: ${label} is not valid JSON (${path}): ${messageOf(error)}`)
  }
}

/** Validate the revision identity both the template metadata and the stamp carry. */
function readTemplateIdentity(raw: JsonRecord, where: string): TemplateIdentity {
  const revision = requireString(raw.revision, `${where}.revision`)
  const familyVersion = requireExactVersion(raw.familyVersion, `${where}.familyVersion`)
  const manifestRevision = raw.manifestRevision
  if (typeof manifestRevision !== 'number' || !Number.isSafeInteger(manifestRevision) || manifestRevision < 1) {
    throw new Error(`desktop tianjian: ${where}.manifestRevision must be a positive integer`)
  }
  const manifestHash = requireString(raw.manifestHash, `${where}.manifestHash`)
  const lockfileHash = requireString(raw.lockfileHash, `${where}.lockfileHash`)
  for (const [name, hash] of [['manifestHash', manifestHash], ['lockfileHash', lockfileHash]] as const) {
    if (!SHA256_HEX.test(hash)) throw new Error(`desktop tianjian: ${where}.${name} must be a SHA-256 hex digest`)
  }
  return { revision, familyVersion, manifestRevision, manifestHash, lockfileHash }
}

/** Whether a template piece exists (directories for `node_modules`). */
function templatePieceExists(templateDir: string, piece: string): boolean {
  if (piece !== PROFILE_TEMPLATE_NODE_MODULES) return existsSync(join(templateDir, piece))
  try {
    return statSync(join(templateDir, piece)).isDirectory()
  } catch {
    return false
  }
}

/** Template pieces missing from a directory, in contract order (meta first). */
function missingTemplatePieces(templateDir: string): string[] {
  return PROFILE_TEMPLATE_PIECES.filter(piece => !templatePieceExists(templateDir, piece))
}

/**
 * Read and validate `template-meta.json`.
 *
 * Validation is intentionally strict about the parts the platform contract
 * fixes — exact plugin versions, integrity form, contiguous bundle order and
 * revision identity — so a corrupt or hand-edited installation fails loud
 * instead of materializing a looser set than the manifest authorized.
 * @param templateDir - Template directory.
 * @returns Normalized metadata (plugins sorted by order).
 * @throws When the file is missing, not JSON, or any field drifts from the contract.
 */
export function readProfileTemplateMeta(templateDir: string): ProfileTemplateMeta {
  const path = join(templateDir, PROFILE_TEMPLATE_META_FILENAME)
  const raw = readJson(path, PROFILE_TEMPLATE_META_FILENAME)
  if (!isRecord(raw)) throw new Error(`desktop tianjian: ${PROFILE_TEMPLATE_META_FILENAME} must be an object (${path})`)
  if (raw.schemaVersion !== 1) {
    throw new Error(`desktop tianjian: ${PROFILE_TEMPLATE_META_FILENAME} schemaVersion must be 1 (${path})`)
  }
  const identity = readTemplateIdentity(raw, PROFILE_TEMPLATE_META_FILENAME)
  if (!Array.isArray(raw.bundleOrder) || raw.bundleOrder.length === 0) {
    throw new Error(`desktop tianjian: ${PROFILE_TEMPLATE_META_FILENAME}.bundleOrder must be a non-empty array`)
  }
  const bundleOrder = raw.bundleOrder.map((entry, index) =>
    requireString(entry, `${PROFILE_TEMPLATE_META_FILENAME}.bundleOrder[${index}]`))
  if (!Array.isArray(raw.plugins) || raw.plugins.length === 0) {
    throw new Error(`desktop tianjian: ${PROFILE_TEMPLATE_META_FILENAME}.plugins must be a non-empty array`)
  }
  const plugins = raw.plugins.map((entry, index) => {
    const where = `${PROFILE_TEMPLATE_META_FILENAME}.plugins[${index}]`
    if (!isRecord(entry)) throw new Error(`desktop tianjian: ${where} must be an object`)
    const plugin: ProfileTemplatePlugin = {
      id: requireString(entry.id, `${where}.id`),
      package: requireString(entry.package, `${where}.package`),
      version: requireExactVersion(entry.version, `${where}.version`),
      order: typeof entry.order === 'number' && Number.isSafeInteger(entry.order) && entry.order >= 1
        ? entry.order
        : (() => { throw new Error(`desktop tianjian: ${where}.order must be a positive integer`) })(),
      integrity: requireString(entry.integrity, `${where}.integrity`),
    }
    if (!SRI.test(plugin.integrity)) {
      throw new Error(`desktop tianjian: ${where}.integrity must be SRI (sha512-…/sha256-…)`)
    }
    return plugin
  })
  const orders = plugins.map(plugin => plugin.order).sort((left, right) => left - right)
  for (const [index, order] of orders.entries()) {
    if (order !== index + 1) {
      throw new Error(`desktop tianjian: ${PROFILE_TEMPLATE_META_FILENAME}.plugins order must be contiguous from 1`)
    }
  }
  plugins.sort((left, right) => left.order - right.order)
  return { schemaVersion: 1, ...identity, bundleOrder, plugins }
}

/** Read the profile's version stamp; a broken stamp only means "re-materialize". */
function readStamp(profileDir: string, log?: (message: string) => void): ThirdPartyProfileStamp | undefined {
  const path = join(profileDir, THIRD_PARTY_PROFILE_STAMP_FILENAME)
  if (!existsSync(path)) return undefined
  try {
    const raw = readJson(path, THIRD_PARTY_PROFILE_STAMP_FILENAME)
    if (!isRecord(raw) || raw.schemaVersion !== 1) {
      throw new Error(`${THIRD_PARTY_PROFILE_STAMP_FILENAME} schemaVersion must be 1`)
    }
    return { schemaVersion: 1, ...readTemplateIdentity(raw, THIRD_PARTY_PROFILE_STAMP_FILENAME) }
  } catch (error) {
    log?.(`desktop tianjian: ${THIRD_PARTY_PROFILE_STAMP_FILENAME} is unreadable (${messageOf(error)}); re-presetting the plugin layer`)
    return undefined
  }
}

/** First disabled/incomplete plugin in a layer, as an actionable description. */
function findPluginMismatch(layerDir: string, meta: ProfileTemplateMeta): string | undefined {
  for (const plugin of meta.plugins) {
    const manifestPath = join(layerDir, PROFILE_TEMPLATE_NODE_MODULES, plugin.package, PROFILE_TEMPLATE_PACKAGE_FILENAME)
    if (!existsSync(manifestPath)) return `missing ${plugin.package}@${plugin.version}`
    try {
      const installed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown }
      if (installed.version !== plugin.version) {
        return `${plugin.package} is ${String(installed.version)}, expected ${plugin.version}`
      }
    } catch {
      return `${plugin.package} has an unreadable package.json`
    }
  }
  return undefined
}

/** Whether the profile already holds exactly this revision's complete layer. */
function layerComplete(profileDir: string, meta: ProfileTemplateMeta): boolean {
  if (!templatePieceExists(profileDir, PROFILE_TEMPLATE_NODE_MODULES)) return false
  if (!templatePieceExists(profileDir, PROFILE_TEMPLATE_LOCKFILE_FILENAME)) return false
  if (!templatePieceExists(profileDir, PROFILE_TEMPLATE_COMPATIBILITY_FILENAME)) return false
  return findPluginMismatch(profileDir, meta) === undefined
}

/** Read the profile manifest (absent is fine; unparsable is not). */
function readProfileManifest(profileDir: string): JsonRecord | undefined {
  const path = join(profileDir, PROFILE_TEMPLATE_PACKAGE_FILENAME)
  if (!existsSync(path)) return undefined
  const raw = readJson(path, 'package.json')
  if (!isRecord(raw)) throw new Error(`desktop tianjian: profile package.json must be an object (${path})`)
  return raw
}

/** Merge the template's dependency/bundle fields into the profile's own manifest. */
function mergedProfileManifest(existing: JsonRecord | undefined, template: JsonRecord, meta: ProfileTemplateMeta): JsonRecord {
  const dependencies = template.dependencies
  if (!isRecord(dependencies)) throw new Error('desktop tianjian: template package.json must carry string dependencies')
  const dependencySpecs = Object.fromEntries(Object.entries(dependencies).map(([name, spec]) => [
    name,
    requireString(spec, `template package.json dependencies.${name}`),
  ]))
  for (const plugin of meta.plugins) {
    if (!Object.hasOwn(dependencySpecs, plugin.package)) {
      throw new Error(`desktop tianjian: template package.json is missing dependency ${plugin.package}`)
    }
  }
  const profiles = isRecord(template.dsh) && isRecord(template.dsh.profile) ? template.dsh.profile : undefined
  const bundles = profiles?.bundles
  if (!Array.isArray(bundles)) {
    throw new Error('desktop tianjian: template package.json must carry string dsh.profile.bundles')
  }
  const bundleList = bundles.map((entry, index) =>
    requireString(entry, `template package.json dsh.profile.bundles[${index}]`))
  if (bundleList.length !== meta.bundleOrder.length || bundleList.some((entry, index) => entry !== meta.bundleOrder[index])) {
    throw new Error('desktop tianjian: template package.json bundles do not match template-meta.json bundleOrder')
  }
  const base = existing ?? {}
  const existingDsh = isRecord(base.dsh) ? base.dsh : {}
  const existingProfile = isRecord(existingDsh.profile) ? existingDsh.profile : {}
  return {
    ...base,
    name: typeof base.name === 'string' && base.name !== '' ? base.name : 'dsh-profile-desktop',
    private: true,
    dependencies: dependencySpecs,
    dsh: { ...existingDsh, profile: { ...existingProfile, bundles: [...bundleList] } },
  }
}

/** Copy the template layer into the profile's staging directory. */
function stageTemplate(templateDir: string, stagingDir: string, manifest: JsonRecord, meta: ProfileTemplateMeta): void {
  rmSync(stagingDir, { recursive: true, force: true })
  mkdirSync(stagingDir, { recursive: true })
  writeFileSync(join(stagingDir, PROFILE_TEMPLATE_PACKAGE_FILENAME), `${JSON.stringify(manifest, undefined, 2)}\n`, { mode: 0o600 })
  for (const piece of [PROFILE_TEMPLATE_LOCKFILE_FILENAME, PROFILE_TEMPLATE_COMPATIBILITY_FILENAME]) {
    cpSync(join(templateDir, piece), join(stagingDir, piece))
  }
  cpSync(join(templateDir, PROFILE_TEMPLATE_NODE_MODULES), join(stagingDir, PROFILE_TEMPLATE_NODE_MODULES), {
    recursive: true,
    dereference: false,
  })
  const mismatch = findPluginMismatch(stagingDir, meta)
  if (mismatch !== undefined) throw new Error(`desktop tianjian: template layer is incomplete: ${mismatch}`)
}

/** Layer entries swapped between the profile and the backup directory. */
const LAYER_ENTRIES = [
  PROFILE_TEMPLATE_NODE_MODULES,
  PROFILE_TEMPLATE_LOCKFILE_FILENAME,
  PROFILE_TEMPLATE_COMPATIBILITY_FILENAME,
  PROFILE_TEMPLATE_PACKAGE_FILENAME,
  THIRD_PARTY_PROFILE_STAMP_FILENAME,
] as const

/** Move entries back after a failed swap, collecting every restore failure. */
function restoreMovedEntries(entries: readonly string[], fromDir: string, toDir: string, failures: string[]): void {
  for (const entry of entries) {
    try {
      renameSync(join(fromDir, entry), join(toDir, entry))
    } catch (error) {
      failures.push(`${entry}: ${messageOf(error)}`)
    }
  }
}

/**
 * Atomically swap the staged layer in, keeping the previous layer as backup.
 * `stamp` joins the same transaction and is moved in last.
 * @throws After restoring every previous entry when the swap fails.
 */
function commitStagedLayer(profileDir: string, stagingDir: string, stamp: ThirdPartyProfileStamp): void {
  const previousDir = join(profileDir, THIRD_PARTY_PROFILE_PREVIOUS_DIR)
  rmSync(previousDir, { recursive: true, force: true })
  mkdirSync(previousDir, { recursive: true })
  writeFileSync(join(stagingDir, THIRD_PARTY_PROFILE_STAMP_FILENAME), `${JSON.stringify(stamp, undefined, 2)}\n`, { mode: 0o600 })
  const movedOut: string[] = []
  try {
    for (const entry of LAYER_ENTRIES) {
      const source = join(profileDir, entry)
      if (!existsSync(source)) continue
      renameSync(source, join(previousDir, entry))
      movedOut.push(entry)
    }
  } catch (error) {
    const failures: string[] = []
    restoreMovedEntries(movedOut, previousDir, profileDir, failures)
    throw new Error(`desktop tianjian: third-party profile swap failed while moving the current layer aside (${messageOf(error)})`
      + (failures.length === 0 ? '; the current layer was restored' : `; restore failures: ${failures.join('; ')}`))
  }
  const movedIn: string[] = []
  try {
    for (const entry of LAYER_ENTRIES) {
      renameSync(join(stagingDir, entry), join(profileDir, entry))
      movedIn.push(entry)
    }
  } catch (error) {
    const failures: string[] = []
    for (const entry of movedIn.reverse()) {
      try {
        rmSync(join(profileDir, entry), { recursive: true, force: true })
      } catch (restoreError) {
        failures.push(`${entry}: ${messageOf(restoreError)}`)
      }
    }
    restoreMovedEntries(movedOut, previousDir, profileDir, failures)
    throw new Error(`desktop tianjian: third-party profile swap failed (${messageOf(error)})`
      + (failures.length === 0 ? '; the previous layer was restored' : `; restore failures: ${failures.join('; ')}`))
  }
}

/**
 * Materialize the template into the desktop profile.
 *
 * - no stamp or different revision: stage a complete layer, move the previous
 *   layer aside as backup, swap the staged layer in, and write the stamp last;
 * - same revision with a complete layer: no-op (owner edits and disabled
 *   bundles stay as the user left them);
 * - same revision with a missing/incomplete layer: re-materialize;
 * - anything invalid (family version, template contents, profile manifest) is
 *   rejected before the profile is touched.
 * @param profileDir - Desktop profile directory (`DSH_HOME/profiles/desktop`).
 * @param options - Template directory + running DSH family version.
 * @throws When the template is invalid or the swap cannot complete (after restoring the previous layer).
 */
export function applyThirdPartyProfileTemplate(
  profileDir: string,
  options: ApplyThirdPartyProfileOptions,
): void {
  const meta = readProfileTemplateMeta(options.templateDir)
  if (meta.familyVersion !== options.runtimeVersion) {
    throw new Error(`desktop tianjian: third-party profile template familyVersion ${meta.familyVersion} does not match runtime ${options.runtimeVersion}; rebuild the template for this DSH family version`)
  }
  const stamp = readStamp(profileDir, options.log)
  if (stamp?.revision === meta.revision && layerComplete(profileDir, meta)) {
    options.log?.(`desktop tianjian: third-party profile ${meta.revision} is current; owner files are left untouched`)
    return
  }
  const existing = readProfileManifest(profileDir)
  const templateManifest = readJson(join(options.templateDir, PROFILE_TEMPLATE_PACKAGE_FILENAME), 'template package.json')
  if (!isRecord(templateManifest)) throw new Error('desktop tianjian: template package.json must be an object')
  const manifest = mergedProfileManifest(existing, templateManifest, meta)
  const stagingDir = join(profileDir, THIRD_PARTY_PROFILE_STAGING_DIR)
  try {
    stageTemplate(options.templateDir, stagingDir, manifest, meta)
    commitStagedLayer(profileDir, stagingDir, {
      schemaVersion: 1,
      revision: meta.revision,
      familyVersion: meta.familyVersion,
      manifestRevision: meta.manifestRevision,
      manifestHash: meta.manifestHash,
      lockfileHash: meta.lockfileHash,
    })
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
  options.log?.(`desktop tianjian: third-party profile preset ${meta.revision}`
    + (stamp?.revision === undefined ? '' : ` (previous ${stamp.revision})`))
}

/**
 * Restore the previous plugin layer kept by {@link applyThirdPartyProfileTemplate}.
 *
 * The current layer is swapped into `.third-party-profile-previous` in the same
 * transaction, so the restored layer stays inspectable and a later apply can
 * roll forward again. A missing or corrupt backup fails before the profile is
 * touched. A repeated preset with the restored template treats the layer as
 * current; a newer bundled template upgrades it again on the next start
 * because the platform plugin set is authoritative.
 * @param profileDir - Desktop profile directory (`DSH_HOME/profiles/desktop`).
 * @param log - Diagnostic sink (default: silent).
 * @returns The stamp of the restored layer.
 * @throws When no complete previous layer exists or the swap cannot complete
 *   (after restoring the layer that was current before the call).
 */
export function restoreThirdPartyProfileBackup(
  profileDir: string,
  log?: (message: string) => void,
): ThirdPartyProfileStamp {
  const previousDir = join(profileDir, THIRD_PARTY_PROFILE_PREVIOUS_DIR)
  const stamp = readStamp(previousDir, log)
  if (stamp === undefined) {
    throw new Error(`desktop tianjian: no previous third-party plugin layer to restore (${previousDir})`)
  }
  const missing = [PROFILE_TEMPLATE_PACKAGE_FILENAME, PROFILE_TEMPLATE_LOCKFILE_FILENAME,
    PROFILE_TEMPLATE_COMPATIBILITY_FILENAME, PROFILE_TEMPLATE_NODE_MODULES]
    .filter(piece => !templatePieceExists(previousDir, piece))
  if (missing.length > 0) {
    throw new Error(`desktop tianjian: the previous third-party plugin layer is incomplete: missing ${missing.join(', ')} (${previousDir})`)
  }
  const stagingDir = join(profileDir, THIRD_PARTY_PROFILE_STAGING_DIR)
  rmSync(stagingDir, { recursive: true, force: true })
  renameSync(previousDir, stagingDir)
  try {
    // The backup layer becomes the incoming layer; the current layer moves into
    // the backup directory inside the same transactional swap.
    commitStagedLayer(profileDir, stagingDir, stamp)
  } catch (error) {
    // commitStagedLayer restored the current layer. Put the old layer back into
    // the backup directory where possible so a retry can still restore it.
    try {
      if (existsSync(previousDir)) {
        for (const entry of LAYER_ENTRIES) {
          const from = join(stagingDir, entry)
          const to = join(previousDir, entry)
          if (!existsSync(to) && existsSync(from)) renameSync(from, to)
        }
      } else if (existsSync(stagingDir)) {
        renameSync(stagingDir, previousDir)
      }
    } catch {
      // The actionable swap error owns the report; the current layer is intact.
    }
    throw error
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
  log?.(`desktop tianjian: third-party profile rolled back to ${stamp.revision}`)
  return stamp
}

/**
 * Resolve the template directory the running application should preset from.
 *
 * Packaged Windows builds must carry the template generated from the platform
 * manifest: a missing or corrupt template fails startup instead of silently
 * running without the platform plugin set. Packaged builds for platforms that
 * carry no template (macOS) and development builds skip with a warning;
 * development can point at a generated template with
 * `DSH_TIANJIAN_THIRD_PARTY_PROFILE_DIR`.
 * @param packaged - Whether the application runs from a packaged build.
 * @param resourcesPath - Packaged resources directory (`process.resourcesPath`).
 * @param devDir - Development override (absolute template directory).
 * @param log - Warning sink (default: console).
 * @param platform - Host platform (tests pin it; Windows is the required end).
 * @returns Absolute template directory, or undefined when this build presets nothing.
 * @throws A packaged Windows build without a complete template, a relative
 *   development directory, or corrupt metadata.
 */
export function resolveTianjianThirdPartyProfileTemplateDir(
  packaged: boolean,
  resourcesPath: string,
  devDir: string | undefined,
  log: (message: string) => void = (message) => { console.warn(message) },
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (packaged) {
    const root = join(resourcesPath, TIANJIAN_THIRD_PARTY_PROFILE_RESOURCE_DIR)
    const missing = missingTemplatePieces(root)
    if (missing.length > 0) {
      const detail = `desktop tianjian: packaged third-party profile template is missing ${missing.join(', ')} (${root})`
      if (TIANJIAN_THIRD_PARTY_PROFILE_PLATFORMS.includes(platform)) {
        throw new Error(`${detail}; the Windows installer must carry the template built from the platform plugin manifest`)
      }
      log(`${detail}; third-party plugins are not preset`)
      return undefined
    }
    readProfileTemplateMeta(root)
    return root
  }
  const value = devDir?.trim()
  if (value === undefined || value === '') {
    log(`desktop tianjian: ${TIANJIAN_THIRD_PARTY_PROFILE_DIR_ENV} is not set; third-party plugins are not preset`)
    return undefined
  }
  if (!isAbsolute(value)) {
    throw new Error(`desktop tianjian: ${TIANJIAN_THIRD_PARTY_PROFILE_DIR_ENV} must be an absolute directory`)
  }
  const missing = missingTemplatePieces(value)
  if (missing.length > 0) {
    log(`desktop tianjian: ${TIANJIAN_THIRD_PARTY_PROFILE_DIR_ENV} is missing ${missing.join(', ')} (${value}); third-party plugins are not preset`)
    return undefined
  }
  readProfileTemplateMeta(value)
  return value
}

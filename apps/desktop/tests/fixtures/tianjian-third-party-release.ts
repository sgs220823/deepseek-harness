/** Release inputs that satisfy the Windows third-party profile template requirements (#145). */

import { fileURLToPath } from 'node:url'

/** Snapshot of the platform manifest (`deploy/third-party-plugins.lock.json` at #142). */
export const TIANJIAN_THIRD_PARTY_MANIFEST_FIXTURE = fileURLToPath(new URL('./third-party-plugins.lock.json', import.meta.url))

/** Complete template fixture (the shape `prepare:third-party-profile` produces). */
export const TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE = fileURLToPath(new URL('./third-party-profile-template', import.meta.url))

/** Environment fields that a Windows packaging configuration must carry. */
export const THIRD_PARTY_RELEASE_ENVIRONMENT = Object.freeze({
  DSH_TIANJIAN_THIRD_PARTY_PLUGINS_LOCK: TIANJIAN_THIRD_PARTY_MANIFEST_FIXTURE,
  DSH_TIANJIAN_THIRD_PARTY_PROFILE_TEMPLATE_DIR: TIANJIAN_THIRD_PARTY_PROFILE_FIXTURE,
})

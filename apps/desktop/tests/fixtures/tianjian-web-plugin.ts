/**
 * Shared packaging fixture (spec #126, ticket #132): the release settings require
 * an absolute, complete `tianjian-web` package directory. Tests that build an
 * Electron Builder configuration point at this checked-in fixture instead of
 * fabricating absolute host paths.
 * @module @deepseek-ai/dsh-desktop/tests/fixtures/tianjian-web-plugin
 */

import { fileURLToPath } from 'node:url'

export const TIANJIAN_WEB_PLUGIN_FIXTURE = fileURLToPath(new URL('./tianjian-web-plugin', import.meta.url))

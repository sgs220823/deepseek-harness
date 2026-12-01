/**
 * TianJian gateway-origin resolution (spec #126): the build-time origin is the
 * only source (packaged builds fail without it, development falls back to the
 * local dev gateway), and the value must be a bare http(s) origin.
 * @module @deepseek-ai/dsh-desktop/tests/tianjian-gateway
 */

import { describe, expect, it } from 'vitest'
import { DEV_TIANJIAN_GATEWAY_ORIGIN, resolveTianjianGatewayOrigin } from '../src/tianjian-gateway.ts'
import { TIANJIAN_GATEWAY_ORIGIN_CASES } from './fixtures/tianjian-gateway-cases.ts'

describe('resolveTianjianGatewayOrigin', () => {
  it('falls back to the development gateway when unpackaged and unset', () => {
    expect(resolveTianjianGatewayOrigin(undefined, false)).toBe(DEV_TIANJIAN_GATEWAY_ORIGIN)
    expect(resolveTianjianGatewayOrigin('   ', false)).toBe(DEV_TIANJIAN_GATEWAY_ORIGIN)
  })

  it('fails a packaged build without the build-time origin', () => {
    expect(() => resolveTianjianGatewayOrigin(undefined, true)).toThrow('DSH_TIANJIAN_GATEWAY_URL')
    expect(() => resolveTianjianGatewayOrigin('  ', true)).toThrow('DSH_TIANJIAN_GATEWAY_URL')
  })

  it.each(TIANJIAN_GATEWAY_ORIGIN_CASES)('matches the shared packaging fixture: $value', ({ value, origin, error }) => {
    if (origin !== undefined) expect(resolveTianjianGatewayOrigin(value, true)).toBe(origin)
    else expect(() => resolveTianjianGatewayOrigin(value, true)).toThrow(error)
  })
})

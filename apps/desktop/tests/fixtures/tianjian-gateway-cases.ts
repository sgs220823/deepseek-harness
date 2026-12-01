/**
 * Shared TianJian gateway-origin fixtures (spec #126): the TypeScript runtime
 * validator and the packaging `.mjs` validator cannot import each other, so both
 * suites run this one table to keep accept/reject decisions and messages aligned.
 * @module @deepseek-ai/dsh-desktop/tests/fixtures/tianjian-gateway-cases
 */

export interface TianjianGatewayOriginCase {
  /** Raw `DSH_TIANJIAN_GATEWAY_URL` value. */
  readonly value: string
  /** Normalized origin when the value is accepted. */
  readonly origin?: string
  /** Expected message pattern when the value is rejected. */
  readonly error?: RegExp
}

export const TIANJIAN_GATEWAY_ORIGIN_CASES: readonly TianjianGatewayOriginCase[] = [
  { value: 'http://gateway.internal:8080/', origin: 'http://gateway.internal:8080' },
  { value: ' HTTP://Gateway.Internal:8080 ', origin: 'http://gateway.internal:8080' },
  { value: 'https://gateway.internal', origin: 'https://gateway.internal' },
  { value: 'ftp://gateway.internal:8080', error: /http\/https/u },
  { value: 'ws://gateway.internal:8080', error: /http\/https/u },
  { value: 'http://gateway.internal:8080/login', error: /bare gateway origin/u },
  { value: 'http://gateway.internal:8080?tenant=1', error: /bare gateway origin/u },
  { value: 'http://gateway.internal:8080#portal', error: /bare gateway origin/u },
  { value: 'http://user:secret@gateway.internal:8080', error: /bare gateway origin/u },
  { value: 'not a url', error: /valid URL/u },
]

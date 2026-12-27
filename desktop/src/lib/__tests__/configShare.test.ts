import { describe, expect, it } from 'vitest'
import { encodeConfigPayload, decodeConfigPayload, validateConfigPayload, parseDeepLinkUrl } from '../configShare'
import type { ShareableConfig } from '../../types/configShare'

const config: ShareableConfig = {
  version: 1,
  source: 'admin',
  timestamp: Date.now(),
  config: { providers: [{
    presetId: 'anthropic',
    name: 'Test Provider',
    baseUrl: 'https://api.test.com',
    apiFormat: 'anthropic',
    models: { main: 'opus', haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' },
  }] },
}

describe('configShare', () => {
  it('encodes and decodes URL-safe payloads', () => {
    const encoded = encodeConfigPayload(config)
    expect(encoded).not.toMatch(/[+/=]/)
    expect(decodeConfigPayload(encoded)).toEqual(config)
  })

  it('decodes a v1 config link compressed with pako 3.0.2', () => {
    // The ab964b3ba desktop lock pins the encoder. Decode independently of link expiry.
    const payload =
      'eJxdj7FuAkEMRH8lmnoF4aSAtB8QiS4FVIjCuTOcBbterX006P492nAVbjyWZt7ITzy4mmhG3ASYTrVnRNCQ' +
      'JCPAJbE5pYK42W13Xfe1_WwT0Gu-yBXxiVL1IQNXQzy1i419PzRI9rFqkR4BmVLjHtj842cJIOCXjI_1jojR' +
      'vVhcr6nIytl81WtCABX51prI33hJB75bq08kGRFaJkPASHKbGu5_t49y5hZeRHgZF_88n-f5DzxIVkM'
    const parsed = parseDeepLinkUrl(`echoflowcode://config/import?v=1&data=${payload}`)
    expect(parsed?.action).toBe('config/import')
    expect(decodeConfigPayload(parsed!.params.get('data')!)).toEqual({ ...config, timestamp: Date.UTC(2026, 0, 1) })
  })

  it('parses config import links', () => {
    const parsed = parseDeepLinkUrl(`echoflowcode://config/import?v=1&data=${encodeConfigPayload(config)}`)
    expect(parsed?.action).toBe('config/import')
    expect(parsed?.params.get('v')).toBe('1')
    expect(decodeConfigPayload(parsed!.params.get('data')!)).toEqual(config)
  })

  it('rejects unsupported versions, malformed providers, and future timestamps', () => {
    expect(validateConfigPayload({ ...config, version: 9 }).valid).toBe(false)
    expect(validateConfigPayload({ ...config, timestamp: Date.now() + 6 * 60_000 }).valid).toBe(false)
    expect(validateConfigPayload({ ...config, config: { providers: [{ ...config.config.providers[0], baseUrl: 'javascript:alert(1)' }] } }).valid).toBe(false)
  })

  it('rejects credentials even when nested in provider configuration', () => {
    const payload = { ...config, config: { providers: [{ ...config.config.providers[0], imageGeneration: { model: 'image', apiKey: 'secret' } }] } }
    expect(validateConfigPayload(payload).error).toBe('contains_secrets')
  })
})
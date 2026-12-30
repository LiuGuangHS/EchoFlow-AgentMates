import { describe, expect, it } from 'vitest'
import { compatibilityForm, parseAnthropicBudgetForm, parseCompatibilityForm, pickOutputBudget, readCompatibilityEditorJson, readCompatibilityJson, writeCompatibilityJson, PROVIDER_OUTPUT_BUDGET_ENV_KEY } from './providerRequestCompatibility'

describe('provider compatibility editor contract', () => {
  it('preserves the saved probe comparison until a budget is changed or cleared', () => {
    const options = { serviceTier: 'flex' as const, futureOption: { keep: true } }
    const saved = { maxOutputTokens: 512, outputTokenLimit: 1024, ...options }
    const form = compatibilityForm(saved)
    // ProviderSettings compares this serialization to choose the saved-provider probe.
    expect(JSON.stringify(parseCompatibilityForm(form))).toBe(JSON.stringify(saved))
    expect(parseCompatibilityForm({ ...form, maxOutputTokens: '128' })).toEqual({ ...saved, maxOutputTokens: 128 })
    expect(parseCompatibilityForm({ ...form, maxOutputTokens: '', outputTokenLimit: ' ' })).toEqual(options)
  })
  it('preserves unknown config and env values through a form edit', () => {
    const original = { sampling: 'unsupported' as const, futureCapability: { value: 1 } }
    const value = parseCompatibilityForm({ ...compatibilityForm(original), maxOutputTokens: '48000' })
    const settings = writeCompatibilityJson({ env: { UNKNOWN: 'keep' }, futureSetting: true }, value)
    expect(settings).toEqual({ requestCompatibility: { ...original, maxOutputTokens: 48000 }, env: { UNKNOWN: 'keep', [PROVIDER_OUTPUT_BUDGET_ENV_KEY]: '48000' }, futureSetting: true })
  })
  it.each(['0', '-1', '1.5', 'NaN', '1e5', '9007199254740992'])('rejects invalid budget %s', value => {
    expect(() => parseCompatibilityForm({ ...compatibilityForm(), maxOutputTokens: value })).toThrow()
  })
  it('clearing removes the mirrored env while keeping unknown env values', () => {
    expect(writeCompatibilityJson({ requestCompatibility: { maxOutputTokens: 32 }, env: { [PROVIDER_OUTPUT_BUDGET_ENV_KEY]: '32', UNKNOWN: 'keep' } }, undefined)).toEqual({ env: { UNKNOWN: 'keep' } })
  })
  it('allows raw env budget editing while preserving other provider options', () => {
    const settings = writeCompatibilityJson({}, { maxOutputTokens: 32, sampling: 'unsupported' })
    const next = { ...settings, env: { [PROVIDER_OUTPUT_BUDGET_ENV_KEY]: '64' } }
    expect(readCompatibilityEditorJson(next, JSON.stringify(settings))).toEqual({ maxOutputTokens: 64, sampling: 'unsupported' })
    expect(readCompatibilityEditorJson({ ...settings, env: {} }, JSON.stringify(settings))).toEqual({ sampling: 'unsupported' })
  })
  it('clears a whitespace-only env budget without changing the endpoint or other request options', () => {
    const env = { ANTHROPIC_BASE_URL: 'https://gateway.invalid/custom/v4?route=west', CUSTOM: 'keep' }
    const options = { serviceTier: 'flex' as const, outputTokenLimit: 1024, futureOption: { keep: true } }
    const previous = writeCompatibilityJson({ env }, { ...options, maxOutputTokens: 512 })
    const edited = { ...previous, env: { ...env, [PROVIDER_OUTPUT_BUDGET_ENV_KEY]: '  \t' } }
    const value = readCompatibilityEditorJson(edited, JSON.stringify(previous))
    expect(value).toEqual(options)
    expect(writeCompatibilityJson(edited, value)).toEqual({ env, requestCompatibility: options })
  })
  it('explicit provider object deletion overrides a stale mirrored budget', () => {
    const settings = writeCompatibilityJson({}, { maxOutputTokens: 32 })
    expect(readCompatibilityEditorJson({ env: settings.env }, JSON.stringify(settings))).toBeUndefined()
  })
  it('rejects unknown service tiers in the JSON editor', () => {
    expect(readCompatibilityJson({ serviceTier: 'flex' })).toEqual({ serviceTier: 'flex' })
    expect(() => readCompatibilityJson({ serviceTier: 'invalid' })).toThrow('settings.providers.compatibilityJsonError')
  })
  it('accepts only boolean client identity preferences in raw JSON', () => {
    for (const omitClientIdentity of [true, false]) {
      expect(readCompatibilityJson({ omitClientIdentity })).toEqual({ omitClientIdentity })
    }
    for (const omitClientIdentity of ['true', 'false', 1, 0, null, {}]) {
      expect(() => readCompatibilityJson({ omitClientIdentity })).toThrow('settings.providers.compatibilityJsonError')
    }
  })
  it('keeps client identity on the provider and strips the derived policy from settings JSON', () => {
    const settings = { env: { CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY: 'omit', OTHER: 'keep' } }
    const options = { omitClientIdentity: true, maxOutputTokens: 512, serviceTier: 'flex' as const }
    const parsed = parseCompatibilityForm(compatibilityForm(options))
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(options))
    const saved = writeCompatibilityJson(settings, parsed)
    expect(saved).toEqual({
      requestCompatibility: options, env: { OTHER: 'keep', [PROVIDER_OUTPUT_BUDGET_ENV_KEY]: '512' },
    })
    expect(writeCompatibilityJson(settings, undefined)).toEqual({ env: { OTHER: 'keep' } })
    expect(settings.env.CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY).toBe('omit')
  })
  it('validates known raw options without discarding unknown keys', () => {
    expect(readCompatibilityJson({ outputTokenField: 'omit', future: 1 })).toEqual({ outputTokenField: 'omit', future: 1 })
    for (const value of [{ sampling: false }, { maxOutputTokens: '32' }, { outputTokenField: 'max_output_tokens' }, []]) expect(() => readCompatibilityJson(value)).toThrow()
  })
})

describe('Anthropic request compatibility', () => {
  it('keeps the client identity opt-out through Anthropic form and JSON edits while filtering stale controls', () => {
    for (const saved of [{ omitClientIdentity: true, maxOutputTokens: 4096 }, { maxOutputTokens: 4096, omitClientIdentity: true }]) {
      const mixed = { ...saved, sampling: 'unsupported' as const, outputTokenLimit: 8000 }
      const form = compatibilityForm(mixed)
      expect(JSON.stringify(parseAnthropicBudgetForm(form))).toBe(JSON.stringify(saved))
      expect(JSON.stringify(pickOutputBudget(readCompatibilityJson(mixed)))).toBe(JSON.stringify(saved))
      expect(parseAnthropicBudgetForm({ ...form, maxOutputTokens: '' })).toEqual({ omitClientIdentity: true })
    }
    expect(pickOutputBudget({ omitClientIdentity: false })).toBeUndefined()
  })
  it('keeps the reply output budget and drops every advanced compat option', () => {
    const form = compatibilityForm({ maxOutputTokens: 64000, outputTokenLimit: 8000, sampling: 'unsupported', outputTokenField: 'max_tokens', futureOption: { keep: true } })
    expect(parseAnthropicBudgetForm(form)).toEqual({ maxOutputTokens: 64000 })
  })
  it('returns undefined when the budget is blank even if stale options remain', () => {
    expect(parseAnthropicBudgetForm(compatibilityForm({ sampling: 'unsupported' }))).toBeUndefined()
  })
  it.each(['0', '-3', '1.5', 'NaN', '1e5'])('rejects invalid budget %s', value => {
    expect(() => parseAnthropicBudgetForm({ ...compatibilityForm(), maxOutputTokens: value })).toThrow()
  })
})

describe('pickOutputBudget', () => {
  it('reduces a parsed object to the budget alone', () => {
    expect(pickOutputBudget({ maxOutputTokens: 4096, reasoning: 'unsupported' })).toEqual({ maxOutputTokens: 4096 })
  })
  it('drops objects that carry no budget', () => {
    expect(pickOutputBudget({ reasoning: 'unsupported' })).toBeUndefined()
    expect(pickOutputBudget(undefined)).toBeUndefined()
  })
})

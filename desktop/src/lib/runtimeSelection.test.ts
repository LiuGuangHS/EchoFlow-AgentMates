import { describe, expect, it } from 'vitest'
import {
  legacyRuntimeTarget, matchesProviderIntent, normalizeRuntimeSelection, providerIntent, reconcileRuntimeSelection,
  resolveDefaultRuntimeSelection, resolveProviderRuntimeModelId, resolveProviderSlotModelId, setProviderIntent,
} from './runtimeSelection'
import type { SavedProvider } from '../types/provider'

describe('normalizeRuntimeSelection', () => {
  it('normalizes an old ChatGPT effort against its model without downgrading supported choices', () => {
    expect(normalizeRuntimeSelection({ providerId: 'openai-official', modelId: 'gpt-5.5', effortLevel: 'max' }))
      .toEqual({ providerId: 'openai-official', modelId: 'gpt-5.5', effortLevel: 'medium' })
    const futureModel = { providerId: 'openai-official', modelId: 'future-catalog-model', effortLevel: 'max' as const }
    expect(normalizeRuntimeSelection(futureModel)).toBe(futureModel)
  })
  it.each([
    ['Claude Official', null],
    ['ChatGPT Official', 'openai-official'],
  ])('keeps xhigh for %s', (_name, providerId) => {
    const selection = {
      providerId,
      modelId: providerId ? 'gpt-5.6-sol' : 'claude-opus-4-8',
      effortLevel: 'xhigh' as const,
    }

    expect(normalizeRuntimeSelection(selection)).toBe(selection)
  })

  it('preserves xhigh for a Claude-compatible custom provider', () => {
    expect(normalizeRuntimeSelection({
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'xhigh',
    })).toEqual({
      providerId: 'kimi-provider',
      modelId: 'k3',
      effortLevel: 'xhigh',
    })
  })

  it('does not apply vendor-specific aliases or denies to compatible providers', () => {
    expect(normalizeRuntimeSelection({
      providerId: 'deepseek-provider',
      modelId: 'deepseek-v4-pro',
      effortLevel: 'medium',
    }, 'anthropic')).toEqual({
      providerId: 'deepseek-provider',
      modelId: 'deepseek-v4-pro',
      effortLevel: 'medium',
    })

    expect(normalizeRuntimeSelection({
      providerId: 'minimax-provider',
      modelId: 'MiniMax-M3[1m]',
      effortLevel: 'high',
    }, 'anthropic')).toEqual({
      providerId: 'minimax-provider',
      modelId: 'MiniMax-M3[1m]',
      effortLevel: 'high',
    })

    expect(normalizeRuntimeSelection({
      providerId: 'custom-provider',
      modelId: 'future-model',
      effortLevel: 'high',
    }, 'openai_responses')).toEqual({
      providerId: 'custom-provider',
      modelId: 'future-model',
      effortLevel: 'high',
    })
  })

  it('preserves unknown persisted selections until their provider protocol is available', () => {
    const selection = {
      providerId: 'custom-provider',
      modelId: 'relay-specific-model',
      effortLevel: 'high' as const,
    }

    expect(normalizeRuntimeSelection(selection)).toBe(selection)
  })

  it('uses the GLM 5.3 standard API default for an unsupported global effort', () => {
    expect(normalizeRuntimeSelection({
      providerId: 'zhipu-provider',
      modelId: 'glm-5.3-flash[1m]',
      effortLevel: 'medium',
    }, 'anthropic', 'zhipu_standard_api')).toEqual({
      providerId: 'zhipu-provider',
      modelId: 'glm-5.3-flash[1m]',
      effortLevel: 'max',
    })

    expect(normalizeRuntimeSelection({
      providerId: 'zhipu-plan-provider',
      modelId: 'glm-5.3-flash[1m]',
      effortLevel: 'xhigh',
    }, 'anthropic', 'zhipu_coding_plan')).toEqual({
      providerId: 'zhipu-plan-provider',
      modelId: 'glm-5.3-flash[1m]',
      effortLevel: 'xhigh',
    })
  })

  it('uses the Grok model default when xhigh is unsupported', () => {
    expect(normalizeRuntimeSelection({
      providerId: 'grok-official',
      modelId: 'grok-4.5',
      effortLevel: 'xhigh',
    })).toEqual({
      providerId: 'grok-official',
      modelId: 'grok-4.5',
      effortLevel: 'high',
    })
  })

  it('keeps xhigh for Grok models that support it', () => {
    expect(normalizeRuntimeSelection({
      providerId: 'grok-official',
      modelId: 'grok-4.7',
      effortLevel: 'xhigh',
    })).toEqual({
      providerId: 'grok-official',
      modelId: 'grok-4.7',
      effortLevel: 'xhigh',
    })
    expect(normalizeRuntimeSelection({
      providerId: 'grok-official',
      modelId: 'grok-4.6',
      effortLevel: 'xhigh',
    })).toEqual({
      providerId: 'grok-official',
      modelId: 'grok-4.6',
      effortLevel: 'xhigh',
    })
  })

  it('keeps effort for Grok models only known from the live catalog', () => {
    expect(normalizeRuntimeSelection({
      providerId: 'grok-official',
      modelId: 'grok-next-preview',
      effortLevel: 'medium',
    })).toEqual({
      providerId: 'grok-official',
      modelId: 'grok-next-preview',
      effortLevel: 'medium',
    })
  })
})


describe('provider 1M runtime selection', () => {
  const provider: SavedProvider = {
    id: 'provider', name: 'Provider', presetId: 'custom', apiKey: 'fixture',
    baseUrl: 'http://127.0.0.1:9999', apiFormat: 'anthropic',
    models: { main: ' main-model ', haiku: 'fast-model', sonnet: 'balanced-model', opus: 'large-model' },
    model1mSupport: { main: true, fable: false, haiku: false, sonnet: true, opus: false },
  }

  it.each(['main-key', 'dedicated-key', 'dedicated-legacy'] as const)(
    'pins a projected %s independently from a custom key or a model catalog', accountRoute => {
      const custom = { ...provider, presetId: 'echoflowai', hasApiKey: true, hasModelCatalog: false, apiKey: '' }
      const paired = { ...custom, accountRoute, editRevision: 'a'.repeat(64) }
      const choice = { providerId: paired.id, modelId: 'main-model' }
      const intent = providerIntent(paired)
      expect(providerIntent(custom)).toBe('ordinary')
      expect(typeof intent).toBe('object')
      setProviderIntent(choice, intent)
      expect(matchesProviderIntent(choice, { ...paired })).toBe(true)
      expect(matchesProviderIntent(choice, custom)).toBe(false)
      expect(matchesProviderIntent(choice, { ...paired, editRevision: 'b'.repeat(64) })).toBe(false)
      expect(matchesProviderIntent(choice, { ...paired, accountRoute: 'main-free' })).toBe(false)
    },
  )

  it.each(['main', 'dedicated'] as const)('keeps the local %s Key version even without an editor revision', endpoint => {
    const source = {
      kind: 'echoflow-token' as const, endpoint, tokenId: 'fixture', tokenName: 'fixture', keyRevision: 'before',
      ...(endpoint === 'dedicated' && { personal: true as const }),
    }
    const choice = { providerId: provider.id, modelId: 'main-model' }
    setProviderIntent(choice, providerIntent({ ...provider, credentialSource: source }))
    expect(matchesProviderIntent(choice, { ...provider, credentialSource: { ...source } })).toBe(true)
    expect(matchesProviderIntent(choice, { ...provider, credentialSource: { ...source, keyRevision: 'after' } })).toBe(false)
    expect(JSON.stringify(choice)).not.toContain('before')
  })

  it.each([true, false, undefined])('resolves Fable 1M support %s for selection and restoration', (enabled) => {
    const relay: SavedProvider = {
      ...provider,
      models: { ...provider.models, fable: 'claude-fable-5-1[1m]' },
      model1mSupport: enabled === undefined ? undefined : { ...provider.model1mSupport!, fable: enabled },
    }
    const modelId = enabled === false ? 'claude-fable-5-1' : 'claude-fable-5-1[1m]'
    expect(resolveProviderSlotModelId(relay, 'fable')).toBe(modelId)
    expect(resolveProviderRuntimeModelId(relay, 'claude-fable-5-1')).toBe(modelId)
    expect(resolveDefaultRuntimeSelection(relay.id, relay.name, [relay], 'claude-fable-5-1'))
      .toEqual({ providerId: relay.id, modelId })
  })

  it('preserves exact projected and older LAN account IDs across slot changes and restores', () => {
    const projected = { ...provider, hasModelCatalog: true }
    const legacy = {
      ...provider,
      credentialSource: {
        kind: 'echoflowsihub-app-oauth' as const, subject: 'fixture', bindingId: 'fixture',
        models: [
          { id: 'main-model', protocol: 'anthropic_messages' as const },
          { id: 'unmapped', protocol: 'openai_responses' as const },
        ],
      },
    }
    for (const account of [projected, legacy]) {
      for (const modelId of ['main-model', 'unmapped']) {
        const runtime = { providerId: account.id, modelId, effortLevel: 'xhigh' as const }
        const context = { providers: [account], activeId: account.id, hasLoadedProviders: true }
        expect(resolveDefaultRuntimeSelection(account.id, null, [account], modelId)).toEqual({ providerId: account.id, modelId })
        expect(reconcileRuntimeSelection(runtime, context)).toBe(runtime)
      }
    }
  })

  it('clears a suppressed effort from restored sessions and keeps supported GPT levels', () => {
    const saved = { ...provider, disableExperimentalBetas: true }
    const context = { providers: [saved], activeId: saved.id, hasLoadedProviders: true }
    const selection = { providerId: saved.id, modelId: 'unmapped', effortLevel: 'high' as const }
    expect(reconcileRuntimeSelection(selection, context)).toEqual({ providerId: saved.id, modelId: 'unmapped' })
    const gpt = { ...selection, modelId: 'gpt-5.5' }
    expect(reconcileRuntimeSelection(gpt, context)).toBe(gpt)
  })

  it('uses matching default metadata only for its own projected provider and model', () => {
    const projected = { ...provider, hasModelCatalog: true }
    const other = { ...projected, id: 'other' }
    const selection = { providerId: provider.id, modelId: 'extra', effortLevel: 'high' as const }
    const context = {
      providers: [projected, other], hasLoadedProviders: true, activeId: provider.id, currentModelId: 'extra',
      currentModel: { id: 'extra', name: 'Extra', description: '', context: '', supportedReasoningEfforts: [] },
      defaultEffortLevel: 'high' as const,
    }
    const expected = { providerId: provider.id, modelId: 'extra' }
    expect(reconcileRuntimeSelection(selection, context)).toEqual(expected)
    expect(reconcileRuntimeSelection({ providerId: 'deleted', modelId: 'old' }, context)).toEqual(expected)
    for (const choice of [{ ...selection, providerId: other.id }, { ...selection, modelId: 'other' }]) {
      expect(reconcileRuntimeSelection(choice, context)).toBe(choice)
    }
  })

  it('does not carry the previous provider model into a newly activated projected account', () => {
    const account = { ...provider, hasModelCatalog: true }
    expect(resolveDefaultRuntimeSelection(account.id, 'Previous provider', [account], 'previous-only'))
      .toEqual({ providerId: account.id, modelId: 'main-model[1m]' })
    expect(resolveDefaultRuntimeSelection(account.id, account.name, [account], 'extra'))
      .toEqual({ providerId: account.id, modelId: 'extra' })
  })

  it('requires a known ordinary or built-in default before requesting legacy recovery', () => {
    const choice = { providerId: 'removed', modelId: 'old-model' }
    setProviderIntent(choice, 'restored')
    expect(legacyRuntimeTarget(choice, [], 'not-loaded', 'stale')).toBeUndefined()
    expect(legacyRuntimeTarget(choice, [], null, 'claude-sonnet-4-6')).toEqual({ providerId: null, modelId: 'claude-sonnet-4-6' })
    expect(legacyRuntimeTarget(choice, [], 'openai-official', 'gpt-5.5')).toEqual({ providerId: 'openai-official', modelId: 'gpt-5.5' })
  })

  it('waits for provider hydration before recovering a removed provider and preserves valid session choices', () => {
    const selection = { providerId: 'deleted-provider', modelId: 'old-model', effortLevel: 'max' as const }
    const context = { activeId: provider.id, providers: [provider], hasLoadedProviders: false }
    expect(reconcileRuntimeSelection(selection, context)).toBe(selection)
    expect(reconcileRuntimeSelection(selection, { ...context, hasLoadedProviders: true })).toEqual({
      providerId: provider.id, modelId: 'main-model[1m]',
    })
    const explicit = { providerId: provider.id, modelId: 'balanced-model[1m]', effortLevel: 'high' as const }
    expect(reconcileRuntimeSelection(explicit, { ...context, hasLoadedProviders: true })).toBe(explicit)
    const official = { providerId: null, modelId: 'claude-opus-4-8', effortLevel: 'high' as const }
    expect(reconcileRuntimeSelection(official, { ...context, hasLoadedProviders: true })).toBe(official)
  })

  it('reconciles effort after the provider protocol and preset become available', () => {
    const selection = { providerId: provider.id, modelId: 'glm-5.3', effortLevel: 'medium' as const }
    const context = {
      activeId: provider.id, hasLoadedProviders: true,
      providers: [{ ...provider, presetId: 'zhipuglm', apiFormat: 'anthropic' as const }],
    }
    expect(reconcileRuntimeSelection(selection, context)).toEqual({ ...selection, effortLevel: 'max' })
  })

  it('uses the current default effort rather than a removed provider effort or the new model default', () => {
    const context = {
      activeId: provider.id, hasLoadedProviders: true, defaultEffortLevel: 'high' as const,
      providers: [{ ...provider, presetId: 'zhipuglm', models: { main: 'glm-5.3', haiku: '', sonnet: '', opus: '' } }],
    }
    expect(reconcileRuntimeSelection({ providerId: 'removed', modelId: 'old', effortLevel: 'medium' }, context))
      .toEqual({ providerId: provider.id, modelId: 'glm-5.3[1m]', effortLevel: 'high' })
  })

  it('materializes the active provider main slot by id and by legacy name', () => {
    for (const activeId of [provider.id, null]) {
      expect(resolveDefaultRuntimeSelection(activeId, provider.name, [provider], 'stale')).toEqual({
        providerId: provider.id, modelId: 'main-model[1m]',
      })
    }
  })

  it('restores the model selected in settings even when it is not the provider main slot', () => {
    const context = { providers: [provider], activeId: provider.id, hasLoadedProviders: true, currentModelId: 'balanced-model' }
    const expected = { providerId: provider.id, modelId: 'balanced-model[1m]' }
    expect(resolveDefaultRuntimeSelection(provider.id, provider.name, [provider], 'balanced-model')).toEqual(expected)
    expect(reconcileRuntimeSelection({ providerId: 'removed', modelId: 'old-model' }, context)).toEqual(expected)
  })

  it('reconciles restored raw and marked IDs without losing a non-main model or effort', () => {
    expect(resolveProviderRuntimeModelId(provider, 'balanced-model')).toBe('balanced-model[1m]')
    expect(resolveProviderRuntimeModelId(provider, 'large-model[1m]')).toBe('large-model')
    expect(resolveProviderRuntimeModelId(provider, 'unmapped[1m]')).toBe('unmapped[1m]')
  })

  it('keeps distinct choices for one raw model mapped to slots with different capabilities', () => {
    const shared = { ...provider, models: { main: 'shared', haiku: 'shared', sonnet: '', opus: '' } }
    expect(resolveProviderSlotModelId(shared, 'main')).toBe('shared[1m]')
    expect(resolveProviderSlotModelId(shared, 'haiku')).toBe('shared')
    expect(resolveProviderRuntimeModelId(shared, 'shared[1m]')).toBe('shared[1m]')
    expect(resolveProviderRuntimeModelId(shared, 'shared')).toBe('shared')
  })

  it('preserves legacy explicit suffixes when flags are absent, but obeys an explicit off', () => {
    const legacy = { ...provider, model1mSupport: undefined, models: { ...provider.models, main: 'old[1m]', haiku: 'old:1m' } }
    expect(resolveProviderSlotModelId(legacy, 'main')).toBe('old[1m]')
    expect(resolveProviderSlotModelId(legacy, 'haiku')).toBe('old:1m')
    expect(resolveProviderSlotModelId({ ...legacy, model1mSupport: provider.model1mSupport }, 'haiku')).toBe('old')
    expect(resolveProviderSlotModelId({ ...legacy, model1mSupport: provider.model1mSupport }, 'main')).toBe('old[1m]')
  })
})

describe('free provider runtime selection', () => {
  const source = {
    kind: 'echoflow-main-free' as const, tokenId: '9', tokenName: 'fixture',
    freeModels: ['free-a', 'free-b'],
  }
  const provider: SavedProvider = {
    id: 'free', name: 'Fixture', presetId: 'echoflowai', apiKey: '',
    baseUrl: 'http://127.0.0.1:9999', apiFormat: 'openai_chat',
    models: { main: 'free-a', haiku: 'free-a', sonnet: 'free-a', opus: 'free-a' },
    credentialSource: source,
  }
  const selection = { providerId: provider.id, modelId: 'free-b', effortLevel: 'high' as const }

  it('pins the free key revision across catalog refreshes and same-token replacement', () => {
    const current = { ...source, accountId: 'owner', keyRevision: 'key-v1' }
    const choice = { ...selection }
    setProviderIntent(choice, providerIntent({ ...provider, credentialSource: current }))
    const refreshed = { ...current, freeModels: [...current.freeModels, 'free-c'] }
    expect(matchesProviderIntent(choice, { ...provider, credentialSource: refreshed })).toBe(true)
    expect(matchesProviderIntent(choice, {
      ...provider, credentialSource: { ...current, keyRevision: 'key-v2' },
    })).toBe(false)
    expect(matchesProviderIntent(choice, { ...provider, credentialSource: { ...source, accountId: 'owner' } })).toBe(false)
    expect(JSON.stringify(choice)).not.toContain('key-v1')
  })

  it('keeps a deleted free route pinned even when the paid default serves the same model', () => {
    const paid: SavedProvider = {
      id: 'paid', name: 'Paid', presetId: 'custom', apiKey: 'fixture',
      baseUrl: 'https://fixture.invalid', apiFormat: 'openai_chat',
      models: { main: selection.modelId, haiku: '', sonnet: '', opus: '' },
    }
    const restored = reconcileRuntimeSelection(selection, {
      providers: [paid], activeId: paid.id, currentModelId: selection.modelId, hasLoadedProviders: true,
    })
    expect(restored.providerId).not.toBe(paid.id)
    expect(restored).toBe(selection)
  })

  it('keeps a restored session binding when the default model differs', () => {
    const saved = { ...selection, providerId: crypto.randomUUID() }
    const paid = { ...provider, credentialSource: undefined, id: crypto.randomUUID(), apiKey: 'fixture' }
    for (const activeId of [paid.id, null]) {
      expect(reconcileRuntimeSelection(saved, {
        providers: [paid], activeId, currentModelId: paid.models.main, hasLoadedProviders: true, preserveProvider: true,
      })).toBe(saved)
    }
  })

  it.each([
    { chatFreeModels: undefined },
    { chatFreeModels: ['free-a'] },
  ])('restores a delivered model with legacy chat list $chatFreeModels', ({ chatFreeModels }) => {
    const saved = { ...provider, credentialSource: { ...source, chatFreeModels } }
    expect(resolveDefaultRuntimeSelection(provider.id, null, [saved], selection.modelId))
      .toEqual({ providerId: provider.id, modelId: selection.modelId })
    expect(reconcileRuntimeSelection(selection, { providers: [saved], activeId: null, hasLoadedProviders: true }))
      .toEqual(selection)
  })

  it('keeps an explicit free model while the catalog loads and after removal', () => {
    const changed = { ...provider, credentialSource: { ...source, freeModels: ['free-a'] } }
    const context = { providers: [changed], activeId: null, hasLoadedProviders: false }
    expect(reconcileRuntimeSelection(selection, context)).toEqual(selection)
    const empty = { ...provider, credentialSource: { ...source, freeModels: [] } }
    expect(reconcileRuntimeSelection(selection, { ...context, providers: [empty], hasLoadedProviders: true })).toEqual(selection)
    expect(resolveDefaultRuntimeSelection(provider.id, null, [empty], selection.modelId))
      .toEqual({ providerId: provider.id, modelId: selection.modelId })
    expect(reconcileRuntimeSelection(selection, { ...context, hasLoadedProviders: true })).toEqual(selection)
    expect(resolveDefaultRuntimeSelection(changed.id, null, [changed], selection.modelId))
      .toEqual({ providerId: provider.id, modelId: selection.modelId })
    expect(resolveDefaultRuntimeSelection(changed.id, null, [changed], undefined))
      .toEqual({ providerId: provider.id, modelId: 'free-a' })
  })

  it('uses a delivered fallback only on first use when the saved main slot is stale too', () => {
    const changed = { ...provider, credentialSource: { ...source, freeModels: ['free-c'] } }
    expect(reconcileRuntimeSelection(selection, { providers: [changed], activeId: null, hasLoadedProviders: true })).toEqual(selection)
    expect(resolveDefaultRuntimeSelection(changed.id, null, [changed], undefined))
      .toEqual({ providerId: provider.id, modelId: 'free-c' })
    expect(resolveDefaultRuntimeSelection(changed.id, 'Previous account', [changed], 'other-model'))
      .toEqual({ providerId: provider.id, modelId: 'free-c' })
  })
})

describe('built-in DeepSeek Account runtime selection', () => {
  const saved: SavedProvider = {
    id: 'saved', name: 'Saved', presetId: 'custom', apiKey: 'fixture',
    baseUrl: 'http://127.0.0.1:9999', apiFormat: 'anthropic',
    models: { main: 'saved-main', haiku: '', sonnet: '', opus: '' },
  }

  it('keeps a restored DeepSeek Account choice although it is not in the saved provider list', () => {
    const selection = { providerId: 'deepseek-account', modelId: 'deepseek-v4-flash', effortLevel: 'high' as const }
    const context = { activeId: saved.id, providers: [saved], hasLoadedProviders: true }

    // Built-ins are never in the saved list; treating this like a deleted
    // provider would silently move the session to the active saved provider.
    expect(reconcileRuntimeSelection(selection, context)).toBe(selection)
  })

  it('falls back to the bundled DeepSeek preset main model when no model is known', () => {
    expect(resolveDefaultRuntimeSelection('deepseek-account', null, [], undefined))
      .toEqual({ providerId: 'deepseek-account', modelId: 'deepseek-flash[1m]' })
  })
})

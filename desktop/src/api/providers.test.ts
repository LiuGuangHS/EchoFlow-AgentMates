import { afterEach, describe, expect, it, vi } from 'vitest'

const { apiGetMock, apiPutMock, apiPostMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
  apiPostMock: vi.fn(),
}))

vi.mock('./client', async importOriginal => ({
  ...await importOriginal<typeof import('./client')>(),
  api: { get: apiGetMock, put: apiPutMock, post: apiPostMock },
}))

import { providersApi } from './providers'
import * as client from './client'

describe('providersApi selection receipts', () => {
  afterEach(() => vi.clearAllMocks())

  it('sends the displayed revision on plain and model-bound activation without retrying a conflict', async () => {
    const expectedRevision = '0123456789abcdef'.repeat(4)
    const conflict = new client.ApiError(409, { error: 'CONFLICT' })
    await providersApi.activate('saved', undefined, undefined, expectedRevision)
    apiPostMock.mockRejectedValueOnce(conflict)
    await expect(providersApi.activate('saved', 'extra', 'grant', expectedRevision)).rejects.toBe(conflict)
    expect(apiPostMock.mock.calls).toStrictEqual([
      ['/api/providers/saved/activate', { expectedRevision }],
      ['/api/providers/saved/activate', { selectModelId: 'extra', expectedGrantId: 'grant', expectedRevision }],
    ])
  })

  it('binds activation with or without a model, including an explicit legacy grant', async () => {
    const grant = '6cfa3956-0806-464e-b8c6-1bf4d41ec8cb'
    await providersApi.activate('saved', undefined, grant)
    await providersApi.activate('saved', 'model', grant)
    await providersApi.activate('saved', undefined, null)
    expect(apiPostMock.mock.calls).toStrictEqual([
      ['/api/providers/saved/activate', { expectedGrantId: grant }],
      ['/api/providers/saved/activate', { selectModelId: 'model', expectedGrantId: grant }],
      ['/api/providers/saved/activate', { expectedGrantId: null }],
    ])
  })

  it('blocks a stale local activation on a remote connection', async () => {
    const remote = vi.spyOn(client, 'getBaseUrl').mockReturnValue('https://remote.invalid')
    try {
      await expect(providersApi.activate('saved', 'model', 'old')).rejects.toMatchObject({ status: 403 })
      expect(apiPostMock).not.toHaveBeenCalled()
    } finally {
      remote.mockRestore()
    }
  })

  it.each(['create', 'update'])('keeps an older host’s 405 without splitting the combined %s', async action => {
    const input = {
      presetId: 'custom', name: 'Fixture', apiKey: 'fake', baseUrl: 'https://fixture.invalid',
      models: { main: 'm', haiku: 'h', sonnet: 's', opus: 'o' },
    }
    const changes = [{ key: 'custom', value: { option: true } }]
    const draft = { ...input, settingsChanges: changes }
    const denied = { status: 405, body: { code: 'METHOD_NOT_ALLOWED' } }
    apiPostMock.mockRejectedValueOnce(denied)
    const save = action === 'create' ? providersApi.create(draft) : providersApi.update('p', draft)
    await expect(save).rejects.toBe(denied)
    expect(apiPostMock).toHaveBeenCalledExactlyOnceWith('/api/providers/settings', {
      ...(action === 'update' && { id: 'p' }), input, changes,
    })
    expect(apiPutMock).not.toHaveBeenCalled()
  })

  it('commits explicit editor fields once and never retries a rejected combined save as an ordinary edit', async () => {
    const input = {
      presetId: 'custom', name: 'Fixture', apiKey: 'fake', baseUrl: 'https://fixture.invalid',
      models: { main: 'm', haiku: 'h', sonnet: 's', opus: 'o' },
    }
    const settingsChanges = [{ env: true, key: 'EXTRA', previous: 'before', value: 'after' }]
    const edit = { ...input, expectedRevision: 'a'.repeat(64) }
    const conflict = { status: 409 }
    apiPostMock.mockRejectedValueOnce(conflict)
    apiPutMock.mockResolvedValueOnce({ provider: input })
    await expect(providersApi.update('p', { ...edit, settingsChanges })).rejects.toBe(conflict)
    expect(apiPostMock).toHaveBeenCalledExactlyOnceWith('/api/providers/settings', {
      id: 'p', input: edit, changes: settingsChanges,
    })
    expect(apiPutMock).not.toHaveBeenCalled()
    await providersApi.create({ ...input, settingsChanges })
    expect(apiPostMock).toHaveBeenLastCalledWith('/api/providers/settings', { input, changes: settingsChanges })
    await providersApi.update('p', { ...edit, settingsChanges: [] })
    expect(apiPutMock).toHaveBeenCalledExactlyOnceWith('/api/providers/p', edit)
    await providersApi.create(input)
    expect(apiPostMock).toHaveBeenLastCalledWith('/api/providers', input)
  })

  it('omits legacy activation bodies and forwards only an explicit global model selection', async () => {
    const modelId = 'local:7b:1m'
    const receipt = { ok: true, modelSelectionCommitted: true, committedModelId: modelId }
    await providersApi.activate('saved')
    await providersApi.activateOfficial()
    apiPostMock.mockResolvedValueOnce(receipt).mockResolvedValueOnce(receipt)
    expect(await providersApi.activate('saved', modelId)).toEqual(receipt)
    expect(await providersApi.activateOfficial(modelId)).toEqual(receipt)
    expect(apiPostMock.mock.calls).toEqual([
      ['/api/providers/saved/activate'],
      ['/api/providers/official'],
      ['/api/providers/saved/activate', { selectModelId: modelId }],
      ['/api/providers/official', { selectModelId: modelId }],
    ])
  })

  it('retains edit revisions and surfaces conflicts without resending provider edits', async () => {
    const editRevision = 'b'.repeat(64)
    const provider = { id: 'saved', editRevision }
    apiGetMock.mockResolvedValueOnce({ providers: [provider], activeId: null, selectModelOnActivation: true })
    const list = await providersApi.list()
    expect(list.selectModelOnActivation).toBe(true)
    const conflict = { status: 409 }
    apiPutMock.mockRejectedValueOnce(conflict)
    await expect(providersApi.update('saved', {
      expectedRevision: list.providers[0]!.editRevision, model1mSupport: null, activateOnSave: true,
    })).rejects.toBe(conflict)
    expect(apiPutMock).toHaveBeenCalledExactlyOnceWith('/api/providers/saved', {
      expectedRevision: editRevision, model1mSupport: null, activateOnSave: true,
    })
    expect(apiPostMock).not.toHaveBeenCalled()
  })
})

describe('providersApi.authStatus', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('forwards cancellation without forcing a quota refresh', () => {
    const controller = new AbortController()
    providersApi.quota('grok-official', false, controller.signal)
    expect(apiGetMock).toHaveBeenCalledWith('/api/providers/grok-official/quota', { signal: controller.signal })
    controller.abort()
    expect(apiGetMock.mock.calls[0]?.[1].signal.aborted).toBe(true)
  })

  it('only requests a forced quota refresh for a manual action', () => {
    providersApi.quota('grok-official')
    providersApi.quota('deepseek-account', true)
    expect(apiGetMock.mock.calls).toEqual([
      ['/api/providers/grok-official/quota'],
      ['/api/providers/deepseek-account/quota?refresh=1'],
    ])
  })

  it('asks about the global default when no provider is named', () => {
    providersApi.authStatus()
    expect(apiGetMock).toHaveBeenCalledWith('/api/providers/auth-status')
  })

  it('asks about one provider when the composer chose it', () => {
    providersApi.authStatus('claude-official')
    expect(apiGetMock).toHaveBeenCalledWith('/api/providers/auth-status?providerId=claude-official')
  })

  it('encodes a saved provider id into the query', () => {
    providersApi.authStatus('team a/b&c')
    expect(apiGetMock).toHaveBeenCalledWith('/api/providers/auth-status?providerId=team%20a%2Fb%26c')
  })
})

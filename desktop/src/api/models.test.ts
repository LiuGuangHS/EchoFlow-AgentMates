import { afterEach, describe, expect, it, vi } from 'vitest'

const { apiGetMock, apiPutMock } = vi.hoisted(() => ({ apiGetMock: vi.fn(), apiPutMock: vi.fn() }))

vi.mock('./client', async importOriginal => ({
  ...await importOriginal<typeof import('./client')>(),
  api: { get: apiGetMock, put: apiPutMock },
}))

import * as client from './client'
import { applyProviderModel, ModelWriteConflictError, modelsApi, queueModelWrite } from './models'

const { ApiError } = client

describe('modelsApi.setCurrent', () => {
  afterEach(() => vi.clearAllMocks())

  it('binds the picker, activation repair and effort to the original provider revision', async () => {
    const expectedRevision = '0123456789abcdef'.repeat(4)
    await modelsApi.setCurrent('picker', 'saved', 'grant', expectedRevision)
    await applyProviderModel('repair', () => true, 'saved', null, expectedRevision)
    const conflict = new ApiError(409, { error: 'CONFLICT' })
    apiPutMock.mockRejectedValueOnce(conflict)
    await expect(modelsApi.setEffort('high', 'saved', expectedRevision)).rejects.toBe(conflict)
    expect(apiPutMock.mock.calls).toStrictEqual([
      ['/api/models/current', { modelId: 'picker', expectedProviderId: 'saved', expectedGrantId: 'grant', expectedRevision }],
      ['/api/models/current', { modelId: 'repair', expectedProviderId: 'saved', expectedGrantId: null, expectedRevision }],
      ['/api/effort', { level: 'high', expectedProviderId: 'saved', expectedRevision }],
    ])
  })

  it('binds both picker writes and activation repairs to the original local grant', async () => {
    const grant = '6cfa3956-0806-464e-b8c6-1bf4d41ec8cb'
    await modelsApi.setCurrent('picker', 'saved', grant)
    await applyProviderModel('repair', () => true, 'saved', grant)
    await modelsApi.setCurrent('legacy', 'saved', null)
    expect(apiPutMock.mock.calls).toStrictEqual([
      ['/api/models/current', { modelId: 'picker', expectedProviderId: 'saved', expectedGrantId: grant }],
      ['/api/models/current', { modelId: 'repair', expectedProviderId: 'saved', expectedGrantId: grant }],
      ['/api/models/current', { modelId: 'legacy', expectedProviderId: 'saved', expectedGrantId: null }],
    ])
  })

  it('never sends a grant to a remote picker or retries without the expectation', async () => {
    const remote = vi.spyOn(client, 'getBaseUrl').mockReturnValue('https://remote.invalid')
    try {
      await expect(modelsApi.setCurrent('picker', 'saved', 'old')).rejects.toMatchObject({ status: 403 })
      await expect(applyProviderModel('repair', () => true, 'saved', 'old')).rejects.toMatchObject({ status: 403 })
      expect(apiPutMock).not.toHaveBeenCalled()
    } finally {
      remote.mockRestore()
    }
  })

  it('preserves the exact picker ID without inferring a tier from catalog metadata', async () => {
    const model = { id: 'local:7b', name: 'Local', context: '1m', description: '' }
    apiGetMock.mockResolvedValueOnce({ providerId: 'saved', model, selectedModelId: 'local:7b:1m' })
    expect(await modelsApi.getCurrent()).toMatchObject({ providerId: 'saved', model: { ...model, id: 'local:7b:1m' } })
    apiGetMock.mockResolvedValueOnce({ model })
    expect(await modelsApi.getCurrent()).toEqual({ model })
  })

  it('preserves omitted, Claude and saved targets for model and effort requests', async () => {
    await modelsApi.setCurrent('legacy')
    await modelsApi.setCurrent('official', null)
    await modelsApi.setCurrent('local:7b', 'saved')
    await modelsApi.setEffort('low')
    await modelsApi.setEffort('medium', null)
    await modelsApi.setEffort('high', 'saved')
    expect(apiPutMock.mock.calls).toEqual([
      ['/api/models/current', { modelId: 'legacy' }],
      ['/api/models/current', { modelId: 'official', expectedProviderId: null }],
      ['/api/models/current', { modelId: 'local:7b', expectedProviderId: 'saved' }],
      ['/api/effort', { level: 'low' }],
      ['/api/effort', { level: 'medium', expectedProviderId: null }],
      ['/api/effort', { level: 'high', expectedProviderId: 'saved' }],
    ])
  })

  it('leaves unbound conflicts and rejected authorization intact', async () => {
    const legacy = new ApiError(409, { message: 'Legacy conflict' })
    const denied = new ApiError(403, { message: 'No longer authorized' })
    apiPutMock.mockRejectedValueOnce(legacy).mockRejectedValueOnce(denied)
    await expect(modelsApi.setCurrent('old')).rejects.toBe(legacy)
    await expect(modelsApi.setCurrent('new', 'saved')).rejects.toBe(denied)
    expect(apiPutMock).toHaveBeenCalledTimes(2)
  })

  it('identifies a bound PUT conflict and preserves the host error', async () => {
    const conflict = new ApiError(409, { error: 'CONFLICT', message: 'Provider changed' })
    apiPutMock.mockRejectedValueOnce(conflict)
    const write = modelsApi.setCurrent('shared', null)
    await expect(write).rejects.toBeInstanceOf(ModelWriteConflictError)
    await expect(write).rejects.toMatchObject({ status: 409, body: conflict.body, message: conflict.message })
    expect(apiPutMock).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'shared', expectedProviderId: null })
  })

  it('preserves a 409 from a pending activation without dispatching a choice', async () => {
    const conflict = new ApiError(409, { error: 'CONFLICT' })
    const activation = queueModelWrite(async () => { throw conflict }, 'activate')
    const choice = modelsApi.setCurrent('shared', 'saved')
    await expect(activation).rejects.toBe(conflict)
    await expect(choice).rejects.toBe(conflict)
    expect(apiPutMock).not.toHaveBeenCalled()
  })
})

describe('modelsApi.catalog', () => {
  afterEach(() => vi.clearAllMocks())

  it('loads a provider catalog without forcing a network refresh', () => {
    modelsApi.catalog('openai-official')
    expect(apiGetMock).toHaveBeenCalledWith('/api/models/catalog?provider=openai-official')
  })

  it('explicitly refreshes the requested provider and encodes its identity', () => {
    modelsApi.catalog('team a/b&c', { forceRefresh: true })
    expect(apiGetMock).toHaveBeenCalledWith('/api/models/catalog?provider=team%20a%2Fb%26c&refresh=true')
  })

  it('does not change the ordinary request when forceRefresh is false', () => {
    modelsApi.catalog('grok-official', { forceRefresh: false })
    expect(apiGetMock).toHaveBeenCalledWith('/api/models/catalog?provider=grok-official')
  })
})

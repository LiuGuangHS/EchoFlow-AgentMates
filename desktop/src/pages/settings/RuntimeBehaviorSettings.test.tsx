import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as phone from '@/lib/phoneWorkspace'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { SavedProvider } from '@/types/provider'
import { RuntimeBehaviorSettings } from './RuntimeBehaviorSettings'

const account: SavedProvider = {
  id: 'saved', name: 'Catalog', presetId: 'custom', apiFormat: 'anthropic',
  baseUrl: 'https://fixture.invalid', apiKey: '', hasModelCatalog: true,
  models: { main: 'main', sonnet: '', haiku: '', opus: '' },
}
const extra = { id: 'extra', name: 'Extra', context: '', description: '' }

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  useSettingsStore.setState({ locale: 'zh', effortLevel: 'high', activeProviderName: account.name, currentModel: extra })
  useProviderStore.setState({ providers: [account], activeId: account.id, hasLoadedProviders: true })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useProviderStore.setState(useProviderStore.getInitialState(), true)
})

function connect(host: string) {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.remote = host === 'remote'
  if (host === 'local') workspace.projectRoot = '/app/project'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'isPhoneWorkspaceMode').mockReturnValue(true)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  return vi.spyOn(workspace, 'request').mockImplementation(async (method, path, _, body) => {
    if (method === 'PUT' && path === '/api/effort') return Response.json({ ok: true, ...(body as object) })
    return new Response(null, { status: 404 })
  })
}

it.each(['lan', 'remote'])('uses only the matching off-slot model and supported effort stops on %s', async host => {
  const request = connect(host)
  useSettingsStore.setState({ availableModels: [
    { ...extra, id: 'main', supportedReasoningEfforts: ['high'] },
    { ...extra, supportedReasoningEfforts: ['xhigh', 'low', 'low'], defaultReasoningEffort: 'xhigh' },
  ] })
  render(<RuntimeBehaviorSettings inline />)
  fireEvent.click(screen.getByRole('button', { name: '默认推理强度：极高' }))
  expect(screen.getAllByTestId('reasoning-effort-stop').map(stop => stop.textContent)).toEqual(['低', '极高'])
  expect(request).not.toHaveBeenCalled()
  const slider = screen.getByRole('slider', { name: '默认推理强度' })
  await act(async () => { fireEvent.keyDown(slider, { key: 'ArrowLeft' }) })
  expect(useSettingsStore.getState().effortLevel).toBe('low')
  expect(request.mock.calls.map(([method, path, , body]) => [method, path, body]))
    .toEqual([['PUT', '/api/effort', { level: 'low' }]])
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

it('keeps explicit current capabilities and ignores stale or unavailable projected catalogs', () => {
  const request = connect('remote')
  useSettingsStore.setState({
    currentModel: { ...extra, supportedReasoningEfforts: [] },
    availableModels: [{ ...extra, supportedReasoningEfforts: ['low'] }],
  })
  render(<RuntimeBehaviorSettings inline />)
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useSettingsStore.setState({ currentModel: { ...extra, supportedReasoningEfforts: ['xhigh'] } }))
  expect(screen.getByRole('button', { name: '默认推理强度：极高' })).toBeEnabled()
  act(() => useSettingsStore.setState({ activeProviderName: 'Previous', currentModel: extra }))
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useSettingsStore.setState({ activeProviderName: account.name, availableModels: [] }))
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useSettingsStore.setState({ availableModels: [{ ...extra, id: 'extra[1m]' }] }))
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  expect(request).not.toHaveBeenCalled()
})

it('checks an older LAN account by name when it drops the current off-slot model', () => {
  const request = connect('lan')
  const source = { kind: 'echoflow-main-free' as const, tokenId: 'fixture', tokenName: 'fixture', freeModels: ['extra'] }
  const legacy: SavedProvider = {
    ...account, hasModelCatalog: undefined, credentialSource: source,
  }
  useProviderStore.setState({ activeId: null, providers: [legacy] })
  useSettingsStore.setState({ availableModels: [{ ...extra, supportedReasoningEfforts: ['low'] }] })
  render(<RuntimeBehaviorSettings inline />)
  expect(screen.getByRole('button', { name: '默认推理强度：低' })).toBeEnabled()
  const changed = { ...legacy, credentialSource: { ...source, freeModels: ['main'] } }
  act(() => useProviderStore.setState({ providers: [changed] }))
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  expect(request).not.toHaveBeenCalled()
})

it('does not offer a fallback model on a phone with no usable local key', () => {
  const request = connect('local')
  const saved = { ...account, hasModelCatalog: false, hasApiKey: false }
  useProviderStore.setState({ providers: [saved] })
  render(<RuntimeBehaviorSettings inline />)
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useProviderStore.setState({ providers: [{ ...saved, hasApiKey: true }] }))
  expect(screen.getByRole('button', { name: '默认推理强度：高' })).toBeEnabled()
  expect(request).not.toHaveBeenCalled()
})

it.each(['local', 'lan'])('honors the active provider beta setting and GPT exception on %s', host => {
  const request = connect(host)
  const saved = { ...account, hasModelCatalog: undefined, hasApiKey: true, disableExperimentalBetas: true }
  useProviderStore.setState({ providers: [saved] })
  useSettingsStore.setState({ currentModel: { ...extra, id: 'main', supportedReasoningEfforts: ['low', 'high'] } })
  render(<RuntimeBehaviorSettings inline />)
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useSettingsStore.setState({ currentModel: { ...extra, id: 'gpt-5.5', supportedReasoningEfforts: ['high'] } }))
  expect(screen.getByRole('button', { name: '默认推理强度：高' })).toBeEnabled()
  expect(request).not.toHaveBeenCalled()
})

it('keeps desktop output styles and resolves missing effort metadata from the active model list', () => {
  const fetchOutputStyles = vi.fn().mockResolvedValue(undefined)
  useProviderStore.setState({ providers: [], activeId: null })
  useSettingsStore.setState({
    activeProviderName: null, fetchOutputStyles,
    availableModels: [{ ...extra, supportedReasoningEfforts: ['low', 'max'], defaultReasoningEffort: 'max' }],
  })
  render(<RuntimeBehaviorSettings />)
  expect(fetchOutputStyles).toHaveBeenCalledExactlyOnceWith(null)
  expect(screen.getByRole('button', { name: '默认推理强度：最大' })).toBeEnabled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

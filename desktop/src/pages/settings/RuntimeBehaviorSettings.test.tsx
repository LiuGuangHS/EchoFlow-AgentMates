import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { endConnection } from '@/api/connectionLifetime'
import { settingsApi } from '@/api/settings'
import * as phone from '@/lib/phoneWorkspace'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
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

it('associates a failed output style with the picker through refocus and clears it on retry', async () => {
  connect('lan')
  vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
  const save = vi.spyOn(settingsApi, 'updateUser')
    .mockRejectedValueOnce(new Error('private host detail'))
    .mockResolvedValueOnce({ ok: true })
  render(<RuntimeBehaviorSettings inline />)
  const picker = screen.getByRole('button', { name: '选择输出风格' })
  async function choose() {
    fireEvent.click(picker)
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /学习型/ })) })
  }
  await choose()
  expect(screen.getByRole('alert')).toHaveTextContent('操作失败，请重试。')
  picker.blur()
  picker.focus()
  expect(picker).toHaveFocus()
  expect(picker).toHaveAccessibleDescription('操作失败，请重试。')
  expect(screen.queryByText('private host detail')).toBeNull()
  await choose()
  expect(save).toHaveBeenCalledTimes(2)
  expect(picker).not.toHaveAttribute('aria-describedby')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('describes only the default permission control group after a refused save', async () => {
  connect('lan')
  const save = vi.spyOn(settingsApi, 'setPermissionMode')
    .mockRejectedValueOnce(new Error('private host detail'))
    .mockResolvedValueOnce({ ok: true, mode: 'plan' })
  render(<RuntimeBehaviorSettings inline />)
  const picker = screen.getByRole('button', { name: '询问权限' })
  async function choose() {
    fireEvent.click(picker)
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: '计划模式' })) })
  }
  await choose()
  expect(screen.getByRole('alert')).toHaveTextContent('操作失败，请重试。')
  picker.focus()
  expect(picker).toHaveFocus()
  const group = screen.getByRole('group', { name: '默认会话权限' })
  expect(group).toContainElement(picker)
  expect(group).toHaveAccessibleDescription('操作失败，请重试。')
  expect(screen.getByRole('button', { name: '选择输出风格' })).not.toHaveAccessibleDescription()
  await choose()
  expect(save.mock.calls).toEqual([['plan'], ['plan']])
  expect(group).not.toHaveAttribute('aria-describedby')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('discards a permission confirmation opened on the previous connection', () => {
  const request = connect('lan')
  render(<RuntimeBehaviorSettings inline />)
  fireEvent.click(screen.getByRole('button', { name: '询问权限' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '跳过权限' }))
  expect(screen.getByRole('dialog')).toBeVisible()
  act(() => endConnection())
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button', { name: '询问权限' })).toBeEnabled()
  expect(request).not.toHaveBeenCalled()
})

it('keeps a new permission save locked when the retired connection resolves on the same phone', async () => {
  connect('lan')
  const previous = Promise.withResolvers<{ ok: true; mode: 'plan' }>()
  const current = Promise.withResolvers<{ ok: true; mode: 'acceptEdits' }>()
  const write = vi.spyOn(settingsApi, 'setPermissionMode')
    .mockReturnValueOnce(previous.promise)
    .mockReturnValueOnce(current.promise)
  render(<RuntimeBehaviorSettings inline />)
  fireEvent.click(screen.getByRole('button', { name: '询问权限' }))
  fireEvent.click(screen.getByRole('menuitem', { name: '计划模式' }))
  act(() => endConnection())
  fireEvent.click(screen.getByRole('button', { name: '询问权限' }))
  fireEvent.click(screen.getByRole('menuitem', { name: /自动接受/ }))
  expect(write.mock.calls).toEqual([['plan'], ['acceptEdits']])
  await act(async () => previous.resolve({ ok: true, mode: 'plan' }))
  expect(screen.getByRole('button', { name: '询问权限' })).toBeDisabled()
  await act(async () => current.resolve({ ok: true, mode: 'acceptEdits' }))
  expect(useSettingsStore.getState().permissionMode).toBe('acceptEdits')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('drops late feedback and releases the thinking switch when its host changes', async () => {
  connect('local')
  const pending = Promise.withResolvers<void>()
  const addToast = vi.spyOn(useUIStore.getState(), 'addToast')
  useSettingsStore.setState({ thinkingEnabled: true, setThinkingEnabled: () => pending.promise })
  render(<RuntimeBehaviorSettings inline />)
  const toggle = () => screen.getByRole('switch', { name: '启用思考模式' })
  fireEvent.click(toggle())
  expect(toggle()).toBeDisabled()
  act(() => endConnection())
  expect(toggle()).toBeEnabled()
  await act(async () => pending.resolve())
  expect(addToast).not.toHaveBeenCalled()
})

it('ignores a late effort failure after the same phone reconnects', async () => {
  const request = connect('lan')
  const pending = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(pending.promise)
  const addToast = vi.spyOn(useUIStore.getState(), 'addToast')
  useSettingsStore.setState({ availableModels: [{ ...extra, supportedReasoningEfforts: ['low', 'high'] }] })
  render(<RuntimeBehaviorSettings inline />)
  fireEvent.click(screen.getByRole('button', { name: '默认推理强度：高' }))
  fireEvent.keyDown(screen.getByRole('slider', { name: '默认推理强度' }), { key: 'ArrowLeft' })
  expect(request).toHaveBeenCalledOnce()
  act(() => {
    endConnection()
    useSettingsStore.setState({ effortLevel: 'medium' })
  })
  await act(async () => pending.resolve(new Response(null, { status: 403 })))
  expect(useSettingsStore.getState().effortLevel).toBe('medium')
  expect(screen.queryByRole('slider')).toBeNull()
  expect(addToast).not.toHaveBeenCalled()
})

it('allows an effort drag back to the confirmed value while the first save is pending', async () => {
  const request = connect('lan')
  const first = Promise.withResolvers<Response>()
  request.mockReturnValueOnce(first.promise)
  useSettingsStore.setState({ availableModels: [{ ...extra, supportedReasoningEfforts: ['low', 'high'] }] })
  render(<RuntimeBehaviorSettings inline />)
  fireEvent.click(screen.getByRole('button', { name: '默认推理强度：高' }))
  const slider = screen.getByRole('slider', { name: '默认推理强度' })
  fireEvent.keyDown(slider, { key: 'ArrowLeft' })
  expect(slider).toHaveAttribute('aria-valuenow', '0')
  fireEvent.keyDown(slider, { key: 'ArrowRight' })
  expect(slider).toHaveAttribute('aria-valuenow', '1')
  await act(async () => first.resolve(Response.json({ ok: true })))
  expect(request).toHaveBeenCalledTimes(2)
  expect(useSettingsStore.getState().effortLevel).toBe('high')
})

it('waits for the active provider’s own effort catalog when two providers have the same name', () => {
  const request = connect('local')
  useProviderStore.setState({ providers: [{ ...account, hasApiKey: true, hasModelCatalog: undefined }] })
  useSettingsStore.setState({
    modelCatalogProviderId: 'previous',
    availableModels: [{ ...extra, supportedReasoningEfforts: ['low', 'high'] }],
  })
  render(<RuntimeBehaviorSettings inline />)
  expect(screen.getByRole('button', { name: '不可调节' })).toBeDisabled()
  act(() => useSettingsStore.setState({ modelCatalogProviderId: account.id }))
  expect(screen.getByRole('button', { name: '默认推理强度：高' })).toBeEnabled()
  expect(request).not.toHaveBeenCalled()
})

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

it('keeps desktop output styles and resolves missing effort metadata from the active model list', async () => {
  const fetchOutputStyles = vi.fn().mockResolvedValue(undefined)
  useProviderStore.setState({ providers: [], activeId: null })
  useSettingsStore.setState({
    activeProviderName: null, fetchOutputStyles,
    availableModels: [{ ...extra, supportedReasoningEfforts: ['low', 'max'], defaultReasoningEffort: 'max' }],
  })
  await act(async () => { render(<RuntimeBehaviorSettings />) })
  expect(screen.getByRole('button', { name: '选择输出风格' })).toBeEnabled()
  expect(fetchOutputStyles).toHaveBeenCalledExactlyOnceWith(null)
  expect(screen.getByRole('button', { name: '默认推理强度：最大' })).toBeEnabled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})

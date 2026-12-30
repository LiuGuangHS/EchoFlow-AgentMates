import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { providersApi } from '../../api/providers'
import { useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { BUNDLED_PROVIDER_PRESETS } from '../../config/providerPresets'
import type { SavedProvider } from '../../types/provider'
import { ProviderSettings } from './ProviderSettings'

vi.mock('../../components/settings/EchoFlowAPIOfficialLogin', () => ({ EchoFlowAPIOfficialLogin: () => null }))
vi.mock('../../components/settings/ClaudeOfficialLogin', () => ({ ClaudeOfficialLogin: () => null }))
vi.mock('../../components/settings/ChatGPTOfficialLogin', () => ({ ChatGPTOfficialLogin: () => null }))
vi.mock('../../components/settings/GrokOfficialLogin', () => ({ GrokOfficialLogin: () => null }))
vi.mock('../../components/settings/DeepSeekAccountLogin', () => ({
  DeepSeekAccountLogin: () => <div data-testid="deepseek-account-login-stub" />,
}))
vi.mock('../../components/settings/OfficialProviderModelSettings', () => ({
  OfficialProviderModelSettings: () => null,
}))

const savedProvider: SavedProvider = {
  id: 'saved-proxy-target',
  presetId: 'custom',
  name: 'Proxy Fixture',
  baseUrl: 'https://api.example.test',
  apiKey: 'fake-saved-key',
  apiFormat: 'anthropic',
  models: { main: 'model-main', haiku: 'model-haiku', sonnet: 'model-sonnet', opus: 'model-opus' },
}

describe('per-provider network proxy override', () => {
  let originalPresets = useProviderStore.getState().presets
  beforeEach(() => {
    originalPresets = useProviderStore.getState().presets
    useProviderStore.setState({ presets: BUNDLED_PROVIDER_PRESETS })
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'magpie').mockRejectedValue(new Error('offline'))
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useProviderStore.setState({ presets: originalPresets })
  })

  const openEditDialog = async (provider: SavedProvider, browserMode = false) => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: null })
    render(<ProviderSettings browserMode={browserMode} />)
    fireEvent.click(within(await screen.findByTestId('provider-saved-proxy-target')).getByRole('button', { name: 'Edit' }))
    return within(screen.getByRole('dialog'))
  }

  it.each([
    { mode: 'create', browserMode: false },
    { mode: 'edit', browserMode: false },
    { mode: 'create', browserMode: true },
    { mode: 'edit', browserMode: true },
  ] as const)('places the proxy after the other settings in $mode (browserMode=$browserMode)', async ({ mode, browserMode }) => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [savedProvider], activeId: null })
    render(<ProviderSettings browserMode={browserMode} />)
    if (mode === 'create') {
      fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    } else {
      fireEvent.click(within(await screen.findByTestId('provider-saved-proxy-target')).getByRole('button', { name: 'Edit' }))
    }
    const dialog = within(screen.getByRole('dialog'))
    const proxy = dialog.getByRole('radiogroup', { name: 'Network proxy' })
    const earlierFields = [
      dialog.getByLabelText(/^API Key/),
      dialog.getByRole('textbox', { name: /^Main Model/ }),
      dialog.getByRole('switch', { name: 'Enable image generation' }),
    ]
    if (!browserMode) earlierFields.push(dialog.getByRole('textbox', { name: 'Settings JSON' }))
    for (const field of earlierFields) {
      expect(field.compareDocumentPosition(proxy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('defaults to follow-global and clears the override on save', async () => {
    const dialog = await openEditDialog(savedProvider)
    expect(dialog.getByRole('radio', { name: 'Follow global' })).toBeChecked()
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedProvider })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(savedProvider.id, expect.objectContaining({
      proxy: null,
    })))
  })

  it('saves a direct override', async () => {
    const dialog = await openEditDialog(savedProvider)
    fireEvent.click(dialog.getByRole('radio', { name: 'Direct' }))
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedProvider })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(savedProvider.id, expect.objectContaining({
      proxy: { mode: 'direct' },
    })))
  })

  it('blocks catalog, probe and save until a manual proxy is valid and uses the same URL for each', async () => {
    const catalog = vi.spyOn(providersApi, 'fetchModels').mockResolvedValue({ ok: true, endpoint: savedProvider.baseUrl, models: [] })
    const probe = vi.spyOn(providersApi, 'testConfig').mockResolvedValue({ result: { connectivity: { success: true, latencyMs: 8 } } })
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedProvider })
    const dialog = await openEditDialog(savedProvider)
    fireEvent.click(dialog.getByRole('radio', { name: 'Manual' }))
    const url = dialog.getByRole('textbox', { name: /Proxy URL/ })
    const fetch = dialog.getByRole('button', { name: 'Fetch models' })
    const test = dialog.getByRole('button', { name: 'Test Connection' })
    const save = dialog.getByRole('button', { name: 'Save' })
    for (const value of ['', '   ', 'not-a-url', 'socks://proxy.test:1080', 'https://proxy.test:0']) {
      fireEvent.change(url, { target: { value } })
      expect(fetch).toBeDisabled()
      expect(test).toBeDisabled()
      expect(save).toBeDisabled()
      expect(url).toHaveAttribute('aria-invalid', 'true')
      expect(url).toHaveAccessibleDescription('The proxy URL must be a valid http:// or https:// URL.')
      expect(dialog.getByRole('alert')).toBeVisible()
    }
    const proxy = { mode: 'manual', url: 'https://proxy.test:7890' }
    fireEvent.change(url, { target: { value: '  https://proxy.test:7890  ' } })
    expect(url).toBeValid()
    expect(dialog.queryByRole('alert')).toBeNull()
    fireEvent.click(fetch)
    fireEvent.click(test)
    await waitFor(() => expect(catalog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ proxy })))
    expect(probe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ proxy }))
    fireEvent.click(save)
    await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith(savedProvider.id, expect.objectContaining({ proxy })))
  })

  it('ignores results from both pending requests after an invalid proxy edit and allows direct retry', async () => {
    const catalog = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.fetchModels>>>()
    const probe = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.testConfig>>>()
    vi.spyOn(providersApi, 'fetchModels').mockReturnValue(catalog.promise)
    vi.spyOn(providersApi, 'testConfig').mockReturnValue(probe.promise)
    const dialog = await openEditDialog(savedProvider)
    const fetch = dialog.getByRole('button', { name: 'Fetch models' })
    const test = dialog.getByRole('button', { name: 'Test Connection' })
    fireEvent.click(fetch)
    fireEvent.click(test)
    expect(providersApi.fetchModels).toHaveBeenCalledOnce()
    expect(providersApi.testConfig).toHaveBeenCalledOnce()
    fireEvent.click(dialog.getByRole('radio', { name: 'Manual' }))
    await act(async () => {
      catalog.resolve({ ok: true, endpoint: savedProvider.baseUrl, models: [{ id: 'stale' }] })
      probe.resolve({ result: { connectivity: { success: false, latencyMs: 1, error: 'stale result' } } })
    })
    expect(dialog.queryByRole('combobox', { name: /Main Model/ })).toBeNull()
    expect(dialog.queryByText(/stale result/)).toBeNull()
    expect(fetch).toBeDisabled()
    expect(test).toBeDisabled()
    fireEvent.click(dialog.getByRole('radio', { name: 'Direct' }))
    expect(dialog.queryByRole('alert')).toBeNull()
    expect(fetch).toBeEnabled()
    expect(test).toBeEnabled()
  })

  it('keeps a saved-key probe available without sending an empty credential to the catalog', async () => {
    const probe = vi.spyOn(providersApi, 'test').mockResolvedValue({ result: { connectivity: { success: true, latencyMs: 3 } } })
    const dialog = await openEditDialog({ ...savedProvider, apiKey: '' })
    expect(dialog.getByRole('button', { name: 'Fetch models' })).toBeDisabled()
    const test = dialog.getByRole('button', { name: 'Test Connection' })
    fireEvent.click(test)
    await waitFor(() => expect(probe).toHaveBeenCalledExactlyOnceWith(savedProvider.id, { modelId: 'model-main' }))
    fireEvent.click(dialog.getByRole('radio', { name: 'Manual' }))
    expect(test).toBeDisabled()
    fireEvent.click(dialog.getByRole('radio', { name: 'Follow global' }))
    expect(test).toBeEnabled()
    expect(dialog.getByRole('button', { name: 'Fetch models' })).toBeDisabled()
  })

  it('saves a manual override with the entered URL', async () => {
    const dialog = await openEditDialog(savedProvider)
    fireEvent.click(dialog.getByRole('radio', { name: 'Manual' }))
    fireEvent.change(dialog.getByRole('textbox', { name: /Proxy URL/ }), { target: { value: 'http://proxy.example:7890' } })
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedProvider })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(savedProvider.id, expect.objectContaining({
      proxy: { mode: 'manual', url: 'http://proxy.example:7890' },
    })))
  })

  it('loads a saved manual override into the form', async () => {
    const dialog = await openEditDialog({
      ...savedProvider,
      proxy: { mode: 'manual', url: 'http://saved.example:1080' },
    })
    expect(dialog.getByRole('radio', { name: 'Manual' })).toBeChecked()
    expect(dialog.getByRole('textbox', { name: /Proxy URL/ })).toHaveValue('http://saved.example:1080')
  })

  it.each(['direct', 'manual'] as const)('preserves the hidden %s proxy when a phone only edits the name', async (mode) => {
    // Remote projections expose the mode, but never a saved proxy URL or password.
    const provider = { ...savedProvider, apiKey: '', proxy: { mode } }
    const dialog = await openEditDialog(provider, true)
    expect(dialog.getByRole('radio', { name: mode === 'manual' ? 'Manual' : 'Direct' })).toBeChecked()
    expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
    if (mode === 'manual') {
      expect(dialog.getByRole('textbox', { name: /Proxy URL/ })).toHaveValue('')
      expect(dialog.getByPlaceholderText('Saved on the computer; leave blank to keep')).toBeInTheDocument()
      expect(dialog.queryByRole('alert')).toBeNull()
    }
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    fireEvent.change(dialog.getByDisplayValue(savedProvider.name), { target: { value: 'Renamed on phone' } })
    expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled()
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(provider.id, expect.objectContaining({ name: 'Renamed on phone' })))
    expect(update.mock.calls[0]![1]).not.toHaveProperty('proxy')
  })

  it('submits an explicit proxy replacement from a phone without restoring a hidden URL', async () => {
    const provider = { ...savedProvider, apiKey: '', proxy: { mode: 'manual' as const } }
    const dialog = await openEditDialog(provider, true)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    fireEvent.change(dialog.getByRole('textbox', { name: /Proxy URL/ }), { target: { value: 'invalid' } })
    expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(dialog.getByRole('textbox', { name: /Proxy URL/ }), { target: { value: 'https://replacement.example:8443' } })
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-replacement-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      proxy: { mode: 'manual', url: 'https://replacement.example:8443' }, apiKey: 'fake-replacement-key',
    })))
  })

  it('lets a phone explicitly clear its saved direct override', async () => {
    const provider = { ...savedProvider, apiKey: '', proxy: { mode: 'direct' as const } }
    const dialog = await openEditDialog(provider, true)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    fireEvent.click(dialog.getByRole('radio', { name: 'Follow global' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(provider.id, expect.objectContaining({ proxy: null })))
  })
})

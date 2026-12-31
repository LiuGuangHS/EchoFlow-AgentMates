import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { legacyEnvName } from '../../../../src/shared/brandCompatibility'
import { isFullProviderSettingsEnv } from '../../../../src/shared/providerModelSlots'
import { providersApi } from '../../api/providers'
import { endConnection } from '../../api/connectionLifetime'
import { modelsApi, queueModelWrite } from '../../api/models'
import { api, ApiError } from '../../api/client'
import { getDesktopHost } from '../../lib/desktopHost'
import * as phone from '../../lib/phoneWorkspace'
import { useProviderStore } from '../../stores/providerStore'
import { draftRuntimeKey, useSessionRuntimeStore } from '../../stores/sessionRuntimeStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useUIStore } from '../../stores/uiStore'
import { MAGPIE_BANNER_DISMISSED_KEY, useMagpieStore } from '../../stores/magpieStore'
import { BUNDLED_PROVIDER_PRESETS } from '../../config/providerPresets'
import { translate } from '../../i18n'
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
  OfficialProviderModelSettings: ({ providerId }: { providerId: string }) => (
    <div data-testid="official-model-settings" data-provider-id={providerId} />
  ),
}))

const savedProviders: SavedProvider[] = ([
  ['xuanshuapi', '玄枢API', 'https://www.xuanshuapi.com', 'claude-sonnet-5'],
  ['fennoai', 'FennoAI', 'https://api.fenno.ai', 'claude-sonnet-5'],
  ['qiniuai', '七牛云 AI', 'https://api.qnaigc.com', 'deepseek/deepseek-v4-pro'],
] as const).map(([presetId, name, baseUrl, model]) => ({
  id: `saved-${presetId}`,
  presetId,
  name,
  baseUrl,
  apiKey: 'fake-saved-api-key',
  apiFormat: 'anthropic',
  models: { main: model, haiku: model, sonnet: model, opus: model },
}))

const clientIdentitySwitch = { name: 'Omit the client identity prompt' }

function mockActiveModels() {
  vi.spyOn(modelsApi, 'list').mockImplementation(async () => {
    const id = useProviderStore.getState().activeId
    return { models: [], provider: id ? { id, name: id } : null }
  })
  vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({
    model: { id: 'fixture', name: 'fixture', description: '', context: '' },
  })
}

afterEach(() => {
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

describe('DeepSeek preset defaults', () => {
  const originalState = useProviderStore.getState()

  beforeEach(() => {
    useProviderStore.setState({ presets: BUNDLED_PROVIDER_PRESETS })
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'magpie').mockRejectedValue(new Error('offline'))
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
    vi.spyOn(providersApi, 'create').mockImplementation(async (input) => ({
      provider: { ...input, id: 'new-deepseek', apiFormat: input.apiFormat ?? 'anthropic' },
    }))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useProviderStore.setState(originalState)
  })

  const openDeepSeek = async () => {
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('button', { name: 'DeepSeek' }).closest('[role="group"]')).toHaveAttribute('aria-label')
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toContain('deepseek-flash[1m]'))
    return { dialog, editor }
  }

  it('fills and saves all five slots as Flash with 1M enabled', async () => {
    const { dialog } = await openDeepSeek()
    expect(dialog.getAllByDisplayValue('deepseek-flash')).toHaveLength(5)
    const contextCheckboxes = dialog.getAllByRole('checkbox', { name: /1M/ })
    expect(contextCheckboxes).toHaveLength(5)
    for (const checkbox of contextCheckboxes) expect(checkbox).toBeChecked()
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-deepseek-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))

    await waitFor(() => expect(providersApi.create).toHaveBeenCalledWith(expect.objectContaining({
      presetId: 'deepseek',
      models: {
        main: 'deepseek-flash', fable: 'deepseek-flash', haiku: 'deepseek-flash',
        sonnet: 'deepseek-flash', opus: 'deepseek-flash',
      },
      model1mSupport: { main: true, fable: true, haiku: true, sonnet: true, opus: true },
    })))
  })

  it('saves a client identity opt-out on a new Anthropic provider without a reply budget', async () => {
    const { dialog, editor } = await openDeepSeek()
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-deepseek-key' } })
    const toggle = dialog.getByRole('switch', clientIdentitySwitch)
    expect(toggle).not.toBeChecked()
    expect(toggle).toHaveAccessibleDescription(/compatible models/)
    fireEvent.click(toggle)
    expect(JSON.parse(editor.value).requestCompatibility).toEqual({ omitClientIdentity: true })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(providersApi.create).toHaveBeenCalledWith(expect.objectContaining({
      presetId: 'deepseek', apiFormat: 'anthropic', requestCompatibility: { omitClientIdentity: true },
    })))
    expect(JSON.parse(editor.value)).not.toHaveProperty('env.CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY')
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.create).mock.lastCall![0]).not.toHaveProperty('settingsChanges')
  })

  it('shares the Fable window edit across Flash slots, settings JSON and the saved provider', async () => {
    const { dialog, editor } = await openDeepSeek()
    fireEvent.click(dialog.getByRole('button', { name: /Context and auto-compact/ }))
    const windows = dialog.getAllByPlaceholderText('e.g. 200000')
    expect(windows).toHaveLength(5)
    fireEvent.change(windows[1]!, { target: { value: '222000' } })
    const expected = { 'deepseek-flash': 222000 }
    expect(JSON.parse(JSON.parse(editor.value).env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual(expected)
    expect(windows[1]).toHaveAccessibleName('Fable model context')
    expect(windows[4]).toHaveAccessibleName('Opus model context')
    for (const field of windows) expect(field).toHaveValue('222000')
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-deepseek-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(providersApi.create).toHaveBeenCalledWith(expect.objectContaining({
      modelContextWindows: expected,
    })))
    expect(JSON.parse(editor.value).env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS).toBe(JSON.stringify(expected))
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.create).mock.lastCall![0]).not.toHaveProperty('settingsChanges')
  })

  it('keeps explicit windows when reopening a marked model, changing IDs and returning to a shared ID', async () => {
    const provider: SavedProvider = {
      ...savedProviders[0]!, id: 'shared-window', presetId: 'deepseek',
      models: { main: 'flash[1m]', fable: 'flash', haiku: 'flash', sonnet: 'flash', opus: 'flash' },
      modelContextWindows: { flash: 222000 },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: null })
    render(<ProviderSettings />)
    fireEvent.click(within(await screen.findByTestId('provider-shared-window')).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: /Context and auto-compact/ }))
    const main = dialog.getByRole('textbox', { name: 'Main model context' })
    const fable = dialog.getByRole('textbox', { name: 'Fable model context' })
    const fableModel = dialog.getByRole('textbox', { name: 'Fable Model' })
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toContain('flash[1m]'))
    expect(main).toHaveValue('222000')
    fireEvent.change(main, { target: { value: '234000' } })
    fireEvent.change(fableModel, { target: { value: 'other' } })
    expect(fable).toHaveValue('')
    fireEvent.change(fable, { target: { value: '330000' } })
    expect(main).toHaveValue('234000')
    fireEvent.change(fableModel, { target: { value: ' flash ' } })
    expect(fable).toHaveValue('234000')
    expect(JSON.parse(JSON.parse(editor.value).env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({ flash: 234000 })
    fireEvent.change(fableModel, { target: { value: 'other' } })
    expect(fable).toHaveValue('330000')
    fireEvent.change(fableModel, { target: { value: '' } })
    expect(fable).toBeDisabled()
    expect(JSON.parse(editor.value).env).not.toHaveProperty('ANTHROPIC_DEFAULT_FABLE_MODEL')
  })

  it('shares marker defaults until the last marked slot clears, while keeping per-slot suffixes', async () => {
    const { dialog, editor } = await openDeepSeek()
    const env = {
      ANTHROPIC_MODEL: 'same:1M',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'same[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'same',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'same',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'same',
      CUSTOM_ENV: 'keep',
    }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env }) } })
    fireEvent.click(dialog.getByRole('button', { name: /Context and auto-compact/ }))
    const fields = dialog.getAllByPlaceholderText('e.g. 200000')
    for (const field of fields) expect(field).toHaveValue('1000000')
    const mainMarker = dialog.getByRole('checkbox', { name: '1M support: main' })
    const fableMarker = dialog.getByRole('checkbox', { name: '1M support: fable' })
    expect(mainMarker).toBeChecked()
    expect(fableMarker).toBeChecked()
    expect(dialog.getByRole('checkbox', { name: '1M support: opus' })).not.toBeChecked()
    fireEvent.click(mainMarker)
    for (const field of fields) expect(field).toHaveValue('1000000')
    expect(JSON.parse(editor.value).env).toMatchObject({
      ANTHROPIC_MODEL: 'same', ANTHROPIC_DEFAULT_FABLE_MODEL: 'same[1m]',
      CLAUDE_CODE_MODEL_CONTEXT_WINDOWS: '{"same":1000000}', CUSTOM_ENV: 'keep',
    })
    fireEvent.click(fableMarker)
    for (const field of fields) expect(field).toHaveValue('')
    expect(JSON.parse(editor.value).env).not.toHaveProperty('CLAUDE_CODE_MODEL_CONTEXT_WINDOWS')
    fireEvent.change(fields[0]!, { target: { value: '2000000' } })
    fireEvent.click(fableMarker)
    for (const field of fields) expect(field).toHaveValue('2000000')
    fireEvent.change(fields[2]!, { target: { value: '256000' } })
    fireEvent.click(fableMarker)
    for (const field of fields) expect(field).toHaveValue('256000')
  })

  it('drops a cleared Fable marker and follows main only for the three fallback slots', async () => {
    const { dialog, editor } = await openDeepSeek()
    for (const name of ['Fable Model', 'Haiku Model', 'Sonnet Model', 'Opus Model']) {
      fireEvent.change(dialog.getByRole('textbox', { name }), { target: { value: '' } })
    }
    const fableMarker = dialog.getByRole('checkbox', { name: '1M support: fable' })
    expect(fableMarker).not.toBeChecked()
    expect(fableMarker).toBeDisabled()
    fireEvent.click(dialog.getByRole('button', { name: /Context and auto-compact/ }))
    fireEvent.change(dialog.getByRole('textbox', { name: 'Haiku model context' }), { target: { value: '218000' } })
    expect(dialog.getAllByDisplayValue('218000')).toHaveLength(4)
    expect(dialog.getByRole('textbox', { name: 'Fable model context' })).toHaveValue('')
    expect(JSON.parse(editor.value).env).not.toHaveProperty('ANTHROPIC_DEFAULT_FABLE_MODEL')
    fireEvent.change(dialog.getByRole('textbox', { name: 'Fable Model' }), { target: { value: 'separate:1m' } })
    expect(fableMarker).toBeChecked()
    expect(dialog.getByRole('textbox', { name: 'Fable model context' })).toHaveValue('1000000')
    expect(JSON.parse(editor.value).env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('separate[1m]')
    expect(JSON.parse(JSON.parse(editor.value).env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({
      'deepseek-flash': 218000, separate: 1000000,
    })
  })

  it('imports an explicit JSON window ahead of marker defaults and keeps the same map on save', async () => {
    const { dialog, editor } = await openDeepSeek()
    const settings = JSON.parse(editor.value)
    settings.env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS = '{"deepseek-flash":222000}'
    fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    fireEvent.click(dialog.getByRole('button', { name: /Context and auto-compact/ }))
    for (const field of dialog.getAllByPlaceholderText('e.g. 200000')) expect(field).toHaveValue('222000')
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-json-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(providersApi.create).toHaveBeenCalledWith(expect.objectContaining({
      modelContextWindows: { 'deepseek-flash': 222000 },
      model1mSupport: { main: true, fable: true, haiku: true, sonnet: true, opus: true },
    })))
    expect(JSON.parse(editor.value).env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS).toBe('{"deepseek-flash":222000}')
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.create).mock.lastCall![0]).not.toHaveProperty('settingsChanges')
  })

  it('keeps extra JSON window entries through manual edits and rejects an incomplete nested map', async () => {
    const { dialog, editor } = await openDeepSeek()
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-extra-key' } })
    const settings = JSON.parse(editor.value)
    const add = dialog.getByRole('button', { name: 'Add' })
    settings.env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS = '{"extra":'
    fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    expect(editor).toBeInvalid()
    expect(add).toBeDisabled()
    settings.env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS = '{"extra":128000,"deepseek-flash:1M":222000}'
    fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    expect(editor).toBeValid()
    fireEvent.click(dialog.getByRole('button', { name: /Context and auto-compact/ }))
    const windowField = dialog.getByRole('textbox', { name: 'Main model context' })
    expect(windowField).toHaveValue('222000')
    fireEvent.change(windowField, { target: { value: '300000' } })
    const expected = { extra: 128000, 'deepseek-flash': 300000 }
    expect(JSON.parse(JSON.parse(editor.value).env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual(expected)
    fireEvent.click(add)
    await waitFor(() => expect(providersApi.create).toHaveBeenCalledWith(expect.objectContaining({
      modelContextWindows: expected,
    })))
  })

  it('associates shared context and fallback errors with their inputs and permits correction from another slot', async () => {
    const { dialog } = await openDeepSeek()
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-validation-key' } })
    fireEvent.click(dialog.getByRole('button', { name: /Context and auto-compact/ }))
    const main = dialog.getByRole('textbox', { name: 'Main model context' })
    const fable = dialog.getByRole('textbox', { name: 'Fable model context' })
    const fallback = dialog.getByRole('textbox', { name: 'Unknown Model Fallback Window' })
    const add = dialog.getByRole('button', { name: 'Add' })
    fireEvent.change(fable, { target: { value: '12.5' } })
    expect(add).toBeDisabled()
    for (const field of [main, fable]) {
      expect(field).toBeInvalid()
      expect(field).toHaveAccessibleDescription(/Enter an integer/)
    }
    fireEvent.change(main, { target: { value: '256000' } })
    expect(fable).toBeValid()
    expect(add).toBeEnabled()
    fireEvent.change(fallback, { target: { value: '15999' } })
    expect(fallback).toBeInvalid()
    expect(fallback).toHaveAccessibleDescription(/Must be between 16000 and 10000000/)
    expect(dialog.getByRole('alert')).toBeVisible()
    expect(add).toBeDisabled()
    fireEvent.change(fallback, { target: { value: '' } })
    expect(fallback).toBeValid()
    expect(add).toBeEnabled()
  })

  it('names the protocol and authentication listboxes and keeps the form open on Escape', async () => {
    const { dialog } = await openDeepSeek()
    for (const [selection, label] of [[/Anthropic Messages/, 'API Format'], [/Bearer Token/, 'Auth Variable']] as const) {
      const trigger = dialog.getByRole('button', { name: selection })
      fireEvent.click(trigger)
      const menu = screen.getByRole('listbox', { name: label })
      fireEvent.keyDown(menu, { key: 'Escape' })
      expect(menu).not.toBeInTheDocument()
      expect(trigger).toHaveFocus()
    }
  })
})

describe('image generation protocol settings', () => {
  let originalPresets = useProviderStore.getState().presets
  beforeEach(() => {
    originalPresets = useProviderStore.getState().presets
    useProviderStore.setState({ presets: BUNDLED_PROVIDER_PRESETS })
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useProviderStore.setState({ presets: originalPresets })
  })

  it.each(['gemini_native', 'xai_images'] as const)('keeps saved %s image protocol when editing other image fields', async (protocol) => {
    const provider: SavedProvider = {
      ...savedProviders[0]!, id: 'saved-image-provider',
      imageGeneration: { model: 'image-fixture', protocol, baseUrl: 'https://images.example.test/v1', apiKey: 'fake-image-key' },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: null })
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    render(<ProviderSettings />)
    fireEvent.click(within(await screen.findByTestId('provider-saved-image-provider')).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByRole('textbox', { name: /Image model/ }), { target: { value: 'image-fixture-updated' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      imageGeneration: { model: 'image-fixture-updated', protocol, baseUrl: 'https://images.example.test/v1', apiKey: 'fake-image-key' },
    })))
  })

  it('defaults an older image configuration to OpenAI-compatible Images', async () => {
    const provider: SavedProvider = { ...savedProviders[0]!, id: 'old-images', imageGeneration: { model: 'old-image-model' } }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: null })
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    render(<ProviderSettings />)
    fireEvent.click(within(await screen.findByTestId('provider-old-images')).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('combobox', { name: 'Image API protocol' })).toHaveValue('openai_images')
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      imageGeneration: { model: 'old-image-model', protocol: 'openai_images' },
    })))
  })

  it('saves a newly selected image protocol independently from the chat protocol', async () => {
    const create = vi.spyOn(providersApi, 'create').mockImplementation(async (input) => ({
      provider: { ...input, id: 'new-images', apiFormat: input.apiFormat ?? 'anthropic' },
    }))
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    // A bundled, neutral preset stands in for a retired third-party preset.
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-new-key' } })
    fireEvent.click(dialog.getByRole('switch', { name: 'Enable image generation' }))
    fireEvent.change(dialog.getByRole('combobox', { name: 'Image API protocol' }), { target: { value: 'gemini_native' } })
    fireEvent.change(dialog.getByRole('textbox', { name: /Image model/ }), { target: { value: 'gemini-image-fixture' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      apiFormat: 'anthropic', imageGeneration: { model: 'gemini-image-fixture', protocol: 'gemini_native' },
    })))
  })

  it('resets a manually chosen image protocol when switching to another preset', async () => {
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    fireEvent.click(dialog.getByRole('switch', { name: 'Enable image generation' }))
    fireEvent.change(dialog.getByRole('combobox', { name: 'Image API protocol' }), { target: { value: 'xai_images' } })
    fireEvent.change(dialog.getByRole('textbox', { name: /Image model/ }), { target: { value: 'grok-image-fixture' } })
    expect(dialog.getByRole('combobox', { name: 'Image API protocol' })).toHaveValue('xai_images')

    // No bundled preset owns a third-party image protocol. handlePresetChange drops
    // the manual choice and resets image generation to the built-in default.
    fireEvent.click(dialog.getByRole('button', { name: 'Kimi' }))
    expect(dialog.getByRole('switch', { name: 'Enable image generation' })).not.toBeChecked()
    expect(dialog.queryByDisplayValue('grok-image-fixture')).not.toBeInTheDocument()
    fireEvent.click(dialog.getByRole('switch', { name: 'Enable image generation' }))
    expect(dialog.getByRole('combobox', { name: 'Image API protocol' })).toHaveValue('openai_images')
  })
})

describe('retired third-party provider offers', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('does not offer retired third-party presets, badges, defaults or signup offers', async () => {
    const open = vi.spyOn(getDesktopHost().shell, 'open').mockResolvedValue()
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))

    // Retired upstream and third-party promotion entries stay excluded. Assert
    // their absence explicitly so they cannot return to the provider picker.
    for (const preset of useProviderStore.getState().presets) {
      expect(preset.id).not.toMatch(/aruhub|modelflare|atlas|apismart/i)
    }
    for (const name of ['AruHub', 'Modelflare', 'Atlas Cloud', 'ApiSmart']) {
      expect(dialog.queryByRole('button', { name })).not.toBeInTheDocument()
    }
    expect(document.querySelectorAll('[aria-label="Sponsor"]')).toHaveLength(0)
    expect(document.querySelectorAll('img[src*="sponsors/"]')).toHaveLength(0)
    expect(dialog.queryByDisplayValue('https://agent.aruhub.com')).not.toBeInTheDocument()
    expect(dialog.queryByDisplayValue('https://modelflare.dev')).not.toBeInTheDocument()
    expect(dialog.queryByText(/注册即送|sign-up\?aff=|utm_campaign/)).not.toBeInTheDocument()

    // A bundled preset still exposes its own clean, no-rebate key page.
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    fireEvent.click(dialog.getByRole('button', { name: /Get API Key/ }))
    expect(open).toHaveBeenCalledWith('https://platform.deepseek.com/api_keys')
    expect(open.mock.calls[0]?.[0]).not.toMatch(/[?&](utm_|ref|aff)/i)
  })

  it('fetches models through the proxy mode chosen in the form, not the global one', async () => {
    const fetchModels = vi.spyOn(providersApi, 'fetchModels').mockResolvedValue({
      ok: true,
      endpoint: 'https://modelflare.dev/v1/models',
      models: [{ id: 'claude-opus-5-5', ownedBy: 'anthropic' }],
    })
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    // A bundled, neutral preset stands in for a retired third-party preset.
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-modelflare-key' } })
    fireEvent.click(dialog.getByRole('radio', { name: 'Direct' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Fetch models' }))
    await waitFor(() => expect(fetchModels).toHaveBeenCalledWith({
      baseUrl: 'https://api.deepseek.com/anthropic', apiKey: 'fake-modelflare-key', proxy: { mode: 'direct' },
    }))
  })

  it('does not offer Modelflare defaults, badges or signup campaigns', async () => {
    const open = vi.spyOn(getDesktopHost().shell, 'open').mockResolvedValue()
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))

    // Retired third-party presets must not restore badges, defaults or campaign
    // links. Assert the absence explicitly.
    for (const name of ['Modelflare', 'AruHub', 'Atlas Cloud', 'ApiSmart']) {
      expect(dialog.queryByRole('button', { name })).not.toBeInTheDocument()
    }
    expect(document.querySelectorAll('[aria-label="Sponsor"]')).toHaveLength(0)
    expect(document.querySelectorAll('img[src*="modelflare-logo"], img[src*="aruhub-logo"]')).toHaveLength(0)
    expect(dialog.queryByDisplayValue('https://modelflare.dev')).not.toBeInTheDocument()
    expect(dialog.queryByText(/sign-up\?utm_source|utm_campaign=cchaha/)).not.toBeInTheDocument()
    expect(useProviderStore.getState().presets.map((p) => p.id)).not.toContain('modelflare')

    // The bundled catalogue still opens its own clean, no-rebate key page.
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    fireEvent.click(dialog.getByRole('button', { name: /Get API Key/ }))
    expect(open).toHaveBeenCalledWith('https://platform.deepseek.com/api_keys')
    expect(open.mock.calls.every((call) => !/[?&](utm_|ref|aff)/i.test(String(call[0])))).toBe(true)
  })

  it('lets a preset switch protocol while the preset endpoint stays put', async () => {
    const create = vi.spyOn(providersApi, 'create').mockImplementation(async (input) => ({
      provider: { ...input, id: 'saved-deepseek', apiFormat: input.apiFormat ?? 'anthropic' },
    }))
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    // A bundled, neutral preset stands in for a retired third-party preset.
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))

    // DeepSeek is an Anthropic-endpoint preset whose protocol the user may
    // change, so it starts on the preset's own value.
    const formatTrigger = dialog.getByRole('button', { name: /Anthropic Messages \(native\)/ })
    expect(dialog.queryByText(/point the base URL at an endpoint that serves it/)).not.toBeInTheDocument()

    fireEvent.click(formatTrigger)
    fireEvent.click(await screen.findByRole('option', { name: /OpenAI Chat Completions/ }))

    expect(dialog.getByText(/point the base URL at an endpoint that serves it/)).toBeInTheDocument()
    // The address is the user's to replace, so switching must not rewrite it.
    expect(dialog.getByDisplayValue('https://api.deepseek.com/anthropic')).toBeInTheDocument()

    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-aruhub-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiFormat: 'openai_chat',
      apiKey: 'fake-aruhub-key',
    })))
  })

  it('does not warn about the endpoint while a preset keeps its own protocol', async () => {
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    // OpenCode Go is the only bundled preset that owns its per-model protocol;
    // a retired third-party preset used to be the fixture here.
    fireEvent.click(dialog.getByRole('button', { name: 'OpenCode Go' }))

    expect(dialog.getByText('OpenAI Chat Completions (proxy)')).toBeInTheDocument()
    expect(dialog.queryByRole('button', { name: /OpenAI Chat Completions \(proxy\)|Anthropic Messages/ })).toBeNull()
    expect(dialog.queryByText(/point the base URL at an endpoint that serves it/)).not.toBeInTheDocument()
  })

  it('preserves image generation disabled on an older saved ApiSmart provider', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{
      ...savedProviders[0]!, id: 'old-apismart', presetId: 'apismart', name: 'ApiSmart',
      baseUrl: 'https://gw.apismart.ai/v1', apiFormat: 'openai_chat',
    }], activeId: null })
    render(<ProviderSettings />)
    const card = await screen.findByTestId('provider-old-apismart')
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))
    expect(within(screen.getByRole('dialog')).getByRole('switch', { name: 'Enable image generation' }))
      .not.toBeChecked()
  })

  it('keeps a saved ApiSmart provider but no longer offers it as a new provider', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{
      ...savedProviders[0]!, id: 'old-apismart', presetId: 'apismart', name: 'ApiSmart',
      baseUrl: 'https://gw.apismart.ai/v1', apiFormat: 'openai_chat',
    }], activeId: null })
    render(<ProviderSettings />)
    expect(await screen.findByTestId('provider-old-apismart')).toHaveTextContent('ApiSmart')

    fireEvent.click(screen.getByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    // A retired third-party preset stays editable but is never re-offered.
    expect(dialog.getByRole('button', { name: 'DeepSeek' })).toBeInTheDocument()
    expect(dialog.queryByRole('button', { name: 'ApiSmart' })).not.toBeInTheDocument()
  })
})

describe('built-in DeepSeek Account provider', () => {
  beforeEach(() => {
    mockActiveModels()
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(useSettingsStore.getState(), 'setModel').mockResolvedValue()
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'getOfficialModels').mockResolvedValue({
      models: { main: 'deepseek-v4-pro[1m]', haiku: 'deepseek-v4-flash', sonnet: 'deepseek-v4-pro[1m]', opus: 'deepseek-v4-pro[1m]' },
    })
    useProviderStore.setState({
      providers: [], activeId: null, hasLoadedProviders: false, isLoading: false,
      providerOrder: ['claude-official', 'openai-official', 'grok-official', 'deepseek-account'],
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('lists the account provider, activates it and then shows its login and model mapping', async () => {
    let activeId: string | null = null
    vi.spyOn(providersApi, 'list').mockImplementation(async () => ({ providers: [], activeId }))
    const activate = vi.spyOn(providersApi, 'activate').mockImplementation(async (id) => {
      activeId = id
      return { ok: true }
    })

    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('tab', { name: /Official sign-in/ }))

    const card = await screen.findByTestId('deepseek-account-provider')
    expect(within(card).getByText('DeepSeek Account')).toBeInTheDocument()
    expect(within(card).getByText(/no API key required/)).toBeInTheDocument()
    expect(within(card).queryByTestId('deepseek-account-login-stub')).not.toBeInTheDocument()

    fireEvent.click(within(card).getByRole('button', { name: /DeepSeek Account/ }))

    await waitFor(() => expect(activate).toHaveBeenCalledWith('deepseek-account'))
    expect(await within(card).findByTestId('deepseek-account-login-stub')).toBeInTheDocument()
    expect(within(card).getByTestId('official-model-settings')).toHaveAttribute('data-provider-id', 'deepseek-account')
    expect(within(card).getByText('Default')).toBeInTheDocument()
  })

  it('shows no account login for the browser (phone) settings view', async () => {
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: 'deepseek-account' })

    render(<ProviderSettings browserMode />)

    const card = await screen.findByTestId('deepseek-account-provider')
    expect(within(card).getByText('DeepSeek Account')).toBeInTheDocument()
    expect(within(card).queryByTestId('deepseek-account-login-stub')).not.toBeInTheDocument()
  })
})

describe('retired third-party providers', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: savedProviders, activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('explains why a remote endpoint change needs an explicit key and allows retry', async () => {
    const provider = { ...savedProviders[0]!, apiKey: '' }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: null })
    const update = vi.spyOn(providersApi, 'update')
      .mockRejectedValueOnce(new ApiError(400, { code: 'REMOTE_PROVIDER_CREDENTIAL_REQUIRED' }))
      .mockResolvedValue({ provider })
    render(<ProviderSettings browserMode />)
    fireEvent.click(within(await screen.findByTestId(`provider-${provider.id}`)).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByDisplayValue(provider.baseUrl), { target: { value: 'https://replacement.invalid' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent('enter the model or image API key again')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    const save = dialog.getByRole('button', { name: 'Save' })
    const key = dialog.getByLabelText('API Key', { selector: 'input' })
    const description = translate('en', 'h5Settings.credentialRequired')
    save.focus()
    expect(save).toHaveAccessibleDescription(description)
    key.focus()
    expect(key).toHaveFocus()
    expect(key).toHaveAccessibleDescription(description)
    expect(dialog.getByRole('button', { name: 'Cancel' })).not.toHaveAccessibleDescription()
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-explicit-new-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(save).not.toHaveAttribute('aria-describedby')
    expect(key).not.toHaveAttribute('aria-describedby')
    await waitFor(() => expect(update).toHaveBeenLastCalledWith(provider.id, expect.objectContaining({ apiKey: 'fake-explicit-new-key', baseUrl: 'https://replacement.invalid' })))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('describes the enabled image key group only for credential errors on save', async () => {
    const provider = { ...savedProviders[0]!, apiKey: '', imageGeneration: { model: 'image-fixture' } }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: null })
    vi.spyOn(providersApi, 'update')
      .mockRejectedValueOnce(new ApiError(400, { code: 'REMOTE_PROVIDER_CREDENTIAL_REQUIRED' }))
      .mockRejectedValueOnce(new Error('private detail'))
    render(<ProviderSettings browserMode />)
    fireEvent.click(within(await screen.findByTestId(`provider-${provider.id}`)).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByLabelText('Image API Base URL'), { target: { value: 'https://image.invalid' } })
    const save = dialog.getByRole('button', { name: 'Save' })
    await act(async () => { fireEvent.click(save) })
    const imageKey = dialog.getByLabelText('Image API key')
    imageKey.focus()
    const group = dialog.getByRole('group', { name: 'Enable image generation' })
    expect(group).toContainElement(imageKey)
    expect(group).toHaveAccessibleDescription(translate('en', 'h5Settings.credentialRequired'))
    expect(imageKey).toHaveAccessibleDescription(translate('en', 'settings.providers.imageGenerationApiKeyHint'))
    await act(async () => { fireEvent.click(save) })
    expect(save).toHaveAccessibleDescription(translate('en', 'publicAccess.genericError'))
    expect(group).not.toHaveAttribute('aria-describedby')
    expect(dialog.getByLabelText('API Key', { selector: 'input' })).not.toHaveAttribute('aria-describedby')
  })

  it('loads saved providers while hiding their add-provider chips', async () => {
    render(<ProviderSettings />)
    for (const provider of savedProviders) {
      expect(await screen.findByTestId(`provider-${provider.id}`)).toHaveTextContent(provider.name)
    }
    expect(useProviderStore.getState().providers).toEqual(savedProviders)

    fireEvent.click(screen.getByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    for (const provider of savedProviders) {
      expect(dialog.queryByRole('button', { name: provider.name })).not.toBeInTheDocument()
    }
    // Retired third-party presets are not re-offered; bundled ones still are.
    expect(dialog.getByRole('button', { name: 'DeepSeek' })).toBeInTheDocument()
    expect(dialog.getByRole('button', { name: 'Custom API' })).toBeInTheDocument()
  })

  it('labels the custom preset in the active locale and prefills that label as the name', async () => {
    useSettingsStore.setState({ locale: 'zh' })
    render(<ProviderSettings />)
    await screen.findByTestId(`provider-${savedProviders[0]!.id}`)

    fireEvent.click(screen.getByRole('button', { name: /添加模型/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.queryByRole('button', { name: 'Custom' })).not.toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: '自定义模型 API' }))
    expect(dialog.getByLabelText(/配置名称/)).toHaveValue('自定义模型 API')
  })

  it.each(savedProviders)('edits and saves an existing $presetId provider without losing its connection', async (provider) => {
    const update = vi.spyOn(providersApi, 'update').mockImplementation(async (id, input) => {
      expect(id).toBe(provider.id)
      const updated = { ...provider, ...input } as SavedProvider
      vi.mocked(providersApi.list).mockResolvedValue({
        providers: savedProviders.map((saved) => saved.id === id ? updated : saved),
        activeId: null,
      })
      return { provider: updated }
    })
    render(<ProviderSettings />)
    const card = await screen.findByTestId(`provider-${provider.id}`)
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))

    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByDisplayValue(provider.baseUrl)).toBeInTheDocument()
    expect(dialog.queryByRole('button', { name: /Get API Key/ })).not.toBeInTheDocument()
    fireEvent.change(dialog.getByDisplayValue(provider.name), { target: { value: `${provider.name} edited` } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      name: `${provider.name} edited`,
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      apiFormat: provider.apiFormat,
      authStrategy: 'auth_token',
      models: provider.models,
      // A legacy third-party preset carries no context-window override; the
      // current form clears it explicitly instead of inheriting its old value.
      modelContextWindows: null,
      toolSearchEnabled: false,
      supportsNestedToolResultMedia: true,
    })))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(useProviderStore.getState().providers.find((saved) => saved.id === provider.id))
      .toMatchObject({ ...provider, name: `${provider.name} edited` })
    expect(screen.getByTestId(`provider-${provider.id}`)).toHaveTextContent(`${provider.name} edited`)
  })
})

describe('provider connection ownership', () => {
  const initial = useProviderStore.getInitialState()
  const first: SavedProvider = {
    ...savedProviders[0]!, id: 'first', name: 'First', presetId: 'custom',
    baseUrl: 'https://first.invalid', authStrategy: 'auth_token', supportsNestedToolResultMedia: true,
  }
  const second = { ...first, id: 'second', name: 'Second' }
  const result = (latencyMs: number) => ({ result: { connectivity: { success: true, latencyMs } } })
  let rows: SavedProvider[]

  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    useProviderStore.setState(initial, true)
    rows = [first, second]
    vi.spyOn(providersApi, 'magpie').mockRejectedValue(new Error('offline'))
    vi.spyOn(providersApi, 'list').mockImplementation(async () => ({ providers: structuredClone(rows), activeId: null }))
    vi.spyOn(providersApi, 'test').mockImplementation(async id => result(id === first.id ? 317 : 612))
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
    vi.spyOn(providersApi, 'update').mockImplementation(async (_id, input) => {
      // The visible credential preview can stay identical across a rotation.
      const provider = { ...first, apiFormat: input.apiFormat!, baseUrl: input.baseUrl! }
      rows = [provider, second]
      return { provider }
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useProviderStore.setState(initial, true)
  })

  const card = (id = first.id) => within(screen.getByTestId('provider-' + id))
  const testButton = (id = first.id) => card(id).getByRole('button', { name: 'Test' })
  const edit = () => {
    fireEvent.click(card().getByRole('button', { name: 'Edit' }))
    return within(screen.getByRole('dialog'))
  }
  async function start() {
    render(<ProviderSettings />)
    await screen.findByTestId('provider-first')
    fireEvent.click(testButton())
  }

  async function save(change: string) {
    const dialog = edit()
    if (change === 'key') {
      fireEvent.change(dialog.getByLabelText(/API Key/, { selector: 'input' }), { target: { value: 'fixture-rotated' } })
    } else if (change === 'address') {
      fireEvent.change(dialog.getByDisplayValue(first.baseUrl), { target: { value: 'https://changed.invalid' } })
    } else {
      fireEvent.click(dialog.getByRole('button', { name: /Anthropic Messages/ }))
      const formats = screen.getByRole('listbox', { name: 'API Format' })
      fireEvent.click(within(formats).getByRole('option', { name: /OpenAI Chat Completions/ }))
    }
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(providersApi.update).toHaveBeenCalledTimes(1)
    const [id, input] = vi.mocked(providersApi.update).mock.calls[0]!
    expect(id).toBe(first.id)
    if (change === 'key') expect(input.apiKey === 'fixture-rotated').toBe(true)
    if (change === 'address') expect(input.baseUrl).toBe('https://changed.invalid')
    if (change === 'protocol') expect(input.apiFormat).toBe('openai_chat')
  }

  it.each(['key', 'address', 'protocol'])('retires only the saved card result after changing the %s', async change => {
    await start()
    await card().findByText(/317ms/)
    fireEvent.click(testButton(second.id))
    await card(second.id).findByText(/612ms/)
    await save(change)
    expect(card().queryByText(/317ms/)).toBeNull()
    expect(card(second.id).getByText(/612ms/)).toBeVisible()
    expect(providersApi.test).toHaveBeenCalledTimes(2)
  })

  it.each(['success', 'rejection'])('rejects a late %s after a rotation and a newer probe', async outcome => {
    const pending = Promise.withResolvers<ReturnType<typeof result>>()
    vi.mocked(providersApi.test).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(result(803))
    await start()
    expect(testButton()).toBeDisabled()
    await save('key')
    expect(testButton()).toBeEnabled()
    fireEvent.click(testButton())
    await card().findByText(/803ms/)
    await act(async () => {
      if (outcome === 'success') pending.resolve(result(317))
      else pending.reject(new Error('old request'))
    })
    expect(card().getByText(/803ms/)).toBeVisible()
    expect(card().queryByText(/317ms|Request failed/)).toBeNull()
    expect(providersApi.test).toHaveBeenCalledTimes(2)
  })

  it('keeps a confirmed result on cancelled edits and equivalent list refreshes', async () => {
    await start()
    await card().findByText(/317ms/)
    const dialog = edit()
    fireEvent.change(dialog.getByDisplayValue(first.baseUrl), { target: { value: 'https://unsaved.invalid' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    await act(() => useProviderStore.getState().fetchProviders())
    expect(card().getByText(/317ms/)).toBeVisible()
    expect(providersApi.update).not.toHaveBeenCalled()
    expect(providersApi.test).toHaveBeenCalledOnce()
  })

  it('invalidates a masked key rotation even when the active catalog fails after the update', async () => {
    vi.mocked(providersApi.list).mockImplementation(async () => ({ providers: structuredClone(rows), activeId: first.id }))
    mockActiveModels()
    vi.mocked(modelsApi.list).mockRejectedValueOnce(new Error('catalog unavailable'))
    await start()
    await card().findByText(/317ms/)
    const dialog = edit()
    fireEvent.change(dialog.getByLabelText(/API Key/, { selector: 'input' }), { target: { value: 'fixture-rotated' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(translate('en', 'settings.providers.savedRefreshFailed'))
    expect(providersApi.update).toHaveBeenCalledOnce()
    expect(modelsApi.list).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(card().queryByText(/317ms/)).toBeNull()
    expect(providersApi.test).toHaveBeenCalledOnce()
  })

  it('drops catalog feedback from a cancelled edit after opening the adjacent card', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.fetchModels>>>()
    vi.spyOn(providersApi, 'fetchModels').mockReturnValueOnce(pending.promise)
    const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    render(<ProviderSettings />)
    await screen.findByTestId('provider-first')
    const dialog = edit()
    fireEvent.click(dialog.getByRole('button', { name: 'Fetch models' }))
    expect(providersApi.fetchModels).toHaveBeenCalledOnce()
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(card(second.id).getByRole('button', { name: 'Edit' }))
    await act(async () => pending.resolve({ ok: true, endpoint: first.baseUrl, models: [{ id: 'old' }] }))
    expect(toast).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue(second.name)).toBeVisible()
    expect(providersApi.update).not.toHaveBeenCalled()
  })

  it('drops a catalog response that settles during the host switch before the old form unmounts', async () => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.fetchModels>>>()
    vi.spyOn(providersApi, 'fetchModels').mockReturnValueOnce(pending.promise)
    const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    render(<ProviderSettings />)
    await screen.findByTestId('provider-first')
    fireEvent.click(edit().getByRole('button', { name: 'Fetch models' }))
    expect(providersApi.fetchModels).toHaveBeenCalledOnce()
    await act(async () => {
      endConnection()
      pending.resolve({ ok: true, endpoint: first.baseUrl, models: [{ id: 'old' }] })
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(toast).not.toHaveBeenCalled()
    expect(providersApi.fetchModels).toHaveBeenCalledOnce()
  })

  it.each(['remove', 'account', 'proxy', 'main', 'key', 'address'])('disowns a pending probe on a round trip through %s', async change => {
    const source = { kind: 'echoflow-token' as const, endpoint: 'main' as const, accountId: 'one', tokenId: 'same' }
    if (change === 'account') rows = [{ ...first, credentialSource: source }, second]
    const pending = Promise.withResolvers<ReturnType<typeof result>>()
    vi.mocked(providersApi.test).mockReturnValueOnce(pending.promise)
    await start()
    const replacement: SavedProvider = { ...first }
    if (change === 'account') replacement.credentialSource = { ...source, accountId: 'two' }
    if (change === 'proxy') replacement.proxy = { mode: 'direct' }
    if (change === 'main') replacement.models = { ...first.models, main: 'replacement' }
    if (change === 'key') replacement.apiKey = 'fixture-rotated'
    if (change === 'address') replacement.baseUrl = 'https://changed.invalid'
    await act(async () => {
      useProviderStore.setState({ providers: change === 'remove' ? [second] : [replacement, second] })
      useProviderStore.setState({ providers: rows })
      pending.resolve(result(317))
    })
    expect(card().queryByText(/317ms/)).toBeNull()
    expect(testButton()).toBeEnabled()
    expect(providersApi.test).toHaveBeenCalledOnce()
  })

  it('retires the probe after a confirmed deletion even if the refresh misses removal and id reuse', async () => {
    const probe = Promise.withResolvers<ReturnType<typeof result>>()
    vi.mocked(providersApi.test).mockReturnValueOnce(probe.promise)
    const remove = vi.spyOn(providersApi, 'delete').mockResolvedValue({ ok: true })
    await start()
    vi.mocked(providersApi.list).mockRejectedValueOnce(new Error('offline'))
    fireEvent.click(card().getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await screen.findByRole('alert')
    expect(remove).toHaveBeenCalledExactlyOnceWith(first.id)
    rows = [{ ...first, name: 'Replacement' }, second]
    await act(() => useProviderStore.getState().fetchProviders())
    await act(async () => probe.resolve(result(317)))
    expect(card().getByText('Replacement')).toBeVisible()
    expect(card().queryByText(/317ms/)).toBeNull()
    expect(testButton()).toBeEnabled()
    expect(providersApi.test).toHaveBeenCalledOnce()
  })

  it('isolates both activation and a pending test from the next host with identical ids', async () => {
    const probe = Promise.withResolvers<ReturnType<typeof result>>()
    const activation = Promise.withResolvers<{ ok: true }>()
    vi.mocked(providersApi.test).mockReturnValueOnce(probe.promise)
    vi.spyOn(providersApi, 'activate').mockReturnValueOnce(activation.promise)
    await start()
    fireEvent.click(card().getByRole('button', { name: 'Set default' }))
    await waitFor(() => expect(providersApi.activate).toHaveBeenCalledOnce())
    await act(async () => {
      endConnection()
      await useProviderStore.getState().fetchProviders()
      activation.reject(new Error('old host'))
      probe.resolve(result(317))
    })
    expect(card().queryByText(/317ms/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(testButton()).toBeEnabled()
    expect(providersApi.test).toHaveBeenCalledOnce()
    expect(providersApi.activate).toHaveBeenCalledOnce()
  })

  it('retires the open protocol menu if the saved connection is replaced under the same id', async () => {
    render(<ProviderSettings />)
    await screen.findByTestId('provider-first')
    const dialog = edit()
    fireEvent.click(dialog.getByRole('button', { name: /Anthropic Messages/ }))
    const menu = screen.getByRole('listbox', { name: 'API Format' })
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    act(() => useProviderStore.setState({ providers: [{ ...first, baseUrl: 'https://changed.invalid' }, second] }))
    fireEvent.keyDown(menu, { key: 'Enter' })
    expect(screen.queryAllByRole('dialog')).toHaveLength(0)
    expect(providersApi.update).not.toHaveBeenCalled()
  })

  it.each([/Anthropic Messages/, /Bearer Token/, /China mainland/])('discards open %s navigation on a preset change', async trigger => {
    const presets = ['Source A', 'Source B'].map(name => ({
      ...BUNDLED_PROVIDER_PRESETS.find(preset => preset.id === 'deepseek')!,
      id: name, name, baseUrl: 'https://shared.invalid',
      regionalEndpoints: [
        { region: 'cn_zh', baseUrl: 'https://shared.invalid' },
        { region: 'global_en', baseUrl: 'https://alternate.invalid' },
      ],
    }))
    useProviderStore.setState({ presets })
    render(<ProviderSettings />)
    await screen.findByTestId('provider-first')
    fireEvent.click(screen.getByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    const button = dialog.getByRole('button', { name: trigger })
    fireEvent.click(button)
    const menu = screen.getByRole('listbox')
    expect(button).toHaveAttribute('aria-controls', menu.id)
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    fireEvent.click(dialog.getByRole('button', { name: 'Source B' }))
    expect(menu.isConnected).toBe(false)
    fireEvent.keyDown(menu, { key: 'Enter' })
    expect(dialog.getByRole('button', { name: trigger })).toHaveAttribute('aria-expanded', 'false')
    expect(providersApi.update).not.toHaveBeenCalled()
  })
})

describe('provider request compatibility', () => {
  const provider = {
    ...savedProviders[0]!, id: 'compat-provider', apiFormat: 'openai_chat' as const,
    requestCompatibility: { maxOutputTokens: 64000, sampling: 'unsupported' as const, futureOption: { keep: true } },
  }
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'magpie').mockRejectedValue(new Error('offline'))
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [provider], activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({ env: { CUSTOM_ENV: 'keep' }, futureSetting: true })
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
    vi.spyOn(providersApi, 'update').mockImplementation(async (_id, input) => ({ provider: { ...provider, ...input } as SavedProvider }))
  })
  afterEach(() => { cleanup(); vi.restoreAllMocks() })
  const open = async (browserMode = false) => {
    render(<ProviderSettings browserMode={browserMode} />)
    const card = await screen.findByTestId('provider-compat-provider')
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    if (!browserMode) {
      await waitFor(() => expect((dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement).value).toContain('CUSTOM_ENV'))
    }
    return dialog
  }

  it('keeps the active image and account environment out of another provider preview', async () => {
    vi.mocked(providersApi.getSettings).mockResolvedValueOnce({ env: {
      CUSTOM_ENV: 'keep', ECHOFLOW_IMAGE_API_KEY: 'fixture-image-key', AGENTMATES_IMAGE_MODEL: 'other-image',
      [legacyEnvName('IMAGE_BASE_URL')]: 'old-image-url', AGENTMATES_DEEPSEEK_OAUTH_PROVIDER: 'old-account',
      GROK_OAUTH_FILE: 'other-file', CLAUDE_CODE_MODEL_MAX_OUTPUT_TOKENS: '{"other":16384}',
    } })
    const dialog = await open()
    const field = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    expect(field.value).not.toContain('fixture-image-key')
    expect(field.value).not.toContain('other-image')
    expect(field.value).not.toContain('other-file')
    expect(field.value).not.toContain('old-image-url')
    expect(field.value).not.toContain('old-account')
    expect(JSON.parse(field.value).env).not.toHaveProperty('CLAUDE_CODE_MODEL_MAX_OUTPUT_TOKENS')
    expect(JSON.parse(field.value).env.CUSTOM_ENV).toBe('keep')
  })

  it('pins the opening revision and keeps the draft on conflict until reopened with the latest provider', async () => {
    const original = { ...provider, editRevision: 'a'.repeat(64) }
    const changed = { ...provider, editRevision: 'b'.repeat(64), models: { ...provider.models, main: 'other-model' } }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [original], activeId: null })
    const dialog = await open()
    const notes = dialog.getByRole('textbox', { name: 'Notes' })
    fireEvent.change(notes, { target: { value: 'my draft' } })
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [changed], activeId: null })
    await act(async () => useProviderStore.getState().fetchProviders())
    const latest = { ...changed, editRevision: 'c'.repeat(64), apiKey: 'fake-new-key' }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [latest], activeId: null })
    vi.mocked(providersApi.update).mockRejectedValueOnce(new ApiError(409, { error: 'changed' }))
    const save = dialog.getByRole('button', { name: 'Save' })
    fireEvent.click(save)
    const alert = await dialog.findByRole('alert')
    expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      expectedRevision: original.editRevision, notes: 'my draft',
    }))
    expect(alert).toHaveTextContent(translate('en', 'settings.providers.editConflict'))
    expect(save).toHaveAccessibleDescription(translate('en', 'settings.providers.editConflict'))
    expect(dialog.getByLabelText(/API Key/, { selector: 'input' })).not.toHaveAttribute('aria-describedby')
    expect(notes).toHaveValue('my draft')
    expect(save).toBeDisabled()
    await waitFor(() => expect(useProviderStore.getState().providers).toEqual([latest]))
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(screen.getByTestId('provider-compat-provider')).getByRole('button', { name: 'Edit' }))
    const reopened = within(screen.getByRole('dialog'))
    expect(reopened.getByLabelText(/Main Model/, { selector: 'input' })).toHaveValue('other-model')
    expect(reopened.getByLabelText(/API Key/, { selector: 'input' })).toHaveValue(latest.apiKey)
    fireEvent.click(reopened.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(providersApi.update).toHaveBeenLastCalledWith(provider.id, expect.objectContaining({
      expectedRevision: latest.editRevision, apiKey: latest.apiKey, models: latest.models,
    }))
  })

  it.each(['settings', 'list'])('closes a committed creation when the %s refresh fails', async (failure) => {
    const create = vi.spyOn(providersApi, 'create').mockResolvedValue({ provider })
    render(<ProviderSettings />)
    await screen.findByTestId('provider-compat-provider')
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-create-key' } })
    if (failure === 'list') vi.mocked(providersApi.list).mockRejectedValueOnce(new Error('offline'))
    else vi.mocked(useSettingsStore.getState().fetchAll).mockRejectedValueOnce(new ApiError(409, {}))
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Add' })) })
    expect(create).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent(translate('en', 'settings.providers.savedRefreshFailed'))
  })

  it('closes a committed active edit when the store cannot refresh settings', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    vi.mocked(providersApi.update).mockResolvedValueOnce({ provider, modelSelectionCommitted: true })
    const dialog = await open()
    const refresh = vi.spyOn(modelsApi, 'list').mockRejectedValueOnce(new ApiError(409, {}))
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: { id: 'current', name: 'Current', context: '', description: '' } })
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Save' })) })
    expect(providersApi.update).toHaveBeenCalledOnce()
    expect(refresh).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent(translate('en', 'settings.providers.savedRefreshFailed'))
  })

  it('omits untouched 1M and proxy objects with extensions on rename', async () => {
    const saved = {
      ...provider,
      model1mSupport: { main: false, fable: false, haiku: false, sonnet: false, opus: false, futureSlot: true },
      proxy: { mode: 'follow_global' as const, futureOption: 'keep' },
      modelContextWindows: { 'catalog-only': 192000 },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    fireEvent.change(dialog.getByDisplayValue(saved.name), { target: { value: 'Renamed' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledOnce())
    const input = vi.mocked(providersApi.update).mock.lastCall![1]
    expect(input.name).toBe('Renamed')
    expect.soft(input).not.toHaveProperty('model1mSupport')
    expect.soft(input).not.toHaveProperty('proxy')
    expect(input).not.toHaveProperty('modelContextWindows')
  })

  it.each(['disabled', 'missing'])('respects %s 1M flags over legacy suffixes during an unrelated edit', async (flags) => {
    const saved = {
      ...provider, models: { ...provider.models, main: 'legacy-main:1m', haiku: 'small:1m', opus: 'large[1m]' },
      ...(flags === 'disabled' && {
        model1mSupport: { main: false, fable: false, haiku: false, sonnet: true, opus: false },
      }),
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    for (const slot of ['haiku', 'opus']) {
      const box = dialog.getByRole('checkbox', { name: new RegExp('1M support: ' + slot, 'i') })
      if (flags === 'disabled') expect.soft(box).not.toBeChecked()
      else expect.soft(box).toBeChecked()
    }
    fireEvent.change(dialog.getByDisplayValue(saved.name), { target: { value: 'Renamed' } })
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    const env = flags === 'missing' ? { ANTHROPIC_MODEL: 'new-main' } : { CUSTOM_ENV: 'changed' }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env }) } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledOnce())
    const input = vi.mocked(providersApi.update).mock.lastCall![1]
    expect.soft(input).not.toHaveProperty('model1mSupport')
    expect.soft(input).not.toHaveProperty('modelContextWindows')
    expect(input.models).toEqual({ ...saved.models, main: env.ANTHROPIC_MODEL ?? saved.models.main })
  })

  it('keeps an explicitly disabled main slot when only a role model has a pasted 1M marker', async () => {
    const saved = {
      ...provider, models: { ...provider.models, main: 'legacy:1m', sonnet: 'old-sonnet' },
      model1mSupport: { main: false, fable: false, haiku: false, sonnet: true, opus: false },
      modelContextWindows: { 'old-sonnet': 1000000, 'catalog-only': 192000 },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    fireEvent.change(dialog.getByRole('textbox', { name: 'Settings JSON' }), {
      target: { value: '{"env":{"ANTHROPIC_DEFAULT_SONNET_MODEL":"new-sonnet[1m]"}}' },
    })
    expect.soft(dialog.getByRole('checkbox', { name: /1M support: main/i })).not.toBeChecked()
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledOnce())
    const input = vi.mocked(providersApi.update).mock.lastCall![1]
    expect(input.models).toEqual({ ...saved.models, sonnet: 'new-sonnet' })
    expect(input).not.toHaveProperty('model1mSupport')
    expect(input.modelContextWindows).toEqual({ 'new-sonnet': 1000000, 'catalog-only': 192000 })
  })

  it('clears the last 1M slot, Fable and a proxy override when explicitly removed', async () => {
    const saved = {
      ...provider, models: { ...provider.models, fable: 'custom-fable' },
      model1mSupport: { main: false, fable: true, haiku: false, sonnet: false, opus: false },
      modelContextWindows: { 'custom-fable': 1000000 },
      proxy: { mode: 'direct' as const },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const json = JSON.parse(editor.value)
    delete json.env.ANTHROPIC_DEFAULT_FABLE_MODEL
    delete json.env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS
    fireEvent.change(editor, { target: { value: JSON.stringify(json) } })
    fireEvent.click(dialog.getByRole('radio', { name: 'Follow global' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(saved.id, expect.objectContaining({
      models: provider.models, model1mSupport: null, modelContextWindows: null, proxy: null,
    })))
  })

  it('preserves the other model slots, 1M and context windows on a main-only paste', async () => {
    const saved = {
      ...provider,
      models: { main: 'old-main', fable: 'fable', haiku: 'haiku', sonnet: 'sonnet', opus: 'opus' },
      model1mSupport: { main: false, fable: true, haiku: false, sonnet: true, opus: false },
      modelContextWindows: { fable: 1500000, sonnet: 1000000, haiku: 88000, opus: 96000, 'catalog-only': 192000 },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    fireEvent.change(editor, { target: { value: '{"env":{"ANTHROPIC_MODEL":"new-main"}}' } })
    expect.soft(dialog.getByLabelText(/Fable Model/, { selector: 'input' })).toHaveValue('fable')
    expect.soft(dialog.getByRole('checkbox', { name: /1M support: sonnet/i })).toBeChecked()
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledOnce())
    const input = vi.mocked(providersApi.update).mock.lastCall![1]
    expect({ ...saved, ...input }).toMatchObject({
      models: { ...saved.models, main: 'new-main' },
      model1mSupport: saved.model1mSupport, modelContextWindows: saved.modelContextWindows,
    })
  })

  it('keeps the pending settings read when pasted JSON switches the preset before creation', async () => {
    let finish!: (value: Record<string, unknown>) => void
    vi.mocked(providersApi.getSettings).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const create = vi.spyOn(providersApi, 'create').mockResolvedValue({ provider })
    render(<ProviderSettings />)
    await screen.findByTestId('provider-compat-provider')
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }))
    const dialog = within(screen.getByRole('dialog'))
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    await waitFor(() => expect(providersApi.getSettings).toHaveBeenCalledOnce())
    const env = {
      ANTHROPIC_BASE_URL: 'https://pasted.invalid', ANTHROPIC_AUTH_TOKEN: 'fake-pasted',
      ANTHROPIC_MODEL: 'pasted-main', CUSTOM_ENV: 'after',
    }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env }) } })
    const add = dialog.getByRole('button', { name: 'Add' })
    expect.soft(add).toBeDisabled()
    await act(async () => finish({ env: { CUSTOM_ENV: 'before', OTHER_ENV: 'keep' }, other: 'untouched' }))
    expect(JSON.parse(editor.value).env.CUSTOM_ENV).toBe('after')
    expect(add).toBeEnabled()
    await act(async () => { fireEvent.click(add) })
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      presetId: 'custom', baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_AUTH_TOKEN,
      models: expect.objectContaining({ main: 'pasted-main' }),
      settingsChanges: [{ env: true, key: 'CUSTOM_ENV', previous: 'before', value: 'after' }],
    }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(providersApi.getSettings).toHaveBeenCalledOnce()
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
  })

  it('keeps provider fields when pasting a shared JSON fragment on a legacy host', async () => {
    const saved = {
      ...provider, autoCompactWindow: 128000, toolSearchEnabled: true, disableExperimentalBetas: true,
      modelContextWindows: { [provider.models.main]: 256000 },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    fireEvent.change(editor, { target: { value: '{"env":{"CUSTOM_ENV":"changed"}}' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledOnce())
    const input = vi.mocked(providersApi.update).mock.lastCall![1]
    expect(input).not.toHaveProperty('expectedRevision')
    expect(input).not.toHaveProperty('modelContextWindows')
    expect(input).toMatchObject({
      requestCompatibility: saved.requestCompatibility, autoCompactWindow: 128000,
      toolSearchEnabled: true, disableExperimentalBetas: true,
      models: saved.models, apiKey: saved.apiKey, baseUrl: saved.baseUrl,
    })
    expect(input.settingsChanges).toEqual([{ env: true, key: 'CUSTOM_ENV', previous: 'keep', value: 'changed' }])
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
  })

  it('applies a partial budget edit without resetting other compatibility options', async () => {
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const env = { CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '42000', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env }) } })
    expect(dialog.getByRole('textbox', { name: 'Reply output budget' })).toHaveValue('42000')
    const next = JSON.parse(editor.value)
    next.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS = '48000'
    fireEvent.change(editor, { target: { value: JSON.stringify(next) } })
    expect(dialog.getByRole('textbox', { name: 'Reply output budget' })).toHaveValue('48000')
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      requestCompatibility: { ...provider.requestCompatibility, maxOutputTokens: 48000 }, disableExperimentalBetas: true,
    })))
  })

  it('honors explicit removal of managed fields from the full JSON editor', async () => {
    const saved = {
      ...provider, apiFormat: 'anthropic' as const, autoCompactWindow: 128000,
      toolSearchEnabled: true, disableExperimentalBetas: true,
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const json = JSON.parse(editor.value)
    delete json.requestCompatibility
    delete json.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    delete json.env.ENABLE_TOOL_SEARCH
    delete json.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
    fireEvent.change(editor, { target: { value: JSON.stringify(json) } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      requestCompatibility: null, autoCompactWindow: null, toolSearchEnabled: false, disableExperimentalBetas: false,
    })))
  })

  it('applies explicit off values in a fragment while retaining the budget, identity choice and extensions', async () => {
    const saved = {
      ...provider, toolSearchEnabled: true, disableExperimentalBetas: true, autoCompactWindow: 96000,
      requestCompatibility: { ...provider.requestCompatibility, omitClientIdentity: true },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    const env = { ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '0' }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env, requestCompatibility: { reasoning: 'unsupported' } }) } })
    expect(dialog.getByRole('switch', clientIdentitySwitch)).toBeChecked()
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      requestCompatibility: { ...saved.requestCompatibility, reasoning: 'unsupported' },
      toolSearchEnabled: false, disableExperimentalBetas: false, autoCompactWindow: 96000,
    })))
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.update).mock.lastCall![1]).not.toHaveProperty('settingsChanges')
  })

  it('does not publish an inactive connection when saving a provider with a rejected edit', async () => {
    const dialog = await open()
    vi.mocked(providersApi.update).mockRejectedValueOnce(new Error('provider was deleted'))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(providersApi.update).toHaveBeenCalledOnce()
  })

  it('keeps a failed settings edit open with the original JSON ready to retry', async () => {
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const settings = JSON.parse(editor.value)
    settings.env.CUSTOM_ENV = 'changed'
    fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    vi.mocked(providersApi.update).mockRejectedValueOnce(new ApiError(405, { error: 'Unsupported method' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(JSON.parse(editor.value).env.CUSTOM_ENV).toBe('changed')
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      settingsChanges: [{ env: true, key: 'CUSTOM_ENV', previous: 'keep', value: 'changed' }],
    }))
  })

  it('keeps the JSON draft if shared settings could not be loaded', async () => {
    vi.mocked(providersApi.getSettings).mockRejectedValueOnce(new Error('read failed'))
    render(<ProviderSettings />)
    const card = await screen.findByTestId('provider-compat-provider')
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toContain('{}'))
    fireEvent.change(editor, { target: { value: '{"env":{"EXTRA":"new"}}' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(JSON.parse(editor.value).env.EXTRA).toBe('new')
    expect(providersApi.update).not.toHaveBeenCalled()
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
  })

  it('patches a single JSON context window and allows clearing the full map on the same models', async () => {
    const saved = {
      ...provider, models: { ...provider.models, fable: 'fable' },
      modelContextWindows: { [provider.models.main]: 256000, fable: 192000, catalog: 64000 },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const full = JSON.parse(editor.value)
    const env = { CLAUDE_CODE_MODEL_CONTEXT_WINDOWS: '{"fable":160000}' }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env }) } })
    expect(JSON.parse(JSON.parse(editor.value).env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS)).toEqual({
      ...saved.modelContextWindows, fable: 160000,
    })
    delete full.env.CLAUDE_CODE_MODEL_CONTEXT_WINDOWS
    fireEvent.change(editor, { target: { value: JSON.stringify(full) } })
    expect(JSON.parse(editor.value).env).not.toHaveProperty('CLAUDE_CODE_MODEL_CONTEXT_WINDOWS')
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      models: saved.models, modelContextWindows: null,
    })))
  })

  it('keeps unknown 1M flags when switching off the last known slot', async () => {
    const saved = {
      ...provider,
      model1mSupport: { main: true, fable: false, haiku: false, sonnet: false, opus: false, futureSlot: true },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    fireEvent.click(dialog.getByRole('checkbox', { name: '1M support: main' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledOnce())
    expect(vi.mocked(providersApi.update).mock.lastCall![1].model1mSupport).toEqual({
      ...saved.model1mSupport, main: false,
    })
  })

  it('merges a compatibility fragment and its environment budget together', async () => {
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    const settings = {
      requestCompatibility: { reasoning: 'unsupported' },
      env: { CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '32000' },
    }
    fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    expect(dialog.getByRole('textbox', { name: 'Reply output budget' })).toHaveValue('32000')
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      requestCompatibility: { ...provider.requestCompatibility, maxOutputTokens: 32000, reasoning: 'unsupported' },
    })))
  })

  it('lets an older Chat provider opt out of the client identity prompt alongside its budget', async () => {
    const dialog = await open()
    const toggle = dialog.getByRole('switch', clientIdentitySwitch)
    expect(toggle).not.toBeChecked()
    fireEvent.click(toggle)
    fireEvent.change(dialog.getByRole('textbox', { name: 'Reply output budget' }), { target: { value: '48000' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      requestCompatibility: { ...provider.requestCompatibility, maxOutputTokens: 48000, omitClientIdentity: true },
    })))
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.update).mock.lastCall![1]).not.toHaveProperty('settingsChanges')
  })

  it('validates client identity edits in Anthropic JSON and clears the last option on save', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{ ...provider, apiFormat: 'anthropic' }], activeId: null })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const settings = JSON.parse(editor.value)
    const save = dialog.getByRole('button', { name: 'Save' })
    settings.requestCompatibility = { omitClientIdentity: 'true' }
    fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    expect(editor).toBeInvalid()
    expect(save).toBeDisabled()

    settings.requestCompatibility = { omitClientIdentity: true }
    fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    const toggle = dialog.getByRole('switch', clientIdentitySwitch)
    expect(toggle).toBeChecked()
    expect(JSON.parse(editor.value).requestCompatibility).toEqual({ omitClientIdentity: true })
    fireEvent.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(JSON.parse(editor.value)).not.toHaveProperty('requestCompatibility')
    fireEvent.click(save)
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      requestCompatibility: null,
    })))
  })

  it('loads the saved Responses client identity choice and hides it on native cloud protocols', async () => {
    const saved: SavedProvider = {
      ...provider, presetId: 'custom', apiFormat: 'openai_responses',
      requestCompatibility: { ...provider.requestCompatibility, omitClientIdentity: true },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: null })
    const dialog = await open()
    const toggle = dialog.getByRole('switch', clientIdentitySwitch)
    expect(toggle).toBeChecked()
    fireEvent.click(toggle)
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    expect(JSON.parse(editor.value).requestCompatibility).toEqual(provider.requestCompatibility)

    const format = dialog.getByRole('button', { name: /OpenAI Responses API/ })
    for (const label of [/Google Gemini API/, /Google Vertex AI/, /Azure OpenAI/, /AWS Bedrock Converse/]) {
      fireEvent.click(format)
      fireEvent.click(screen.getByRole('option', { name: label }))
      expect(format).toHaveTextContent(label)
      expect(dialog.queryByRole('switch', clientIdentitySwitch)).toBeNull()
    }
  })

  it('drops the client identity choice when switching to an official endpoint before saving', async () => {
    const dialog = await open()
    fireEvent.click(dialog.getByRole('switch', clientIdentitySwitch))
    fireEvent.change(dialog.getByDisplayValue(provider.baseUrl), { target: { value: 'https://api.anthropic.com' } })
    expect(dialog.queryByRole('switch', clientIdentitySwitch)).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      baseUrl: 'https://api.anthropic.com', requestCompatibility: provider.requestCompatibility,
    })))
  })

  it('hides the client identity switch in the browser compatibility editor', async () => {
    const dialog = await open(true)
    expect(dialog.getByRole('textbox', { name: 'Reply output budget' })).toHaveValue('64000')
    expect(dialog.queryByRole('switch', clientIdentitySwitch)).toBeNull()
  })

  it('keeps the client identity switch out of SiHub token edits and official account settings', async () => {
    const siHub: SavedProvider = {
      ...provider, presetId: 'echoflowai', apiFormat: 'anthropic', baseUrl: 'https://api.echoflowai.cc',
      credentialSource: { kind: 'echoflow-token', endpoint: 'main', tokenId: 'fixture-token' },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [siHub], activeId: null })
    const dialog = await open()
    expect(dialog.getByRole('textbox', { name: 'Reply output budget' })).toHaveValue('64000')
    expect(dialog.queryByRole('switch', clientIdentitySwitch)).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('tab', { name: /Official sign-in/ }))
    expect(screen.getByTestId('official-model-settings')).toHaveAttribute('data-provider-id', 'claude-official')
    expect(screen.queryByRole('switch', clientIdentitySwitch)).toBeNull()
  })

  it('discards a queued shared edit before it can reach a different connection', async () => {
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    fireEvent.change(editor, { target: { value: '{"env":{"CUSTOM_ENV":"changed"}}' } })
    const pending = Promise.withResolvers<void>()
    const earlier = queueModelWrite(() => pending.promise)
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await act(async () => {
      endConnection()
      pending.resolve()
      await expect(earlier).rejects.toMatchObject({ name: 'AbortError' })
    })
    expect(providersApi.update).not.toHaveBeenCalled()
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
  })

  it('stops an edit after disconnecting during the combined settings write', async () => {
    const dialog = await open()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.update>>>()
    vi.mocked(providersApi.update).mockReturnValueOnce(pending.promise)
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    fireEvent.change(editor, { target: { value: '{"env":{"CUSTOM_ENV":"changed"}}' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      settingsChanges: [{ env: true, key: 'CUSTOM_ENV', previous: 'keep', value: 'changed' }],
    })))
    const replacement = { ...provider, name: 'New host' }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [replacement], activeId: null })
    await act(async () => endConnection())
    expect(providersApi.list).toHaveBeenCalledTimes(2)
    await act(async () => pending.resolve({ provider }))
    expect(providersApi.update).toHaveBeenCalledOnce()
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(providersApi.list).toHaveBeenCalledTimes(2)
    expect(useProviderStore.getState().providers).toEqual([replacement])
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('preserves the active environment and explicit custom JSON edits on an inactive card', async () => {
    const other = savedProviders[1]!
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider, other], activeId: other.id })
    vi.mocked(providersApi.getSettings).mockResolvedValue({
      env: { ANTHROPIC_MODEL: 'other-model', ANTHROPIC_BASE_URL: other.baseUrl, CUSTOM_ENV: 'keep' },
    })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const edited = JSON.parse(editor.value)
    edited.env.CUSTOM_ENV = 'changed'
    fireEvent.change(editor, { target: { value: JSON.stringify(edited) } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledOnce())
    expect(vi.mocked(providersApi.update).mock.lastCall![1].settingsChanges).toEqual([
      { env: true, key: 'CUSTOM_ENV', previous: 'keep', value: 'changed' },
    ])
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
  })

  const activeEnv = {
    ANTHROPIC_BASE_URL: 'https://active.invalid', ANTHROPIC_AUTH_TOKEN: 'hidden-token',
    ANTHROPIC_MODEL: provider.models.main, ANTHROPIC_DEFAULT_HAIKU_MODEL: provider.models.haiku,
    ANTHROPIC_DEFAULT_SONNET_MODEL: provider.models.sonnet, ANTHROPIC_DEFAULT_OPUS_MODEL: provider.models.opus,
    ECHOFLOW_IMAGE_API_KEY: 'hidden-image', GROK_OAUTH_FILE: 'hidden-account',
    CLAUDE_CODE_ATTRIBUTION_HEADER: '1', CLAUDE_CODE_MODEL_MAX_OUTPUT_TOKENS: '{"saved":16384}',
    CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '64000', CLAUDE_CODE_PROVIDER_CLIENT_IDENTITY: 'omit',
    CUSTOM_ENV: 'keep', OTHER: 'original', REMOVE: 'old',
  }

  it.each(['rename', 'budget'])('leaves the active environment intact if a %s edit fails', async edit => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    vi.mocked(providersApi.getSettings).mockResolvedValue({ env: activeEnv, futureSetting: true })
    vi.mocked(providersApi.update).mockRejectedValueOnce(new Error('provider write failed'))
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    if (edit === 'rename') {
      fireEvent.change(dialog.getByDisplayValue(provider.name), { target: { value: 'Renamed' } })
    } else {
      const settings = JSON.parse(editor.value)
      settings.env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS = '32000'
      fireEvent.change(editor, { target: { value: JSON.stringify(settings) } })
    }
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(JSON.parse(editor.value)).toMatchObject({ futureSetting: true, env: { CUSTOM_ENV: 'keep' } })
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.update).mock.lastCall![1]).not.toHaveProperty('settingsChanges')
    expect(providersApi.getSettings).toHaveBeenCalledOnce()
    expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining(
      edit === 'rename' ? { name: 'Renamed' } : { requestCompatibility: { ...provider.requestCompatibility, maxOutputTokens: 32000 } },
    ))
    expect(editor.value).not.toMatch(/hidden-|ECHOFLOW_IMAGE_API_KEY|GROK_OAUTH_FILE/)
  })

  it.each(['full preview', 'fragment'])('only sends edited shared keys from an active %s', async edit => {
    mockActiveModels()
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    vi.mocked(providersApi.getSettings).mockResolvedValueOnce({ env: activeEnv })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const json = edit === 'full preview' ? JSON.parse(editor.value) : { env: {} }
    json.env.CUSTOM_ENV = 'changed'
    delete json.env.REMOVE
    fireEvent.change(editor, { target: { value: JSON.stringify(json) } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(providersApi.update).toHaveBeenCalledOnce()
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(providersApi.getSettings).toHaveBeenCalledOnce()
    const changes = vi.mocked(providersApi.update).mock.lastCall![1].settingsChanges
    expect(changes).toEqual([
      { env: true, key: 'CUSTOM_ENV', previous: 'keep', value: 'changed' },
      ...(edit === 'full preview' ? [{ env: true, key: 'REMOVE', previous: 'old', remove: true }] : []),
    ])
    expect(JSON.stringify(changes)).not.toMatch(/hidden-|OTHER|ECHOFLOW_IMAGE_API_KEY|GROK_OAUTH_FILE/)
    expect(editor.value).not.toMatch(/hidden-|ECHOFLOW_IMAGE_API_KEY|GROK_OAUTH_FILE/)
  })

  it('keeps omitted custom keys when model controls expand a pasted fragment into a full preview', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    vi.mocked(providersApi.getSettings).mockResolvedValue({ env: activeEnv })
    vi.mocked(providersApi.update).mockRejectedValueOnce(new Error('provider write failed'))
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const env = { ANTHROPIC_BASE_URL: provider.baseUrl, CUSTOM_ENV: 'changed' }
    fireEvent.change(editor, { target: { value: JSON.stringify({ env }) } })
    fireEvent.change(dialog.getByLabelText(/Main Model/, { selector: 'input' }), { target: { value: 'new-main' } })
    expect(isFullProviderSettingsEnv(JSON.parse(editor.value).env)).toBe(true)
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      settingsChanges: [{ env: true, key: 'CUSTOM_ENV', previous: 'keep', value: 'changed' }],
      models: expect.objectContaining({ main: 'new-main' }),
    }))
    expect(editor.value).not.toMatch(/hidden-|ECHOFLOW_IMAGE_API_KEY|GROK_OAUTH_FILE/)
  })

  it.each(['offline', 'malformed'])('stops an active shared edit when the current environment is %s', async problem => {
    mockActiveModels()
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    if (problem === 'offline') vi.mocked(providersApi.getSettings).mockRejectedValueOnce(new Error('offline'))
    else vi.mocked(providersApi.getSettings).mockResolvedValueOnce({ env: 'unknown format' })
    render(<ProviderSettings />)
    const card = await screen.findByTestId('provider-compat-provider')
    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toBe('{}'))
    fireEvent.change(editor, { target: { value: '{"env":{"CUSTOM_ENV":"changed"}}' } })
    await act(async () => { fireEvent.click(dialog.getByRole('button', { name: 'Save' })) })
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(providersApi.update).not.toHaveBeenCalled()
    expect(dialog.getByRole('alert')).toBeVisible()
    expect(JSON.parse(editor.value).env.CUSTOM_ENV).toBe('changed')
  })

  it('keeps a manual choice made during the combined write of an active edit', async () => {
    mockActiveModels()
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider], activeId: provider.id })
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.update>>>()
    vi.mocked(providersApi.update).mockReturnValueOnce(pending.promise)
    const put = vi.spyOn(api, 'put').mockResolvedValue({ ok: true, model: 'picked' })
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    fireEvent.change(editor, { target: { value: '{"env":{"CUSTOM_ENV":"changed"}}' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      settingsChanges: [{ env: true, key: 'CUSTOM_ENV', previous: 'keep', value: 'changed' }],
    })))
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    await act(async () => {
      const pick = useSettingsStore.getState().setModel('picked')
      pending.resolve({ provider, modelSelectionCommitted: true })
      await pick
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: 'picked' })
  })

  it('replaces the previous key when pasting an external cc-switch proxy, even on edit', async () => {
    const existing = { ...provider, apiFormat: 'anthropic' as const, authStrategy: 'auth_token' as const }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [existing], activeId: null })
    const probe = vi.spyOn(providersApi, 'testConfig').mockResolvedValue({ result: { connectivity: { success: true, latencyMs: 1 } } })
    const dialog = await open()
    const env = {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721',
      ANTHROPIC_API_KEY: 'PROXY_MANAGED',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'request-model',
      ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'Display name',
    }
    fireEvent.change(dialog.getByRole('textbox', { name: 'Settings JSON' }), { target: { value: JSON.stringify({ env }) } })
    fireEvent.click(dialog.getByRole('button', { name: /Test Connection/ }))
    const expected = { baseUrl: env.ANTHROPIC_BASE_URL, apiKey: env.ANTHROPIC_API_KEY, authStrategy: 'api_key' }
    await waitFor(() => expect(probe).toHaveBeenCalledWith(expect.objectContaining({ ...expected, modelId: 'request-model' })))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith(existing.id, expect.objectContaining(expected)))
  })
  it.each([
    ['google_vertex', 'Google Vertex AI', 'https://aiplatform.googleapis.com/v1/projects/p/locations/global'],
    ['bedrock_converse', 'AWS Bedrock Converse', 'https://bedrock-runtime.us-east-1.amazonaws.com'],
  ] as const)('uses %s environment authentication for catalog, unsaved probe and explicit key removal', async (apiFormat, label, baseUrl) => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{ ...provider, presetId: 'custom', apiFormat, baseUrl }], activeId: null })
    const catalog = vi.spyOn(providersApi, 'fetchModels').mockResolvedValue({ ok: true, endpoint: baseUrl, models: [] })
    const probe = vi.spyOn(providersApi, 'testConfig').mockResolvedValue({ result: { connectivity: { success: true, latencyMs: 5 } } })
    const dialog = await open()
    expect(dialog.getByRole('button', { name: new RegExp(label) })).toBeInTheDocument()
    const key = dialog.getByLabelText(/API Key/, { selector: 'input' })
    fireEvent.change(key, { target: { value: '' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Advanced compatibility' }))
    fireEvent.change(dialog.getByRole('combobox', { name: 'Service tier' }), { target: { value: 'priority' } })
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    const settings = JSON.parse(editor.value)
    expect(settings.requestCompatibility.serviceTier).toBe('priority')
    fireEvent.change(editor, { target: { value: JSON.stringify({ ...settings, unrelated: 1 }) } })
    expect(key).toHaveValue('')
    fireEvent.click(dialog.getByRole('button', { name: 'Fetch models' }))
    await waitFor(() => expect(catalog).toHaveBeenCalledWith(expect.objectContaining({ apiFormat, baseUrl, apiKey: '' })))
    fireEvent.click(dialog.getByRole('button', { name: /Test Connection/ }))
    await waitFor(() => expect(probe).toHaveBeenCalledWith(expect.objectContaining({
      apiFormat, baseUrl, apiKey: '', requestCompatibility: expect.objectContaining({ serviceTier: 'priority' }),
    })))
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith(provider.id, expect.objectContaining({
      apiFormat, baseUrl, apiKey: '', requestCompatibility: expect.objectContaining({ futureOption: { keep: true }, serviceTier: 'priority' }),
    })))
  })
  it('keeps desktop-only service tier out of the remote browser compatibility form', async () => {
    const dialog = await open(true)
    fireEvent.click(dialog.getByRole('button', { name: 'Advanced compatibility' }))
    expect(dialog.queryByRole('combobox', { name: 'Service tier' })).toBeNull()
  })

  it('offers all cloud protocols and requires a credential for Gemini and Azure', async () => {
    const dialog = await open()
    fireEvent.click(dialog.getByRole('button', { name: /OpenAI Chat Completions/ }))
    for (const title of ['Google Gemini API', 'Google Vertex AI', 'Azure OpenAI', 'AWS Bedrock Converse']) {
      expect(await screen.findByText(new RegExp(title))).toBeInTheDocument()
    }
    fireEvent.click(screen.getByText(/Azure OpenAI/))
    fireEvent.click(dialog.getByRole('button', { name: 'Advanced compatibility' }))
    expect(dialog.getByRole('combobox', { name: 'Output token field' })).toBeInTheDocument()
    fireEvent.change(dialog.getByLabelText(/API Key/, { selector: 'input' }), { target: { value: '' } })
    expect(dialog.getByRole('button', { name: 'Fetch models' })).toBeDisabled()
    expect(dialog.getByRole('button', { name: /Test Connection/ })).toBeDisabled()
    expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
  })
  it('drops a pending probe result after switching the draft protocol', async () => {
    let resolveProbe!: (result: Awaited<ReturnType<typeof providersApi.testConfig>>) => void
    const probe = vi.spyOn(providersApi, 'testConfig').mockImplementationOnce(() => new Promise(resolve => { resolveProbe = resolve }))
    const dialog = await open()
    fireEvent.click(dialog.getByRole('button', { name: /Test Connection/ }))
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(1))
    fireEvent.click(dialog.getByRole('button', { name: /OpenAI Chat Completions/ }))
    fireEvent.click(screen.getByText(/Google Vertex AI/))
    await act(async () => resolveProbe({ result: { connectivity: { success: false, latencyMs: 1, error: 'previous-protocol' } } }))
    expect(dialog.queryByText(/previous-protocol/)).toBeNull()
    expect(dialog.getByRole('button', { name: /Test Connection/ })).toBeEnabled()
  })
  it('describes JSON errors alongside the editing instructions', async () => {
    const dialog = await open()
    const field = dialog.getByRole('textbox', { name: 'Settings JSON' })
    const instructions = field.getAttribute('aria-describedby')!
    expect(document.getElementById(instructions)).toBeVisible()
    fireEvent.change(field, { target: { value: '{' } })
    expect(field).toBeInvalid()
    const alert = dialog.getByRole('alert')
    expect(field.getAttribute('aria-describedby')?.split(' ')).toEqual([instructions, alert.id])
  })

  it('loads, edits and saves compatibility while preserving unknown provider fields', async () => {
    const dialog = await open()
    const budget = dialog.getByRole('textbox', { name: 'Reply output budget' })
    const imageGeneration = dialog.getByRole('switch', { name: 'Enable image generation' })
    const settingsJson = dialog.getByRole('textbox', { name: 'Settings JSON' })
    expect(settingsJson.compareDocumentPosition(imageGeneration) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(budget).toHaveValue('64000')
    fireEvent.change(budget, { target: { value: '48000' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Advanced compatibility' }))
    expect(dialog.getByRole('combobox', { name: 'Sampling parameters' })).toHaveValue('unsupported')
    fireEvent.change(dialog.getByRole('combobox', { name: 'Output token field' }), { target: { value: 'max_completion_tokens' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith('compat-provider', expect.objectContaining({ requestCompatibility: { maxOutputTokens: 48000, sampling: 'unsupported', outputTokenField: 'max_completion_tokens', futureOption: { keep: true } } })))
    const settings = JSON.parse((settingsJson as HTMLTextAreaElement).value)
    expect(settings).toMatchObject({ futureSetting: true, env: { CUSTOM_ENV: 'keep', CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '48000' } })
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.update).mock.lastCall![1]).not.toHaveProperty('settingsChanges')
  })
  it('disables save for invalid budgets and clearing sends null', async () => {
    const dialog = await open()
    fireEvent.change(dialog.getByRole('textbox', { name: 'Reply output budget' }), { target: { value: '-3' } })
    expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(dialog.getByRole('alert')).toHaveTextContent('positive whole number')
    fireEvent.click(dialog.getByRole('button', { name: 'Reset compatibility' }))
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    expect(JSON.parse(editor.value)).not.toHaveProperty('env.CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS')
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith('compat-provider', expect.objectContaining({ requestCompatibility: null })))
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.update).mock.lastCall![1]).not.toHaveProperty('settingsChanges')
  })
  it('raw JSON updates and removes the same provider configuration', async () => {
    const dialog = await open()
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' })
    const parsed = JSON.parse((editor as HTMLTextAreaElement).value)
    parsed.requestCompatibility = { maxOutputTokens: 42000, reasoning: 'unsupported' }
    fireEvent.change(editor, { target: { value: JSON.stringify(parsed) } })
    expect(dialog.getByRole('textbox', { name: 'Reply output budget' })).toHaveValue('42000')
    const next = JSON.parse((editor as HTMLTextAreaElement).value)
    delete next.requestCompatibility
    fireEvent.change(editor, { target: { value: JSON.stringify(next) } })
    expect(dialog.getByRole('textbox', { name: 'Reply output budget' })).toHaveValue('')
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith('compat-provider', expect.objectContaining({ requestCompatibility: null, baseUrl: provider.baseUrl })))
  })
  it('shows Responses capabilities without Chat-only token parameter controls', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{ ...provider, apiFormat: 'openai_responses' }], activeId: null })
    const dialog = await open()
    fireEvent.click(dialog.getByRole('button', { name: 'Advanced compatibility' }))
    expect(dialog.queryByRole('combobox', { name: 'Output token field' })).not.toBeInTheDocument()
    expect(dialog.getByRole('combobox', { name: 'Reasoning parameters' })).toBeInTheDocument()
  })
  it('shows the reply output budget for Anthropic providers and saves it budget-only', async () => {
    // The fixture carries OpenAI-compat knobs (sampling, futureOption) that do
    // not apply to a native Anthropic endpoint. For Anthropic the editor keeps
    // the budget visible and editable, hides the advanced controls, and strips
    // any stale compat options on save so they cannot leak into the provider.
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{ ...provider, apiFormat: 'anthropic' }], activeId: null })
    const dialog = await open()
    const budget = dialog.getByRole('textbox', { name: 'Reply output budget' })
    expect(budget).toHaveValue('64000')
    expect(dialog.queryByRole('button', { name: 'Advanced compatibility' })).not.toBeInTheDocument()
    fireEvent.change(budget, { target: { value: '4096' } })
    const editor = dialog.getByRole('textbox', { name: 'Settings JSON' }) as HTMLTextAreaElement
    expect(JSON.parse(editor.value)).toMatchObject({ env: { CUSTOM_ENV: 'keep', CLAUDE_CODE_PROVIDER_MAX_OUTPUT_TOKENS: '4096' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(providersApi.update).toHaveBeenCalledWith('compat-provider', expect.objectContaining({
      apiFormat: 'anthropic',
      // Exact object match: sampling/futureOption must be gone, not just omitted from the assertion.
      requestCompatibility: { maxOutputTokens: 4096 },
    })))
    expect(providersApi.updateSettings).not.toHaveBeenCalled()
    expect(vi.mocked(providersApi.update).mock.lastCall![1]).not.toHaveProperty('settingsChanges')
  })
})

/**
 * OpenCode Go is the first provider whose wire format depends on the model rather
 * than the record, so what the user has to do — and what they must not have to do
 * — is part of the contract, not just cosmetics.
 */
describe('OpenCode Go provider', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('puts key and model selection before optional settings and reveals compact option help on focus', async () => {
    const open = vi.spyOn(getDesktopHost().shell, 'open').mockResolvedValue()
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'OpenCode Go' }))
    const key = dialog.getByLabelText(/API Key/, { selector: 'input' })
    const fetch = dialog.getByRole('button', { name: /Fetch models/ })
    const main = dialog.getByLabelText(/Main Model/, { selector: 'input' })
    const beta = dialog.getByRole('checkbox', { name: 'Disable experimental beta headers' })
    const budget = dialog.getByRole('textbox', { name: 'Reply output budget' })
    // Previously several full-width compatibility cards preceded credentials.
    for (const [first, second] of [[key, fetch], [main, beta], [main, budget]]) {
      expect(first!.compareDocumentPosition(second!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    expect(fetch).toBeDisabled()
    fireEvent.change(key, { target: { value: 'fake-opencode-key' } })
    expect(fetch).toBeEnabled()
    fireEvent.click(dialog.getByRole('button', { name: /Get API Key/ }))
    // Product policy: the key link is clean — no referral / campaign / affiliate
    // parameters. The old assertion required `?ref=3RK0WVVCGD` (a rebate code).
    expect(open).toHaveBeenCalledWith('https://opencode.ai/go')
    expect(open.mock.calls.every((call) => !/[?&](utm_|ref|aff)/i.test(String(call[0])))).toBe(true)
    expect(screen.queryByText(/CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1/)).not.toBeInTheDocument()
    fireEvent.focus(dialog.getByRole('button', { name: 'Disable experimental beta headers' }))
    expect(await screen.findByRole('tooltip')).toHaveTextContent('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1')
    fireEvent.click(beta)
    expect(beta).toBeChecked()
    expect(dialog.getByRole('checkbox', { name: 'Enable Tool Search' })).toBeDisabled()
  })

  it('is added with an API key alone, because the preset carries everything else', async () => {
    const create = vi.spyOn(providersApi, 'create').mockImplementation(async (input) => ({
      provider: { ...input, id: 'saved-opencode-go', apiFormat: input.apiFormat ?? 'anthropic' },
    }))
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'OpenCode Go' }))

    expect(dialog.getByDisplayValue('https://opencode.ai/zen/go/v1')).toBeInTheDocument()
    expect(dialog.getAllByDisplayValue('glm-5.3')).toHaveLength(3)
    expect(dialog.getByDisplayValue('glm-5.3-flash')).toBeInTheDocument()

    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-opencode-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      presetId: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiFormat: 'openai_chat',
      authStrategy: 'api_key',
      apiKey: 'fake-opencode-key',
      models: { main: 'glm-5.3', haiku: 'glm-5.3-flash', sonnet: 'glm-5.3', opus: 'glm-5.3' },
    })))
  })

  it('groups the fetched catalogue by the endpoint each model is served on', async () => {
    vi.spyOn(providersApi, 'fetchModels').mockResolvedValue({
      ok: true,
      endpoint: 'https://opencode.ai/zen/go/v1/models',
      // Every model reports the same owner, so grouping by it would be useless.
      models: [
        { id: 'glm-5.3', ownedBy: 'opencode' },
        { id: 'minimax-m3', ownedBy: 'opencode' },
        { id: 'grok-4.6', ownedBy: 'opencode' },
        { id: 'gemini-4-argon-contributor', ownedBy: 'opencode' },
      ],
    })
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'OpenCode Go' }))
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-opencode-key' } })
    fireEvent.click(dialog.getByRole('button', { name: /Fetch models/ }))

    const combobox = await dialog.findByRole('combobox', { name: /Main Model/ })
    fireEvent.focus(combobox)

    // The endpoint is the only thing that distinguishes these models, so it is what
    // the picker groups by — this is how the routing stays visible while choosing.
    for (const endpoint of ['/chat/completions', '/messages', '/responses', ':generateContent']) {
      expect(await screen.findByText(endpoint)).toBeInTheDocument()
    }
  })

  it('badges the provider as multi-protocol instead of naming one format', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [{
      id: 'saved-opencode-go',
      presetId: 'opencode-go',
      name: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      apiKey: 'fake-opencode-key',
      apiFormat: 'openai_chat',
      models: { main: 'glm-5.3', haiku: 'glm-5.3-flash', sonnet: 'glm-5.3', opus: 'glm-5.3' },
    }], activeId: null })
    render(<ProviderSettings />)
    const card = await screen.findByTestId('provider-saved-opencode-go')
    expect(within(card).getByText('Multi-protocol')).toBeInTheDocument()
    expect(within(card).queryByText('OpenAI Chat')).not.toBeInTheDocument()
  })

  it('shows the preset-owned format as fixed instead of offering a choice that is ignored', async () => {
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'OpenCode Go' }))

    expect(dialog.getByText('OpenAI Chat Completions (proxy)')).toBeInTheDocument()
    expect(dialog.getByText(/picks the protocol per model/)).toBeInTheDocument()
    // A record-level format cannot express the per-model split, so the server
    // ignores it; leaving a dropdown here would offer a switch that does nothing.
    expect(dialog.queryByRole('button', { name: /OpenAI Chat Completions \(proxy\)|Anthropic Messages/ })).toBeNull()
  })

  it('sends the preset id with a connectivity test so the server resolves the same protocol', async () => {
    const testConfig = vi.spyOn(useProviderStore.getState(), 'testConfig').mockResolvedValue({
      connectivity: { success: true, latencyMs: 1 },
    })
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'OpenCode Go' }))
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-opencode-key' } })
    fireEvent.click(dialog.getByRole('button', { name: /Test Connection/ }))

    await waitFor(() => expect(testConfig).toHaveBeenCalledWith(expect.objectContaining({
      // Without this the probe would try every model on the record's single format
      // and report a false failure for anything that routes elsewhere.
      presetId: 'opencode-go',
      modelId: 'glm-5.3',
    })))
  })

})

describe('non-sponsored gateway selection', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'updateSettings').mockResolvedValue({ ok: true })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('keeps DeepSeek independent of other available providers', async () => {
    const open = vi.spyOn(getDesktopHost().shell, 'open').mockResolvedValue()
    const create = vi.spyOn(providersApi, 'create').mockImplementation(async (input) => ({
      provider: { ...input, id: 'saved-deepseek', apiFormat: input.apiFormat ?? 'anthropic' },
    }))
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))

    expect(dialog.getByRole('button', { name: 'OpenRouter' })).toBeEnabled()
    expect(dialog.queryByDisplayValue('https://openrouter.ai/api')).not.toBeInTheDocument()
    fireEvent.click(dialog.getByRole('button', { name: 'DeepSeek' }))
    fireEvent.click(dialog.getByRole('button', { name: /Get API Key/ }))
    expect(open.mock.calls).toEqual([['https://platform.deepseek.com/api_keys']])
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'sk-or-v1-fake' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: 'sk-or-v1-fake',
    })))
  })

  it('only uses the official OpenRouter endpoint and key page after explicit selection', async () => {
    const open = vi.spyOn(getDesktopHost().shell, 'open').mockResolvedValue()
    const create = vi.spyOn(providersApi, 'create').mockImplementation(async input => ({
      provider: { ...input, id: 'saved-router', apiFormat: input.apiFormat ?? 'anthropic' },
    }))
    render(<ProviderSettings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'OpenRouter' }))
    expect(open).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    fireEvent.click(dialog.getByRole('button', { name: /Get API Key/ }))
    expect(open).toHaveBeenCalledWith('https://openrouter.ai/settings/keys')
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fake-router-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      presetId: 'openrouter', baseUrl: 'https://openrouter.ai/api', apiFormat: 'anthropic',
      authStrategy: 'auth_token_empty_api_key', apiKey: 'fake-router-key',
      models: expect.objectContaining({ main: 'anthropic/claude-sonnet-5.5' }),
    })))
  })
})

describe('provider list tabs and search', () => {
  let originalPresets = useProviderStore.getState().presets

  beforeEach(() => {
    mockActiveModels()
    originalPresets = useProviderStore.getState().presets
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(useSettingsStore.getState(), 'setModel').mockResolvedValue()
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    vi.spyOn(providersApi, 'getOfficialModels').mockResolvedValue({
      models: { main: 'claude-fixture', haiku: 'claude-fixture', sonnet: 'claude-fixture', opus: 'claude-fixture' },
    })
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: savedProviders, activeId: null })
    // A previous test's list must not decide which tab this one opens on.
    useProviderStore.setState({
      providers: [], activeId: null, hasLoadedProviders: false, isLoading: false, providerOrder: [],
      presets: BUNDLED_PROVIDER_PRESETS,
    })
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useProviderStore.setState({ presets: originalPresets })
  })

  it('opens a fresh install on API Key with presets to start from', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [], activeId: null })
    render(<ProviderSettings />)

    expect(await screen.findByRole('heading', { name: 'No API key providers yet' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /API Key/ })).toHaveAttribute('aria-selected', 'true')
    // Claude Official is still the fallback default, so its tab carries the marker.
    expect(screen.getByRole('tab', { name: /Official sign-in/ })).toHaveTextContent('(contains the default)')
    expect(screen.getByRole('tab', { name: /API Key/ })).not.toHaveTextContent('(contains the default)')
    // Four built-in cards are not worth searching.
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Kimi' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByRole('button', { name: 'Kimi' })).toHaveAttribute('aria-pressed', 'true')
    expect(dialog.getByDisplayValue('Kimi')).toBeInTheDocument()
  })

  it('opens on Official sign-in when one was made the default, and stays there when the default changes', async () => {
    let activeId: string | null = 'openai-official'
    vi.mocked(providersApi.list).mockImplementation(async () => ({ providers: savedProviders, activeId }))
    const activate = vi.spyOn(providersApi, 'activateOfficial').mockImplementation(async () => {
      activeId = null
      return { ok: true }
    })
    render(<ProviderSettings />)

    const officialTab = await screen.findByRole('tab', { name: /Official sign-in/ })
    await waitFor(() => expect(officialTab).toHaveAttribute('aria-selected', 'true'))
    expect(officialTab).toHaveTextContent('(contains the default)')
    expect(screen.queryByTestId('provider-saved-fennoai')).not.toBeInTheDocument()

    fireEvent.click(within(screen.getByTestId('claude-official-provider')).getByRole('button', { name: /Claude Official/ }))
    await waitFor(() => expect(activate).toHaveBeenCalled())
    await waitFor(() => expect(within(screen.getByTestId('claude-official-provider')).getByText('Default')).toBeInTheDocument())
    expect(screen.getByRole('tab', { name: /Official sign-in/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('shows a desktop refresh failure with the acknowledged provider still selected', async () => {
    vi.mocked(providersApi.list).mockResolvedValueOnce({ providers: savedProviders, activeId: 'openai-official' })
      .mockRejectedValueOnce(new Error('offline'))
    vi.spyOn(providersApi, 'activateOfficial').mockResolvedValue({ ok: true })
    render(<ProviderSettings />)
    const card = within(await screen.findByTestId('claude-official-provider'))
    fireEvent.click(card.getByRole('button', { name: /Claude Official/ }))
    expect(await card.findByText('Default')).toBeVisible()
    expect(await screen.findByRole('alert')).toHaveTextContent('The action failed')
    expect(providersApi.activateOfficial).toHaveBeenCalledOnce()
  })

  it('does not show a late model read error over the next successful activation', async () => {
    let activeId: string | null = 'openai-official'
    vi.mocked(providersApi.list).mockImplementation(async () => ({ providers: [], activeId }))
    vi.spyOn(providersApi, 'activateOfficial').mockImplementation(async () => {
      activeId = null
      return { ok: true }
    })
    vi.spyOn(providersApi, 'activate').mockImplementation(async id => {
      activeId = id
      return { ok: true }
    })
    let fail!: () => void
    vi.mocked(modelsApi.list).mockReturnValueOnce(new Promise((_, reject) => {
      fail = () => reject(new Error('offline'))
    }))
    render(<ProviderSettings />)
    const first = within(await screen.findByTestId('claude-official-provider'))
    fireEvent.click(first.getByRole('button', { name: /Claude Official/ }))
    await waitFor(() => expect(modelsApi.list).toHaveBeenCalledOnce())
    const next = within(screen.getByTestId('deepseek-account-provider'))
    fireEvent.click(next.getByRole('button', { name: /DeepSeek Account/ }))
    expect(await next.findByText('Default')).toBeVisible()
    await act(async () => fail())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('checks a paired official source before switching and accepts only one click while pending', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    let activeId = 'openai-official'
    vi.mocked(providersApi.list).mockImplementation(async () => ({ providers: [], activeId }))
    const activate = vi.spyOn(providersApi, 'activate').mockImplementation(async id => {
      activeId = id
      return { ok: true }
    })
    let allow!: (value: Awaited<ReturnType<typeof providersApi.authStatus>>) => void
    const check = vi.spyOn(providersApi, 'authStatus')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ hasAuth: false, source: 'none' })
      .mockReturnValueOnce(new Promise(resolve => { allow = resolve }))
    render(<ProviderSettings />)
    const card = within(await screen.findByTestId('deepseek-account-provider'))
    expect(screen.queryByTestId('echoflow-api-official-provider')).not.toBeInTheDocument()
    const button = card.getByRole('button', { name: /DeepSeek Account/ })
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('The action failed')
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('Credentials missing')
    expect(activate).not.toHaveBeenCalled()
    expect(activeId).toBe('openai-official')

    fireEvent.click(button)
    fireEvent.click(button)
    expect(check).toHaveBeenCalledTimes(3)
    expect(check).toHaveBeenLastCalledWith('deepseek-account')
    await act(async () => allow({ hasAuth: true, source: 'deepseek-oauth' }))
    expect(activate).toHaveBeenCalledExactlyOnceWith('deepseek-account')
    expect(card.getByText('Default')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(providersApi.getOfficialModels).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().fetchAll).toHaveBeenCalledOnce()
  })

  it('keeps a paired official source selected when the list refresh fails after activation', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    vi.mocked(providersApi.list).mockResolvedValueOnce({ providers: savedProviders, activeId: 'openai-official' })
      .mockRejectedValueOnce(new Error('offline'))
    const check = vi.spyOn(providersApi, 'authStatus').mockResolvedValue({ hasAuth: true, source: 'claude-oauth' })
    const activate = vi.spyOn(providersApi, 'activateOfficial').mockResolvedValue({ ok: true })
    render(<ProviderSettings />)
    const card = within(await screen.findByTestId('claude-official-provider'))
    const button = card.getByRole('button', { name: /Claude Official/ })
    fireEvent.click(button)
    expect(await screen.findByRole('alert')).toHaveTextContent('The action failed')
    expect(card.getByText('Default')).toBeVisible()
    fireEvent.click(button)
    expect(check).toHaveBeenCalledExactlyOnceWith('claude-official')
    expect(activate).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState().fetchAll).toHaveBeenCalledOnce()
  })

  it('keeps projected accounts on their own tabs and hides unsupported account and gateway editors', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.remote = true
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    const account = { ...savedProviders[0]!, id: 'sihub', presetId: 'echoflowsihub', hasModelCatalog: true, hasApiKey: false, apiKey: '' }
    const free = { ...account, id: 'free', presetId: 'echoflowai' }
    const gateway = { ...account, id: 'gateway', presetId: 'magpie', hasModelCatalog: false }
    const token = { ...account, id: 'token', presetId: 'echoflowai', hasModelCatalog: false, hasApiKey: true }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [free, gateway, account, token], activeId: account.id })
    render(<ProviderSettings />)
    expect(await screen.findByTestId('provider-sihub')).toHaveTextContent('Default')
    expect(screen.getByRole('tab', { name: /Official/ })).toHaveAttribute('aria-selected', 'true')
    expect(within(screen.getByTestId('provider-sihub')).queryByRole('button', { name: 'Edit' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /API Key/ }))
    for (const id of ['free', 'gateway']) {
      const card = within(screen.getByTestId('provider-' + id))
      expect(card.queryByRole('button', { name: 'Edit' })).toBeNull()
      expect(card.getByRole('button', { name: 'Delete' })).toBeVisible()
    }
    expect(within(screen.getByTestId('provider-token')).getByRole('button', { name: 'Edit' })).toBeVisible()
  })

  it('does not require a local desktop login to activate an older LAN account', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const account = {
      ...savedProviders[0]!, id: 'older', presetId: 'echoflowsihub', apiKey: '',
      credentialSource: {
        kind: 'echoflowsihub-app-oauth' as const, subject: 'private-user', bindingId: 'private-id',
        models: [{ id: savedProviders[0]!.models.main, protocol: 'anthropic_messages' as const }],
      },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [account], activeId: 'openai-official' })
    const check = vi.spyOn(providersApi, 'authStatus').mockResolvedValue({ hasAuth: false, source: 'none' })
    const activate = vi.spyOn(providersApi, 'activate').mockResolvedValue({ ok: true })
    render(<ProviderSettings />)
    const card = within(await screen.findByTestId('provider-older'))
    fireEvent.click(card.getByRole('button', { name: 'Set default' }))
    expect(check).toHaveBeenCalledExactlyOnceWith(account.id)
    expect(await screen.findByRole('alert')).toHaveTextContent('Credentials missing')
    expect(activate).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('private-')
  })

  it('leaves legacy LAN credentials out of all input values and unchanged edit payloads', async () => {
    const row = {
      ...savedProviders[0]!, presetId: 'custom', apiKey: 'private-key',
      imageGeneration: { model: 'image', apiKey: 'private-image' },
      proxy: { mode: 'manual' as const, url: 'http://user:private-password@proxy.invalid' },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [row], activeId: null })
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: row })
    render(<ProviderSettings browserMode />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const dialog = screen.getByRole('dialog')
    expect([...dialog.querySelectorAll('input')].some(input => input.value.includes('private-'))).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledOnce())
    expect(update.mock.calls[0]![1]).not.toHaveProperty('apiKey')
    expect(update.mock.calls[0]![1]).not.toHaveProperty('proxy')
    expect(update.mock.calls[0]![1].imageGeneration).not.toHaveProperty('apiKey')
  })

  it('keeps a keyless local provider editable and enables both activation controls after a key is saved', async () => {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = '/phone/project'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    let provider = { ...savedProviders[0]!, presetId: 'custom', apiKey: '', hasApiKey: false }
    vi.mocked(providersApi.list).mockImplementation(async () => ({ providers: [provider], activeId: null }))
    const activate = vi.spyOn(providersApi, 'activate').mockResolvedValue({ ok: true })
    const update = vi.spyOn(providersApi, 'update').mockImplementation(async (_id, input) => {
      provider = { ...provider, hasApiKey: !!input.apiKey }
      return { provider }
    })
    render(<ProviderSettings />)
    const card = within(await screen.findByTestId('provider-' + provider.id))
    expect(screen.queryByTestId('echoflow-api-official-provider')).not.toBeInTheDocument()
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument()
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument()
    const title = card.getByRole('button', { name: /玄枢API/ })
    const setDefault = card.getByRole('button', { name: 'Set default' })
    expect(title).toHaveAttribute('aria-disabled', 'true')
    expect(setDefault).toBeDisabled()
    expect(card.getByText('Credentials missing')).toBeVisible()
    fireEvent.click(title)
    fireEvent.click(setDefault)
    expect(activate).not.toHaveBeenCalled()

    fireEvent.click(card.getByRole('button', { name: 'Edit' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.queryByRole('textbox', { name: 'Settings JSON' })).toBeNull()
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fixture-key' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(update).toHaveBeenCalledWith(provider.id, expect.objectContaining({ apiKey: 'fixture-key' }))
    expect(title).toHaveAttribute('aria-disabled', 'false')
    expect(setDefault).toBeEnabled()
    expect(activate).not.toHaveBeenCalled()
  })

  describe('touch provider controls', () => {
    beforeEach(() => {
      document.documentElement.setAttribute('data-touch-h5', 'true')
    })

    afterEach(() => {
      document.documentElement.removeAttribute('data-touch-h5')
      vi.unstubAllGlobals()
    })

    it('keeps card actions, presets and form controls reachable on the local phone', async () => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.projectRoot = '/phone/projects'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      const row = { ...savedProviders[0]!, hasApiKey: true, apiKey: '' }
      vi.mocked(providersApi.list).mockResolvedValue({ providers: [row], activeId: null })
      render(<ProviderSettings />)
      const card = within(await screen.findByTestId('provider-' + row.id))
      expect(card.getByRole('button', { name: 'Drag to reorder' })).toHaveClass('size-11')
      for (const name of ['Set default', 'Delete', 'Edit']) {
        expect(card.getByRole('button', { name })).toHaveClass('min-h-11', 'min-w-11')
      }
      fireEvent.click(card.getByRole('button', { name: 'Edit' }))
      const edit = within(screen.getByRole('dialog'))
      expect(edit.getByRole('button', { name: 'Save' })).toHaveClass('min-h-11')
      fireEvent.click(edit.getByRole('button', { name: 'Cancel' }))
      fireEvent.click(screen.getByRole('button', { name: 'Add Model' }))
      const form = within(screen.getByRole('dialog'))
      const custom = form.getByRole('button', { name: 'Custom API' })
      expect(custom).toHaveClass('min-h-11')
      fireEvent.click(custom)
      const key = form.getAllByPlaceholderText('sk-...')[0]!
      expect(key).toHaveClass('h-11')
      const reveal = form.getByRole('button', { name: 'Show API Key' })
      expect(reveal).toHaveClass('h-11', 'w-11')
      fireEvent.click(reveal)
      expect(key).toHaveAttribute('type', 'text')
      expect(form.getByRole('checkbox', { name: '1M support: main' }).closest('label')).toHaveClass('min-h-11')
      expect(form.getByRole('button', { name: 'Add' })).toHaveClass('min-h-11')
    })

    it('keeps the focused model inside the modal scroll area as the keyboard opens and pans', async () => {
      const viewport = Object.assign(new EventTarget(), { offsetTop: 0, scale: 1 })
      vi.stubGlobal('visualViewport', viewport)
      vi.mocked(providersApi.list).mockResolvedValue({ providers: [], activeId: null })
      render(<ProviderSettings browserMode />)
      const opener = await screen.findByRole('button', { name: 'Add Model' })
      opener.focus()
      fireEvent.click(opener)
      const dialog = screen.getByRole('dialog')
      const form = within(dialog)
      fireEvent.click(form.getByRole('button', { name: 'Custom API' }))
      const field = form.getByLabelText(/Main Model/, { selector: 'input' })
      const body = field.closest<HTMLElement>('.overflow-y-auto')!
      const bounds = vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(16, 60, 320, 620))
      const input = vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(new DOMRect(24, 660, 300, 44))
      act(() => { field.focus() })
      expect(body.scrollTop).toBeGreaterThanOrEqual(24)
      expect(dialog.className).toContain('var(--touch-h5-viewport-height')
      const before = body.scrollTop
      bounds.mockReturnValue(new DOMRect(16, 60, 320, 280))
      input.mockReturnValue(new DOMRect(24, 600, 300, 44))
      viewport.dispatchEvent(new Event('resize'))
      expect(body.scrollTop - before).toBeGreaterThanOrEqual(304)
      const after = body.scrollTop
      input.mockReturnValue(new DOMRect(24, 200, 300, 44))
      viewport.offsetTop = 90
      viewport.dispatchEvent(new Event('scroll'))
      expect(dialog.style.top).toBe('90px')
      expect(body.scrollTop).toBe(after)
      expect(field).toHaveFocus()
      fireEvent.keyDown(field, { key: 'Escape' })
      expect(opener).toHaveFocus()
      viewport.offsetTop = 120
      viewport.dispatchEvent(new Event('resize'))
      expect(dialog.style.top).toBe('90px')
    })
  })

  it('reveals a newly saved phone API provider from a filtered official tab only after successful creation', async () => {
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
    const providers = [...savedProviders]
    vi.mocked(providersApi.list).mockImplementation(async () => ({ providers: [...providers], activeId: 'openai-official' }))
    const activate = vi.spyOn(providersApi, 'activate').mockResolvedValue({ ok: true })
    const create = vi.spyOn(providersApi, 'create').mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async input => {
        const provider = { ...input, id: 'new-phone', apiFormat: input.apiFormat ?? 'anthropic', apiKey: '', hasApiKey: true }
        providers.push(provider)
        return { provider }
      })
    render(<ProviderSettings />)
    await screen.findByTestId('openai-official-provider')
    const search = screen.getByRole('searchbox', { name: 'Search providers' })
    expect(search).toHaveClass('h-11')
    fireEvent.change(search, { target: { value: 'ChatGPT' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add Model' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Custom API' }))
    fireEvent.change(dialog.getByPlaceholderText('https://api.example.com/anthropic'), { target: { value: 'https://fixture.invalid' } })
    fireEvent.change(dialog.getAllByPlaceholderText('sk-...')[0]!, { target: { value: 'fixture-key' } })
    fireEvent.change(dialog.getByLabelText(/Main Model/, { selector: 'input' }), { target: { value: 'new-model' } })
    const add = dialog.getByRole('button', { name: 'Add' })
    fireEvent.click(add)
    expect(await dialog.findByRole('alert')).toBeVisible()
    expect(search).toHaveValue('ChatGPT')
    fireEvent.click(add)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(create).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('tab', { name: /API Key/ })).toHaveAttribute('aria-selected', 'true')
    expect(search).toHaveValue('')
    expect(within(screen.getByTestId('provider-new-phone')).getByRole('button', { name: 'Set default' })).toBeEnabled()
    expect(activate).not.toHaveBeenCalled()
  })

  it('filters the open tab by model ID, highlights it, and points at matches in the other tab', async () => {
    render(<ProviderSettings />)
    const search = await screen.findByRole('searchbox', { name: 'Search providers' })
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Drag to reorder' })).toHaveLength(3))

    fireEvent.change(search, { target: { value: 'DeepSeek' } })

    const match = screen.getByTestId('provider-saved-qiniuai')
    expect(screen.queryByTestId('provider-saved-fennoai')).not.toBeInTheDocument()
    expect(within(match).getAllByText(/^deepseek$/i, { selector: 'mark' })).toHaveLength(2)
    expect(screen.getByRole('tab', { name: /API Key/ })).toHaveTextContent(/API Key\s*1/)
    // A filtered list is not an order to drag within.
    expect(screen.queryByRole('button', { name: 'Drag to reorder' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /1 more in Official sign-in/ }))
    expect(screen.getByTestId('deepseek-account-provider')).toBeInTheDocument()
    expect(screen.queryByTestId('claude-official-provider')).not.toBeInTheDocument()

    fireEvent.keyDown(search, { key: 'Escape' })
    expect(search).toHaveValue('')
    expect(screen.getByTestId('claude-official-provider')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Drag to reorder' })).toHaveLength(4)
  })

  it('offers the other tab when the open one has no match', async () => {
    render(<ProviderSettings />)
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search providers' }), { target: { value: 'grok' } })

    expect(screen.getByRole('heading', { name: 'Nothing in API Key matches "grok"' })).toBeInTheDocument()
    const apiTab = screen.getByRole('tab', { name: /API Key/ })
    const empty = screen.getByRole('tabpanel', { name: /API Key/ })
    expect(empty).toContainElement(screen.getByRole('heading', { name: /Nothing in API Key/ }))
    expect(empty).toHaveAttribute('aria-labelledby', apiTab.id)
    expect(apiTab).toHaveAttribute('aria-controls', empty.id)
    fireEvent.click(screen.getByRole('button', { name: 'View 1 in Official sign-in' }))
    expect(screen.getByTestId('grok-official-provider')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Official sign-in/ })).toHaveAttribute('aria-selected', 'true')
    const officialTab = screen.getByRole('tab', { name: /Official sign-in/ })
    const results = screen.getByRole('tabpanel', { name: /Official sign-in/ })
    expect(results).toContainElement(screen.getByTestId('grok-official-provider'))
    expect(results).toHaveAttribute('aria-labelledby', officialTab.id)
    expect(officialTab).toHaveAttribute('aria-controls', results.id)
    expect(apiTab).not.toHaveAttribute('aria-controls')
  })

  it('says which hidden field matched, matches every word, and never searches the API key', async () => {
    const hidden: SavedProvider = {
      ...savedProviders[1]!,
      id: 'saved-hidden',
      name: 'Fixture Gateway',
      notes: 'team billing account',
      models: { main: 'main-fixture', haiku: 'haiku-only-fixture', sonnet: 'main-fixture', opus: 'main-fixture' },
    }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [...savedProviders, hidden], activeId: null })
    render(<ProviderSettings />)
    const search = await screen.findByRole('searchbox', { name: 'Search providers' })

    fireEvent.change(search, { target: { value: 'haiku-only' } })
    expect(screen.getByTestId('provider-saved-hidden')).toHaveTextContent('Matched Haiku Model · haiku-only-fixture')

    fireEvent.change(search, { target: { value: 'gateway billing' } })
    expect(screen.getByTestId('provider-saved-hidden')).toHaveTextContent('Matched Notes · team billing account')
    expect(screen.queryByTestId('provider-saved-fennoai')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'gateway kimi' } })
    expect(screen.queryByTestId('provider-saved-hidden')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'fake-saved-api-key' } })
    expect(screen.getByRole('heading', { name: 'Nothing in API Key matches "fake-saved-api-key"' })).toBeInTheDocument()
    expect(screen.getByText('Search by name, provider, endpoint or model ID')).toBeInTheDocument()
  })
})

describe('Magpie on the provider list', () => {
  const running = {
    status: { installed: true, running: true, baseUrl: 'http://127.0.0.1:3425' },
    models: [
      { id: 'kimi/kimi-k3', runtimeId: 'kimi/kimi-k3', displayName: 'Kimi K3', provider: 'kimi', isGroup: false, contextWindow: 262_144, reasoningEfforts: [] },
      { id: 'ollama/qwen3.6:27b', runtimeId: 'ollama/qwen3.6:27b', displayName: 'Qwen3.6 27B', provider: 'ollama', isGroup: false, reasoningEfforts: [] },
    ],
  }
  const magpieProvider: SavedProvider = {
    id: 'magpie-1', presetId: 'magpie', name: 'Magpie', apiKey: '', baseUrl: 'http://127.0.0.1:3425', apiFormat: 'anthropic',
    models: { main: 'kimi/kimi-k3', haiku: 'ollama/qwen3.6:27b', sonnet: 'kimi/kimi-k3', opus: 'kimi/kimi-k3' },
  }
  let originalPresets = useProviderStore.getState().presets

  beforeEach(() => {
    originalPresets = useProviderStore.getState().presets
    useSettingsStore.setState({ locale: 'en' })
    vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
    vi.spyOn(providersApi, 'getSettings').mockResolvedValue({})
    useProviderStore.setState({
      providers: [], activeId: null, hasLoadedProviders: false, isLoading: false, providerOrder: [],
      presets: BUNDLED_PROVIDER_PRESETS,
    })
    useMagpieStore.setState({ state: null, loading: false, bannerDismissed: false })
    localStorage.removeItem(MAGPIE_BANNER_DISMISSED_KEY)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    useProviderStore.setState({ presets: originalPresets })
    localStorage.removeItem(MAGPIE_BANNER_DISMISSED_KEY)
  })

  it('offers Magpie at the top of API Key while it runs unconnected, and × hides it for good', async () => {
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: savedProviders, activeId: null })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(running)
    render(<ProviderSettings />)

    const banner = await screen.findByTestId('magpie-connect-banner')
    expect(banner).toHaveTextContent('Magpie is running on this computer')
    expect(banner).toHaveTextContent('2 models, no key needed')
    fireEvent.click(within(banner).getByRole('button', { name: 'Connect' }))
    expect(await screen.findByRole('dialog', { name: 'Connect Magpie' })).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))

    fireEvent.click(within(screen.getByTestId('magpie-connect-banner')).getByRole('button', { name: "Don't show again" }))
    expect(screen.queryByTestId('magpie-connect-banner')).not.toBeInTheDocument()
    expect(localStorage.getItem(MAGPIE_BANNER_DISMISSED_KEY)).toBe('1')
  })

  it('stays quiet while Magpie is not running', async () => {
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: savedProviders, activeId: null })
    const check = vi.spyOn(providersApi, 'magpie').mockResolvedValue({ ...running, status: { ...running.status, running: false }, models: null })
    render(<ProviderSettings />)

    await waitFor(() => expect(check).toHaveBeenCalled())
    await screen.findByTestId('provider-saved-fennoai')
    expect(screen.queryByTestId('magpie-connect-banner')).not.toBeInTheDocument()
  })

  it('offers a local Magpie connect action in the empty API Key list even after the banner is dismissed', async () => {
    useMagpieStore.setState({ bannerDismissed: true })
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(running)
    render(<ProviderSettings />)

    await waitFor(() => expect(useMagpieStore.getState().state?.status.running).toBe(true))
    expect(screen.queryByTestId('magpie-connect-banner')).not.toBeInTheDocument()

    const connect = await screen.findByRole('button', { name: 'Connect local magpie gateway' })
    expect(connect.querySelector('img[src*="magpie-logo"]')).not.toBeNull()
    fireEvent.click(connect)
    expect(await screen.findByRole('dialog', { name: 'Connect Magpie' })).toBeInTheDocument()
  })

  it('normalizes default-cased Magpie titles to the canonical name and keeps custom names', async () => {
    const lowerCased = { ...magpieProvider, id: 'magpie-lower', name: 'magpie' }
    const renamed = { ...magpieProvider, id: 'magpie-home', name: 'Magpie home' }
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [lowerCased, renamed], activeId: 'magpie-lower' })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(running)
    render(<ProviderSettings />)

    expect(await screen.findByTestId('provider-magpie-lower')).toHaveTextContent('Magpie')
    expect(within(screen.getByTestId('provider-magpie-lower')).getByText('Magpie')).toBeInTheDocument()
    expect(within(screen.getByTestId('provider-magpie-home')).getByText('Magpie home')).toBeInTheDocument()
  })

  it('shows a connected Magpie as a local gateway with its state, and edits it in its own dialog', async () => {
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [magpieProvider], activeId: 'magpie-1' })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(running)
    render(<ProviderSettings />)

    const card = await screen.findByTestId('provider-magpie-1')
    await waitFor(() => expect(card).toHaveTextContent('Running, 2 models available'))
    expect(card).toHaveTextContent('Local gateway')
    // The connect bar is for an unconnected Magpie only.
    expect(screen.queryByTestId('magpie-connect-banner')).not.toBeInTheDocument()
    expect(within(card).getByText('Background tasks').parentElement).toHaveTextContent('ollama/qwen3.6:27b')

    fireEvent.click(within(card).getByRole('button', { name: 'Edit' }))
    expect(await screen.findByRole('dialog', { name: 'Edit Magpie' })).toBeInTheDocument()
  })

  it('tells a stopped Magpie apart and offers to open it', async () => {
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [magpieProvider], activeId: 'magpie-1' })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue({ ...running, status: { ...running.status, running: false }, models: null })
    const open = vi.spyOn(providersApi, 'openMagpie').mockResolvedValue({ ok: true })
    render(<ProviderSettings />)

    const card = await screen.findByTestId('provider-magpie-1')
    await waitFor(() => expect(card).toHaveTextContent('Not running'))
    fireEvent.click(within(card).getByRole('button', { name: 'Open Magpie' }))
    await waitFor(() => expect(open).toHaveBeenCalled())
  })

  it('routes Magpie through the banner connect dialog, never an API-key preset', async () => {
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: savedProviders, activeId: null })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(running)
    render(<ProviderSettings />)

    // Magpie is a local gateway (magpieStore / MagpieProviderDialog /
    // MagpieConnectBanner), not a third-party API-key preset chip.
    expect(useProviderStore.getState().presets.some((p) => p.id === 'magpie')).toBe(false)
    fireEvent.click(await screen.findByRole('button', { name: /Add Model/ }))
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Magpie' })).not.toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }))

    const banner = await screen.findByTestId('magpie-connect-banner')
    fireEvent.click(within(banner).getByRole('button', { name: 'Connect' }))
    expect(await screen.findByRole('dialog', { name: 'Connect Magpie' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Add Model' })).not.toBeInTheDocument()
  })
})

describe('active provider default model', () => {
  const main = { id: 'main', name: 'Main', context: '', description: '' }
  const alternate = { ...main, id: 'vendor:small[1m]', name: 'Small' }
  const provider: SavedProvider = {
    ...savedProviders[0]!, id: 'active', name: 'Relay', presetId: 'custom',
    models: { main: main.id, sonnet: alternate.id, haiku: main.id, opus: main.id },
  }
  const catalog = { provider: { id: provider.id, name: provider.name }, models: [main, alternate] }

  beforeEach(() => {
    useProviderStore.setState(useProviderStore.getInitialState(), true)
    useSettingsStore.setState({
      locale: 'en', currentModel: main, availableModels: catalog.models,
      activeProviderName: provider.name, modelCatalogProviderId: provider.id,
    })
    vi.spyOn(useMagpieStore.getState(), 'refresh').mockResolvedValue(null)
    vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [provider], activeId: provider.id })
    vi.spyOn(providersApi, 'authStatus').mockResolvedValue({ hasAuth: true, source: 'agentmates-provider' })
    vi.spyOn(modelsApi, 'list').mockResolvedValue(catalog)
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model: alternate, providerId: provider.id })
    vi.spyOn(api, 'put').mockResolvedValue({ ok: true, model: alternate.id })
    vi.spyOn(api, 'post').mockRejectedValue(new Error('Unexpected activation'))
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    document.documentElement.removeAttribute('data-touch-h5')
    useProviderStore.setState(useProviderStore.getInitialState(), true)
    useSessionRuntimeStore.setState(useSessionRuntimeStore.getInitialState(), true)
  })

  function onPhone(target: 'local' | 'lan' | 'remote') {
    const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
    workspace.projectRoot = target === 'local' ? '/phone/projects' : undefined
    workspace.remote = target === 'remote'
    vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    document.documentElement.setAttribute('data-touch-h5', 'true')
  }

  async function choose() {
    const trigger = await screen.findByRole('button', { name: 'Default model' })
    expect(trigger).toHaveTextContent('Main')
    fireEvent.click(trigger)
    const option = await screen.findByRole('option', { name: /Small/ })
    await act(async () => { fireEvent.click(option) })
    return trigger
  }

  it.each(['desktop', 'local', 'lan', 'remote'] as const)('changes the next chat default on %s without switching providers or rewriting drafts', async target => {
    if (target !== 'desktop') {
      onPhone(target)
      const saved = { ...provider, apiKey: '', hasApiKey: true, hasModelCatalog: false }
      vi.mocked(providersApi.list).mockResolvedValue({ providers: [saved], activeId: saved.id })
    }
    const draft = draftRuntimeKey(target === 'desktop' ? undefined : '/phone/projects/first')
    const selections = { [draft]: { providerId: provider.id, modelId: main.id } }
    useSessionRuntimeStore.setState({ selections })
    const setModel = vi.spyOn(useSettingsStore.getState(), 'setModel')
    render(<ProviderSettings />)
    const trigger = await choose()
    await waitFor(() => expect(trigger).toHaveTextContent('Small'))
    expect(trigger.closest('[data-setting-title]')).toHaveAttribute('data-setting-title', 'Default model')
    if (target !== 'desktop') expect(trigger.parentElement).toHaveClass('min-h-11')
    expect(setModel).toHaveBeenCalledExactlyOnceWith(alternate.id, provider.id)
    expect(api.put).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: alternate.id, expectedProviderId: provider.id })
    expect(api.post).not.toHaveBeenCalled()
    expect(useProviderStore.getState().providers[0]?.models.main).toBe(main.id)
    expect(useSessionRuntimeStore.getState().selections).toEqual(selections)
  })

  it('never offers the fallback SDK model for a keyless local phone', async () => {
    onPhone('local')
    const keyless = { ...provider, apiKey: '', hasApiKey: false }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [keyless], activeId: keyless.id })
    render(<ProviderSettings />)
    expect(await screen.findByText('Credentials missing')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Default model' })).toBeNull()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('locates Add Model and exposes the default model only for the selected catalog', async () => {
    const visibility = vi.fn()
    const view = render(<ProviderSettings onDefaultModelVisibilityChange={visibility} />)
    expect(screen.getByRole('button', { name: 'Add Model' })).toHaveAttribute('data-setting-title', 'Add Model')
    expect(await screen.findByRole('button', { name: 'Default model' })).toBeVisible()
    expect(visibility).toHaveBeenLastCalledWith(true)
    act(() => useSettingsStore.setState({ modelCatalogProviderId: 'same-name-other-provider' }))
    expect(screen.queryByRole('button', { name: 'Default model' })).toBeNull()
    expect(visibility).toHaveBeenLastCalledWith(false)
    act(() => useSettingsStore.setState({ modelCatalogProviderId: undefined }))
    expect(screen.getByRole('button', { name: 'Default model' })).toBeVisible()
    expect(visibility).toHaveBeenLastCalledWith(true)
    view.unmount()
    expect(visibility).toHaveBeenLastCalledWith(false)
    expect(api.put).not.toHaveBeenCalled()
  })

  it('retires the old selection when switching default providers on desktop', async () => {
    const other = { ...provider, id: 'other', name: 'Other' }
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [provider, other], activeId: provider.id })
    const auth = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.authStatus>>>()
    vi.mocked(providersApi.authStatus).mockReturnValueOnce(auth.promise)
    const activation = Promise.withResolvers<{ ok: true }>()
    vi.spyOn(providersApi, 'activate').mockReturnValueOnce(activation.promise)
    render(<ProviderSettings />)
    await choose()
    fireEvent.click(within(screen.getByTestId('provider-other')).getByRole('button', { name: 'Set default' }))
    await waitFor(() => expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(other.id))
    expect(screen.queryByRole('button', { name: 'Default model' })).toBeNull()
    await act(async () => auth.resolve({ hasAuth: true, source: 'agentmates-provider' }))
    await act(async () => activation.reject(new Error('activation failed')))
    expect(await screen.findByRole('alert')).toHaveTextContent('The action failed')
    expect(screen.getByRole('button', { name: 'Default model' })).toHaveTextContent('Main')
    expect(api.put).not.toHaveBeenCalled()
  })
})

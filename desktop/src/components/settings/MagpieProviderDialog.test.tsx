import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import { modelsApi, queueModelWrite } from '../../api/models'
import { providersApi } from '../../api/providers'
import { useMagpieStore } from '../../stores/magpieStore'
import { useProviderStore } from '../../stores/providerStore'
import { useSettingsStore } from '../../stores/settingsStore'
import type { MagpieState, SavedProvider } from '../../types/provider'
import { MagpieProviderDialog } from './MagpieProviderDialog'

const RUNNING: MagpieState = {
  status: { installed: true, running: true, baseUrl: 'http://127.0.0.1:4100' },
  models: [
    {
      id: 'kimi/kimi-k3', runtimeId: 'kimi/kimi-k3', displayName: 'Kimi K3', provider: 'kimi', providerName: 'Kimi Coding',
      isGroup: false, contextWindow: 262_144, maxOutputTokens: 32_768, reasoningEfforts: ['low', 'high'],
    },
    {
      id: 'claude/claude-opus-5-5', runtimeId: 'claude/claude-opus-5-5[1m]', displayName: 'Claude Opus 5.5', provider: 'claude',
      isGroup: false, contextWindow: 1_000_000, maxOutputTokens: 128_000, reasoningEfforts: [], images: true,
    },
    {
      id: 'ollama/qwen3.6:27b', runtimeId: 'ollama/qwen3.6:27b', displayName: 'Qwen3.6 27B', provider: 'ollama',
      isGroup: false, reasoningEfforts: [],
    },
  ],
}

const savedMagpie: SavedProvider = {
  id: 'magpie-1',
  presetId: 'magpie',
  name: 'Magpie',
  apiKey: '',
  baseUrl: 'http://127.0.0.1:4100',
  apiFormat: 'anthropic',
  models: { main: 'kimi/kimi-k3', haiku: 'kimi/kimi-k3', sonnet: 'kimi/kimi-k3', opus: 'kimi/kimi-k3' },
}

beforeEach(() => {
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useSettingsStore.setState({ ...useSettingsStore.getInitialState(), locale: 'en' }, true)
  vi.spyOn(useSettingsStore.getState(), 'fetchAll').mockResolvedValue()
  vi.spyOn(useSettingsStore.getState(), 'setModel').mockResolvedValue()
  vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
  useMagpieStore.setState({ state: null, editor: undefined, loading: false })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
})

describe('connecting Magpie', () => {
  it('keeps the active gateway catalog separate while a different provider is edited', async () => {
    const manual = { ...savedMagpie, id: 'manual', baseUrl: 'https://manual.invalid' }
    useMagpieStore.setState({ state: RUNNING })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue({
      status: { installed: true, running: true, baseUrl: manual.baseUrl },
      models: [RUNNING.models![0]!],
    })
    render(<MagpieProviderDialog open provider={manual} onClose={vi.fn()} />)
    expect(await screen.findByText(manual.baseUrl)).toBeVisible()
    expect(screen.queryByText('Qwen3.6 27B')).toBeNull()
    expect(useMagpieStore.getState().state).toEqual(RUNNING)
  })

  it('probes the specific saved gateway while editing its mapping', async () => {
    const magpie = vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    render(<MagpieProviderDialog open provider={savedMagpie} onClose={vi.fn()} />)
    await screen.findByRole('radiogroup', { name: 'Main Model' })
    expect(magpie).toHaveBeenCalledWith(true, savedMagpie.id)
  })

  it('creates it with the picked model, lets the catalog limits land, then makes it the default', async () => {
    const magpie = vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const create = vi.spyOn(providersApi, 'create').mockImplementation(async (input) => ({
      provider: { ...savedMagpie, ...input, id: 'magpie-new', apiFormat: 'anthropic' },
    }))
    const activate = vi.spyOn(providersApi, 'activate').mockResolvedValue({ ok: true })
    const onClose = vi.fn()

    render(<MagpieProviderDialog open onClose={onClose} />)
    const list = await screen.findByRole('radiogroup', { name: 'Main Model' })
    expect(within(list).getByText('Kimi Coding')).toBeInTheDocument()
    expect(within(list).getByRole('radio', { name: /Kimi K3/ })).toHaveTextContent('Context 256K')
    expect(screen.getByRole('button', { name: 'Connect and make default' })).toBeDisabled()

    fireEvent.click(within(list).getByRole('radio', { name: /Kimi K3/ }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Connect and make default' }))
      await vi.dynamicImportSettled()
    })

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      presetId: 'magpie',
      name: 'Magpie',
      apiKey: '',
      baseUrl: 'http://127.0.0.1:4100',
      apiFormat: 'anthropic',
      models: { main: 'kimi/kimi-k3', haiku: 'kimi/kimi-k3', sonnet: 'kimi/kimi-k3', opus: 'kimi/kimi-k3' },
    }))
    expect(activate).toHaveBeenCalledWith('magpie-new')
    // The server writes the catalog's windows onto the provider when it reads
    // the catalog; that has to happen before activation syncs its settings.
    const lastRefresh = Math.max(...magpie.mock.invocationCallOrder)
    expect(lastRefresh).toBeGreaterThan(create.mock.invocationCallOrder[0]!)
    expect(lastRefresh).toBeLessThan(activate.mock.invocationCallOrder[0]!)
  })

  it('runs a 1M Claude model as [1m] and keeps a separate background model', async () => {
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const create = vi.spyOn(providersApi, 'create').mockImplementation(async (input) => ({
      provider: { ...savedMagpie, ...input, id: 'magpie-new', apiFormat: 'anthropic' },
    }))
    vi.spyOn(providersApi, 'activate').mockResolvedValue({ ok: true })

    render(<MagpieProviderDialog open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('radio', { name: /Claude Opus 5.5/ }))
    fireEvent.change(screen.getByLabelText('Background tasks such as titles and summaries'), { target: { value: 'kimi/kimi-k3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect and make default' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(create.mock.calls[0]![0].models).toEqual({
      main: 'claude/claude-opus-5-5[1m]', haiku: 'kimi/kimi-k3', sonnet: 'claude/claude-opus-5-5[1m]', opus: 'claude/claude-opus-5-5[1m]',
    })
  })

  it('warns before a model Magpie gives no context length for', async () => {
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    render(<MagpieProviderDialog open onClose={vi.fn()} />)

    const qwen = await screen.findByRole('radio', { name: /Qwen3.6 27B/ })
    expect(qwen).toHaveTextContent('Context unknown')
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
    fireEvent.click(qwen)
    expect(screen.getByRole('note')).toHaveTextContent('EchoFlow AgentMates assumes 200K')
  })

  it('offers to open Magpie when it is not running, and says so plainly where it cannot', async () => {
    vi.spyOn(providersApi, 'magpie').mockResolvedValue({
      status: { installed: true, running: false, baseUrl: 'http://127.0.0.1:3425' },
      models: null,
    })
    const open = vi.spyOn(providersApi, 'openMagpie').mockResolvedValue({ ok: false, unsupported: true })
    render(<MagpieProviderDialog open onClose={vi.fn()} />)

    expect(await screen.findByText("Magpie isn't running")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Connect and make default' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Open Magpie' }))

    await waitFor(() => expect(open).toHaveBeenCalled())
    expect(await screen.findByText(/Open Magpie yourself/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open Magpie' })).not.toBeInTheDocument()
  })
})

describe('Magpie activation', () => {
  beforeEach(() => {
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    vi.spyOn(providersApi, 'create').mockResolvedValue({ provider: savedMagpie })
    vi.spyOn(providersApi, 'activate').mockResolvedValue({ ok: true })
  })

  async function connect() {
    const onClose = vi.fn()
    const view = (open: boolean) => <MagpieProviderDialog open={open} onClose={onClose} />
    const { rerender } = render(view(true))
    fireEvent.click(await screen.findByRole('radio', { name: /Kimi K3/ }))
    const submit = screen.getByRole('button', { name: 'Connect and make default' })
    await act(async () => {
      fireEvent.click(submit)
      // The first provider list also loads the session store on a cold start.
      await vi.dynamicImportSettled()
    })
    expect(providersApi.create).toHaveBeenCalledOnce()
    function reopen() {
      rerender(view(false))
      rerender(view(true))
    }
    return { onClose, submit, reopen }
  }

  const created = { ...savedMagpie, editRevision: 'a'.repeat(64) }
  const updated = { ...created, editRevision: 'b'.repeat(64), modelContextWindows: { 'kimi/kimi-k3': 262_144 } }
  const catalogUpdate = { previousRevision: created.editRevision, editRevision: updated.editRevision }
  const concurrent = { ...created, editRevision: 'c'.repeat(64) }

  it('activates the revision written by the new gateway probe after confirming it in the list', async () => {
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [created], activeId: null })
      .mockResolvedValueOnce({ providers: [updated], activeId: null })
      .mockResolvedValue({ providers: [updated], activeId: updated.id })
    vi.mocked(providersApi.magpie).mockResolvedValueOnce(RUNNING).mockResolvedValueOnce({ ...RUNNING, catalogUpdate })
    vi.mocked(providersApi.activate).mockImplementation(async (_id, _model, _grant, revision) => {
      if (revision !== updated.editRevision) throw new ApiError(409, { error: 'CONFLICT' })
      return { ok: true, modelSelectionCommitted: true }
    })
    const model = { id: updated.models.main, name: 'Kimi K3', context: '', description: '' }
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ models: [model], provider: updated })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model })

    const { onClose } = await connect()

    await waitFor(() => expect(providersApi.activate).toHaveBeenCalledOnce())
    expect(providersApi.magpie).toHaveBeenLastCalledWith(true, created.id)
    expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(created.id, undefined, undefined, updated.editRevision)
    const confirmation = vi.mocked(providersApi.list).mock.invocationCallOrder[1]!
    expect(confirmation).toBeGreaterThan(vi.mocked(providersApi.magpie).mock.invocationCallOrder[1]!)
    expect(confirmation).toBeLessThan(vi.mocked(providersApi.activate).mock.invocationCallOrder[0]!)
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  })

  it.each([
    { reason: 'another starting revision', original: concurrent, listed: [updated] },
    { reason: 'no original revision', original: savedMagpie, listed: [updated] },
    { reason: 'a stale list', original: created, listed: [created] },
    { reason: 'a later edit', original: created, listed: [concurrent] },
    { reason: 'a missing provider', original: created, listed: [] },
    { reason: 'a replaced provider', original: created, listed: [{ ...updated, presetId: 'custom' }] },
  ])('keeps the saved Magpie configuration for review when the probe encounters $reason', async ({ original, listed }) => {
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [original], activeId: null })
      .mockResolvedValue({ providers: listed, activeId: null })
    vi.mocked(providersApi.magpie).mockResolvedValueOnce(RUNNING).mockResolvedValueOnce({ ...RUNNING, catalogUpdate })

    const { submit, onClose } = await connect()
    expect(await screen.findByRole('alert')).toHaveTextContent(/Saved.*reopen the form/)
    expect(submit).toBeDisabled()
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('stops when the catalog write cannot be confirmed by a fresh list', async () => {
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [created], activeId: null })
      .mockRejectedValue(new Error('list unavailable'))
    vi.mocked(providersApi.magpie).mockResolvedValueOnce(RUNNING).mockResolvedValueOnce({ ...RUNNING, catalogUpdate })
    const { submit } = await connect()
    expect(await screen.findByRole('alert')).toHaveTextContent('Saved. Refresh')
    expect(submit).toBeDisabled()
    expect(providersApi.activate).not.toHaveBeenCalled()
  })

  it('pins the original revision without a catalog write and locks the saved form on a host conflict', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [created], activeId: null })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
    const { submit, onClose } = await connect()
    expect(await screen.findByRole('alert')).toHaveTextContent(/Saved.*reopen the form/)
    expect(submit).toBeDisabled()
    expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(created.id, undefined, undefined, created.editRevision)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does not follow a newer edit when retrying an explicit activation refusal', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [created], activeId: null })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new ApiError(403, null))
    const { submit } = await connect()
    const retry = await screen.findByRole('button', { name: 'Set default' })
    useProviderStore.setState({ providers: [concurrent] })
    await act(async () => { fireEvent.click(retry) })
    expect(submit).toHaveAccessibleDescription(/reopen the form/)
    expect(submit).toBeDisabled()
    expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(created.id, undefined, undefined, created.editRevision)
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.magpie).toHaveBeenCalledTimes(2)
  })

  it('stops before activation if the connection ends during the saved gateway probe', async () => {
    const probe = Promise.withResolvers<MagpieState>()
    vi.mocked(providersApi.magpie).mockResolvedValueOnce(RUNNING).mockReturnValueOnce(probe.promise)
    const { onClose } = await connect()
    expect(providersApi.magpie).toHaveBeenLastCalledWith(true, savedMagpie.id)
    await act(async () => {
      endConnection()
      probe.reject(new Error('retired host'))
    })
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent('Disconnected')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('drops a creation reply from the previous connection before listing or probing on the new one', async () => {
    const created = Promise.withResolvers<{ provider: SavedProvider }>()
    vi.mocked(providersApi.create).mockReturnValueOnce(created.promise)
    const { onClose } = await connect()
    await act(async () => {
      endConnection()
      created.resolve({ provider: savedMagpie })
    })
    expect(providersApi.list).not.toHaveBeenCalled()
    expect(providersApi.magpie).toHaveBeenCalledOnce()
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('never reads settings on a replacement connection while reloading an accepted activation', async () => {
    const list = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.list>>>()
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [savedMagpie], activeId: null })
      .mockReturnValueOnce(list.promise)
    const { onClose } = await connect()
    expect(providersApi.list).toHaveBeenCalledTimes(2)
    await act(async () => {
      endConnection()
      list.resolve({ providers: [savedMagpie], activeId: savedMagpie.id })
    })
    expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(savedMagpie.id)
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('cancels a queued activation on Escape without touching a reopened picker', async ({ onTestFinished }) => {
    const hold = Promise.withResolvers<void>()
    onTestFinished(() => hold.resolve())
    const previous = queueModelWrite(() => hold.promise)
    const { onClose, reopen } = await connect()
    expect(providersApi.magpie).toHaveBeenLastCalledWith(true, savedMagpie.id)
    expect(providersApi.activate).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
    reopen()
    const pick = await screen.findByRole('radio', { name: /Claude Opus/ })
    fireEvent.click(pick)
    await act(async () => {
      hold.resolve()
      await previous
    })
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledOnce()
    expect(pick).toHaveAttribute('aria-checked', 'true')
  })

  it('retries only the settings read after an accepted activation', async () => {
    const model = { id: savedMagpie.models.main, name: 'Kimi K3', description: '', context: '' }
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [savedMagpie], activeId: null })
      .mockResolvedValue({ providers: [savedMagpie], activeId: savedMagpie.id })
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ models: [model], provider: savedMagpie })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model })
    const fetchAll = vi.mocked(useSettingsStore.getState().fetchAll)
    fetchAll.mockRejectedValueOnce(new Error('settings unavailable'))
    const { onClose } = await connect()

    expect(screen.getByRole('alert')).toHaveTextContent('Saved')
    expect(screen.getByRole('radio', { name: /Claude Opus/ })).toBeDisabled()
    expect(screen.getByRole('combobox')).toBeDisabled()
    const retry = screen.getByRole('button', { name: 'Refresh status' })
    expect(retry).toHaveAccessibleDescription(/Saved/)
    fireEvent.click(retry)
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(fetchAll).toHaveBeenCalledTimes(2)
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(savedMagpie.id)
    expect(providersApi.magpie).toHaveBeenCalledTimes(2)
  })

  it.each(['create', 'activate'] as const)('never repeats %s after losing both the receipt and the list', async step => {
    if (step === 'activate') {
      vi.mocked(providersApi.list).mockResolvedValueOnce({ providers: [savedMagpie], activeId: null })
    }
    vi.mocked(providersApi[step]).mockRejectedValueOnce(new TypeError('reply lost'))
    vi.mocked(providersApi.list).mockRejectedValue(new Error('list unavailable'))
    const { onClose, submit } = await connect()

    expect(useProviderStore.getState().error).toBe('list unavailable')
    expect(screen.getByRole('alert')).toHaveTextContent('Sent without confirmation')
    expect(submit).toBeDisabled()
    expect(submit).toHaveAccessibleDescription(/Sent without confirmation/)
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.activate).toHaveBeenCalledTimes(step === 'activate' ? 1 : 0)
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reports the saved gateway if a lost activation reply cannot be confirmed by the list', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [savedMagpie], activeId: null })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new Error('connection lost'))
    const { submit } = await connect()

    expect(screen.getByRole('alert')).toHaveTextContent('Magpie was added')
    expect(submit).toHaveAccessibleDescription(/Magpie was added/)
    expect(submit).toBeDisabled()
    expect(providersApi.activate).toHaveBeenCalledOnce()
  })

  it('does not probe or activate an unusable creation receipt', async () => {
    vi.mocked(providersApi.create).mockResolvedValueOnce({ provider: { ...savedMagpie, id: '  ' } })
    const { submit, onClose } = await connect()
    expect(providersApi.magpie).toHaveBeenCalledOnce()
    expect(providersApi.activate).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Sent without confirmation')
    expect(submit).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('can finish with a read when the list confirms the activation after a lost reply', async () => {
    const model = { id: savedMagpie.models.main, name: 'Kimi K3', description: '', context: '' }
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: savedMagpie, models: [model] })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model, providerId: savedMagpie.id })
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [savedMagpie], activeId: null })
      .mockResolvedValue({ providers: [savedMagpie], activeId: savedMagpie.id })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new TypeError('reply lost'))
    const { onClose } = await connect()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.activate).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState().fetchAll).toHaveBeenCalledOnce()
  })

  it('retries just the reads when the list confirms a lost reply but the catalog fails', async () => {
    const model = { id: created.models.main, name: 'Kimi K3', description: '', context: '' }
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [created], activeId: null })
      .mockResolvedValue({ providers: [created], activeId: created.id })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new TypeError('reply lost'))
    vi.spyOn(modelsApi, 'list').mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue({ provider: created, models: [model] })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model, providerId: created.id })
    const { onClose } = await connect()
    expect(useProviderStore.getState().error).toBe('unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(useProviderStore.getState().error).toBeNull()
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.activate).toHaveBeenCalledOnce()
    expect(modelsApi.list).toHaveBeenCalledTimes(2)
    expect(useSettingsStore.getState().fetchAll).toHaveBeenCalledOnce()
  })

  it('rejects a new revision with the same active ID after losing an activation reply', async () => {
    const model = { id: created.models.main, name: 'Kimi K3', description: '', context: '' }
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [created], activeId: null })
      .mockResolvedValue({ providers: [concurrent], activeId: concurrent.id })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new TypeError('reply lost'))
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ provider: concurrent, models: [model] })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model, providerId: concurrent.id })
    const { onClose, submit } = await connect()
    expect(screen.getByRole('alert')).toHaveTextContent(/Saved.*reopen the form/)
    expect(submit).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled()
    expect(providersApi.activate).toHaveBeenCalledExactlyOnceWith(created.id, undefined, undefined, created.editRevision)
    expect(useSettingsStore.getState().fetchAll).not.toHaveBeenCalled()
  })

  it('keeps the activation receipt if a later catalog read fails after the default changes again', async () => {
    const model = { id: savedMagpie.models.main, name: 'Kimi K3', description: '', context: '' }
    const read = Promise.withResolvers<Awaited<ReturnType<typeof modelsApi.list>>>()
    vi.mocked(providersApi.list)
      .mockResolvedValueOnce({ providers: [savedMagpie], activeId: null })
      .mockResolvedValueOnce({ providers: [savedMagpie], activeId: savedMagpie.id })
      .mockResolvedValue({ providers: [savedMagpie], activeId: null })
    vi.spyOn(modelsApi, 'list').mockReturnValueOnce(read.promise).mockResolvedValue({ models: [model], provider: null })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model })
    const { onClose } = await connect()
    expect(modelsApi.list).toHaveBeenCalledOnce()
    await act(async () => {
      await useProviderStore.getState().fetchProviders()
      read.reject(new ApiError(403, {}))
    })
    expect(useProviderStore.getState().activeId).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.activate).toHaveBeenCalledOnce()
    expect(useSettingsStore.getState().fetchAll).toHaveBeenCalledOnce()
  })

  it('retries an explicit activation refusal using the original creation receipt', async () => {
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [savedMagpie], activeId: null })
    vi.mocked(providersApi.activate).mockRejectedValueOnce(new ApiError(403, null))
    const { onClose } = await connect()
    expect(providersApi.activate).toHaveBeenCalledOnce()
    expect(screen.getByRole('radio', { name: /Claude Opus/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Set default' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(providersApi.activate).toHaveBeenNthCalledWith(2, savedMagpie.id)
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.magpie).toHaveBeenCalledTimes(2)
    expect(useSettingsStore.getState().fetchAll).toHaveBeenCalledOnce()
  })
})

describe('Magpie catalog choices', () => {
  const backgroundLabel = 'Background tasks such as titles and summaries'
  const refresh = () => act(async () => {
    await useMagpieStore.getState().refresh({ force: true, providerId: savedMagpie.id })
  })

  it('shows the exact retired IDs and leaves all model slots alone for a compaction-only edit', async () => {
    const provider = {
      ...savedMagpie,
      models: { ...savedMagpie.models, main: 'group/old-main', haiku: 'group/old-background', fable: 'group/extra' },
    }
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    const onClose = vi.fn()
    render(<MagpieProviderDialog open provider={provider} onClose={onClose} />)

    const background = await screen.findByRole<HTMLSelectElement>('combobox', { name: backgroundLabel })
    expect(background).toHaveValue(provider.models.haiku)
    expect(background.selectedOptions[0]).toHaveTextContent(/unavailable.*group\/old-background/i)
    expect(screen.getByRole('radio', { name: /group\/old-main.*unavailable/i, checked: true })).toBeDisabled()
    fireEvent.click(screen.getByRole('radio', { name: 'At 272K' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    expect(update).toHaveBeenCalledExactlyOnceWith(provider.id, { autoCompactWindow: 272_000 })
  })

  it('lets a background that previously followed a retired main follow its replacement', async () => {
    const main = 'group/retired'
    const provider = { ...savedMagpie, models: { main, haiku: main, sonnet: main, opus: main } }
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedMagpie })
    render(<MagpieProviderDialog open provider={provider} onClose={vi.fn()} />)
    const replacement = await screen.findByRole('radio', { name: /Kimi K3/ })
    expect(screen.getByLabelText(backgroundLabel)).toHaveDisplayValue('Same as the main model')
    fireEvent.click(replacement)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(update).toHaveBeenCalledExactlyOnceWith(provider.id, {
      models: savedMagpie.models, autoCompactWindow: null,
    })
  })

  it('requires a new main selection after withdrawal and only changes slots that follow main', async () => {
    const provider = {
      ...savedMagpie,
      models: { ...savedMagpie.models, haiku: 'group/archived', sonnet: 'group/custom', fable: 'group/extra' },
    }
    const catalog = vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    render(<MagpieProviderDialog open provider={provider} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('radio', { name: /Claude Opus/ }))
    const save = screen.getByRole('button', { name: 'Save' })
    catalog.mockResolvedValueOnce({ ...RUNNING, models: [RUNNING.models![0]!] })
    await refresh()
    expect(screen.getByRole('radio', { name: /claude.*\[1m\].*unavailable/i })).toBeDisabled()
    expect(save).toBeDisabled()
    await refresh()
    expect(save).toBeDisabled()
    expect(update).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('radio', { name: /Claude Opus/, checked: false }))
    fireEvent.click(save)
    const main = 'claude/claude-opus-5-5[1m]'
    await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith(provider.id, {
      models: { ...provider.models, main, opus: main }, autoCompactWindow: null,
    }))
  })

  it('requires confirmation after an exact background runtime ID disappears and comes back', async () => {
    const claude = RUNNING.models![1]!
    const catalog = vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedMagpie })
    render(<MagpieProviderDialog open provider={savedMagpie} onClose={vi.fn()} />)
    const background = await screen.findByRole<HTMLSelectElement>('combobox', { name: backgroundLabel })
    const save = screen.getByRole('button', { name: 'Save' })
    fireEvent.change(background, { target: { value: claude.runtimeId } })
    catalog.mockResolvedValueOnce({
      ...RUNNING,
      models: [RUNNING.models![0]!, { ...claude, runtimeId: claude.id, contextWindow: 200_000 }],
    })
    await refresh()
    expect(background).toHaveValue(claude.runtimeId)
    expect(background.selectedOptions[0]).toHaveTextContent(/unavailable/i)
    expect(save).toBeDisabled()
    await refresh()
    expect(background).toHaveValue(claude.runtimeId)
    expect(background.selectedOptions[0]).toHaveTextContent(claude.displayName)
    expect(Array.from(background.options).filter(option => option.value === claude.runtimeId)).toHaveLength(1)
    expect(save).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Select .*claude.*\[1m\]/i }))
    fireEvent.click(save)
    await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith(savedMagpie.id, {
      models: { ...savedMagpie.models, haiku: claude.runtimeId }, autoCompactWindow: null,
    }))
  })

  it('keeps the draft across filtering and an unreadable catalog, and lets the user restore follow-main', async () => {
    const catalog = vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedMagpie })
    render(<MagpieProviderDialog open provider={savedMagpie} onClose={vi.fn()} />)
    const background = await screen.findByRole('combobox', { name: backgroundLabel })
    const save = screen.getByRole('button', { name: 'Save' })
    const id = RUNNING.models![1]!.runtimeId
    fireEvent.change(background, { target: { value: id } })
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ollama' } })
    expect(screen.queryByText(/unavailable/i)).toBeNull()
    expect(save).toBeEnabled()
    catalog.mockResolvedValueOnce({ ...RUNNING, models: null })
    await refresh()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not fetch the model list')
    expect(screen.queryByText(/unavailable/i)).toBeNull()
    expect(background).toHaveValue(id)
    expect(save).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(save).toBeEnabled())
    expect(background).toHaveValue(id)
    catalog.mockResolvedValueOnce({ ...RUNNING, models: [RUNNING.models![0]!] })
    await refresh()
    expect(save).toBeDisabled()
    fireEvent.change(background, { target: { value: '' } })
    expect(background).toHaveDisplayValue('Same as the main model')
    fireEvent.click(save)
    await waitFor(() => expect(update).toHaveBeenCalledExactlyOnceWith(savedMagpie.id, { autoCompactWindow: null }))
  })

  it('discards the prior draft and catalog when another account reuses a provider ID', async () => {
    const catalog = vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    function view(accountId: string) {
      const provider: SavedProvider = {
        ...savedMagpie,
        credentialSource: { kind: 'echoflow-token', endpoint: 'main', tokenId: 'fixture', accountId },
      }
      return <MagpieProviderDialog open provider={provider} onClose={vi.fn()} />
    }

    const { rerender } = render(view('first'))
    fireEvent.click(await screen.findByRole('radio', { name: /Claude Opus/ }))
    rerender(view('first'))
    expect(screen.getByRole('radio', { name: /Claude Opus/ })).toHaveAttribute('aria-checked', 'true')
    expect(catalog).toHaveBeenCalledOnce()
    catalog.mockRejectedValueOnce(new Error('offline'))
    rerender(view('second'))
    expect(screen.queryByRole('radiogroup', { name: 'Main Model' })).toBeNull()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not fetch the model list')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await screen.findByRole('radio', { name: /Kimi K3/ })).toHaveAttribute('aria-checked', 'true')
    expect(catalog).toHaveBeenCalledTimes(3)
  })
})

describe('editing Magpie', () => {
  const opened = 'a'.repeat(64)
  const refreshed = 'b'.repeat(64)

  it('keeps the first catalog write receipt when StrictMode replays the opening effect', async () => {
    const provider = { ...savedMagpie, editRevision: opened }
    const first = { ...RUNNING, catalogUpdate: { previousRevision: opened, editRevision: refreshed } }
    const probe = vi.spyOn(providersApi, 'magpie').mockResolvedValueOnce(first).mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider })
    render(<StrictMode><MagpieProviderDialog open provider={provider} onClose={vi.fn()} /></StrictMode>)
    fireEvent.click(await screen.findByRole('radio', { name: 'At 272K' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(update).toHaveBeenCalledExactlyOnceWith(provider.id, {
      autoCompactWindow: 272_000, expectedRevision: refreshed,
    })
    expect(probe).toHaveBeenCalledOnce()
  })

  it('reports an accepted edit when a legacy host rejects the later attempt to sync the current model', async () => {
    const main = RUNNING.models![1]!.runtimeId
    const edited = { ...savedMagpie, models: { main, haiku: main, sonnet: main, opus: main } }
    const model = { id: 'other-choice', name: 'Other', context: '', description: '' }
    useProviderStore.setState({ providers: [savedMagpie], activeId: savedMagpie.id, hasLoadedProviders: true })
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: edited })
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [edited], activeId: edited.id })
    vi.spyOn(modelsApi, 'list').mockResolvedValue({ models: [model], provider: edited })
    vi.spyOn(modelsApi, 'getCurrent').mockResolvedValue({ model })
    const sync = vi.spyOn(api, 'put').mockRejectedValue(new ApiError(409, {}))
    render(<MagpieProviderDialog open provider={savedMagpie} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('radio', { name: /Claude Opus/ }))
    const save = screen.getByRole('button', { name: 'Save' })
    await act(async () => { fireEvent.click(save) })

    expect(update).toHaveBeenCalledOnce()
    expect(sync).toHaveBeenCalledExactlyOnceWith('/api/models/current', { modelId: main, expectedProviderId: edited.id })
    expect(save).toHaveAccessibleDescription(/Saved\./)
    expect(save).toBeDisabled()
  })

  it.each([
    { from: 'this form', previousRevision: opened, expectedRevision: refreshed },
    { from: 'another editor', previousRevision: 'c'.repeat(64), expectedRevision: opened },
  ])('uses the correct revision after a catalog write from $from', async ({ previousRevision, expectedRevision }) => {
    const provider = { ...savedMagpie, editRevision: opened }
    const catalog = { ...RUNNING, catalogUpdate: { previousRevision, editRevision: refreshed } }
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(catalog)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider, modelSelectionCommitted: true })
    render(<MagpieProviderDialog open provider={provider} onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('radio', { name: /Claude Opus/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(update).toHaveBeenCalledExactlyOnceWith(provider.id, expect.objectContaining({
      expectedRevision, models: expect.objectContaining({ main: 'claude/claude-opus-5-5[1m]' }),
    }))
  })

  it('binds a compaction edit to the opened record and locks a conflicting draft for review', async () => {
    const provider = { ...savedMagpie, editRevision: opened }
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockRejectedValue(new ApiError(409, {}))
    const onClose = vi.fn()
    render(<MagpieProviderDialog open provider={provider} onClose={onClose} />)
    fireEvent.click(await screen.findByRole('radio', { name: 'At 272K' }))
    const save = screen.getByRole('button', { name: 'Save' })
    await act(async () => { fireEvent.click(save) })

    expect(update).toHaveBeenCalledExactlyOnceWith(provider.id, {
      expectedRevision: opened, autoCompactWindow: 272_000,
    })
    expect(save).toHaveAccessibleDescription(/reopen the form/)
    expect(save).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'At 272K' })).toHaveAttribute('aria-checked', 'true')
    expect(providersApi.list).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('keeps a committed edit locked when the provider list cannot be refreshed', async () => {
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockResolvedValue({ provider: savedMagpie, modelSelectionCommitted: true })
    vi.mocked(providersApi.list).mockRejectedValueOnce(new Error('offline'))
    const onClose = vi.fn()
    render(<MagpieProviderDialog open provider={savedMagpie} onClose={onClose} />)
    fireEvent.click(await screen.findByRole('radio', { name: /Claude Opus/ }))
    const save = screen.getByRole('button', { name: 'Save' })
    await act(async () => { fireEvent.click(save) })

    expect(screen.getByRole('alert')).toHaveTextContent('Saved.')
    expect(save).toHaveAccessibleDescription(/Saved\./)
    expect(save).toBeDisabled()
    expect(update).toHaveBeenCalledOnce()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('saves when to compact and lists the models whose context is unknown', async () => {
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockImplementation(async (_id, input) => ({
      provider: { ...savedMagpie, ...input } as SavedProvider,
    }))
    useProviderStore.setState({ providers: [savedMagpie], activeId: null })

    render(<MagpieProviderDialog open onClose={vi.fn()} provider={savedMagpie} />)
    expect(await screen.findByRole('radio', { name: /Kimi K3/ })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('radio', { name: 'When nearly full' })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByText('Models with unknown context').parentElement).toHaveTextContent('ollama/qwen3.6:27b')
    expect(screen.getByText('1 · counted as 200K')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('radio', { name: 'At 272K' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith('magpie-1', expect.objectContaining({ autoCompactWindow: 272_000 })))
  })

  it('goes back to compacting when nearly full by clearing the window', async () => {
    vi.spyOn(providersApi, 'magpie').mockResolvedValue(RUNNING)
    const update = vi.spyOn(providersApi, 'update').mockImplementation(async (_id, input) => ({
      provider: { ...savedMagpie, ...input } as SavedProvider,
    }))
    const provider = { ...savedMagpie, autoCompactWindow: 272_000 }

    render(<MagpieProviderDialog open onClose={vi.fn()} provider={provider} />)
    fireEvent.click(await screen.findByRole('radio', { name: 'When nearly full' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(update).toHaveBeenCalledWith('magpie-1', expect.objectContaining({ autoCompactWindow: null })))
  })
})

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { endConnection } from '@/api/connectionLifetime'
import { providersApi } from '@/api/providers'
import type { DesktopConfigImportDelivery as Delivery } from '@/lib/desktopHost'
import { browserHost } from '@/lib/desktopHost/browserHost'
import * as desktopRuntime from '@/lib/desktopRuntime'
import { useProviderStore } from '@/stores/providerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import type { ShareableProvider } from '@/types/configShare'
import type { CreateProviderInput, SavedProvider } from '@/types/provider'
import { DeepLinkConfigImport } from './ConfigImportModal'

function link(receipt: number, ...names: string[]) {
  return {
    receipt,
    config: {
      version: 1, source: 'fixture', timestamp: Date.now(),
      config: {
        providers: names.map<ShareableProvider>(name => ({
          presetId: 'custom', name, baseUrl: `https://${name}.example.test`, apiFormat: 'openai_chat',
          models: { main: 'fixture', haiku: 'fixture', sonnet: 'fixture', opus: 'fixture' },
        })),
      },
    },
  } satisfies Delivery
}

const originalHost = window.desktopHost
const take = vi.fn<() => Promise<Delivery | null>>()
const ack = vi.fn<(receipt?: number) => Promise<void>>()
const toast = vi.fn()
const unlisten = vi.fn()
let notify: () => void

function saved(input: CreateProviderInput) {
  const provider: SavedProvider = { ...input, apiFormat: 'openai_chat', id: 'fixture', apiKey: 'masked' }
  return { provider }
}

beforeEach(async () => {
  vi.clearAllMocks()
  take.mockReset()
  ack.mockReset().mockResolvedValue(undefined)
  window.desktopHost = {
    ...browserHost,
    configImport: {
      take, takeWithReceipt: take, ack,
      async onPending(listener) {
        notify = listener
        return unlisten
      },
    },
  }
  useSettingsStore.setState({ locale: 'en' })
  useUIStore.setState({ addToast: toast })
  vi.spyOn(providersApi, 'create').mockImplementation(async input => saved(input))
  const list = vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
  // Load the empty list through the store so its session reconciliation finishes before the dialog opens.
  await useProviderStore.getState().fetchProviders()
  expect(list).toHaveBeenCalledOnce()
  expect(useProviderStore.getState()).toMatchObject({ hasLoadedProviders: true, isLoading: false, error: null })
  list.mockClear() // Count only reads initiated by the test.
})

afterEach(() => {
  cleanup()
  endConnection()
  vi.restoreAllMocks()
  if (originalHost) window.desktopHost = originalHost
  else Reflect.deleteProperty(window, 'desktopHost')
  useProviderStore.setState(useProviderStore.getInitialState(), true)
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
})

async function open(delivery: Delivery) {
  take.mockResolvedValue(delivery)
  const view = render(<DeepLinkConfigImport />)
  await screen.findByRole('dialog')
  return view
}

async function deliver(delivery: Delivery | null) {
  take.mockResolvedValue(delivery)
  await act(async () => notify())
}

function submit() {
  return screen.getByRole('button', { name: 'Import' })
}

function choice(name: string) {
  return screen.getByRole('checkbox', { name })
}

describe('provider import targets', () => {
  it.each(['zh', 'en', 'zh-TW', 'jp', 'kr'] as const)('shows the provider count in %s as the preview changes', async locale => {
    useSettingsStore.setState({ locale })
    await open(link(1, 'first'))
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('(1)')
    await deliver(link(2, 'first', 'second'))
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('(2)')
    expect(providersApi.create).not.toHaveBeenCalled()
  })

  it('previews distinct destinations, excludes duplicates and writes only checked rows', async () => {
    const delivery = link(1, 'existing', 'first', 'other', 'omit', 'duplicate')
    const [existing, first, other, , duplicate] = delivery.config.config.providers
    other!.name = first!.name
    duplicate!.name = ' FIRST '
    duplicate!.baseUrl = first!.baseUrl.toUpperCase() + '/'
    useProviderStore.setState({ providers: [{ ...existing!, id: 'existing', apiKey: 'private-local' }] })
    await open(delivery)
    const rows = screen.getAllByRole('checkbox')
    expect(rows).toHaveLength(5)
    expect(rows[0]).toBeDisabled()
    expect(rows[0]).toHaveAccessibleDescription(/Already exists/)
    expect(rows[4]).toBeDisabled()
    expect(rows[1]).toHaveAccessibleDescription(/first.example.test/)
    expect(rows[2]).toHaveAccessibleDescription(/other.example.test/)
    fireEvent.click(rows[1]!)
    fireEvent.click(choice('omit'))
    await deliver(structuredClone(delivery))
    expect(choice('omit')).not.toBeChecked()
    expect(providersApi.create).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).not.toHaveTextContent('private-local')
    await act(async () => submit().click())
    expect(providersApi.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...other, apiKey: '' }))
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('keeps the separate provider key and URL credentials out of the preview', async () => {
    const delivery = link(1, 'one')
    const baseUrl = 'https://user:fixture-password@one.example.test/v1?token=fixture-query#fixture-fragment'
    delivery.config.config.providers[0]!.baseUrl = baseUrl
    await open({ ...delivery, apiKey: 'fixture-key' })
    expect(choice('one')).toHaveAccessibleDescription(/https:\/\/one.example.test\/v1/)
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/fixture-(password|query|fragment|key)/)
    await act(async () => submit().click())
    expect(providersApi.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ apiKey: 'fixture-key', baseUrl }))
  })

  it('keeps an accepted row even if a stale refresh omits it and retries only the explicit failure', async () => {
    const writes = vi.mocked(providersApi.create)
    writes.mockImplementationOnce(async input => saved(input))
      .mockRejectedValueOnce(new ApiError(400, 'private-refusal'))
    await open(link(1, 'first', 'second', 'third'))
    await act(async () => submit().click())
    expect(writes.mock.calls.map(([input]) => input.name)).toEqual(['first', 'second', 'third'])
    expect(choice('first')).toBeDisabled()
    expect(choice('third')).toBeDisabled()
    expect(choice('second')).toBeEnabled()
    expect(choice('second')).toHaveAccessibleDescription(/Failed to import/)
    expect(screen.getByRole('dialog')).not.toHaveTextContent('private-refusal')
    expect(ack).not.toHaveBeenCalled()
    await act(async () => submit().click())
    expect(writes.mock.calls.map(([input]) => input.name)).toEqual(['first', 'second', 'third', 'second'])
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
  })

  it.each(['missing', 'mismatched', 'lost', 'server failure'])('never retries a %s receipt with another failed item', async kind => {
    const writes = vi.mocked(providersApi.create)
    writes.mockImplementationOnce(async input => {
      if (kind === 'lost') throw new TypeError('private-loss')
      if (kind === 'server failure') throw new ApiError(500, 'private-loss')
      if (kind === 'missing') return {} as never
      return saved({ ...input, name: 'wrong' })
    }).mockRejectedValueOnce(new ApiError(400, 'refused'))
    await open(link(1, 'uncertain', 'retry'))
    await act(async () => submit().click())
    expect(ack).not.toHaveBeenCalled()
    expect(choice('uncertain')).not.toBeChecked()
    expect(choice('uncertain')).toHaveAccessibleDescription(/without confirmation/)
    expect(choice('retry')).toBeChecked()
    expect(providersApi.list).toHaveBeenCalled()
    await act(async () => submit().click())
    expect(writes.mock.calls.map(([input]) => input.name)).toEqual(['uncertain', 'retry', 'retry'])
    expect(screen.getByRole('dialog')).not.toHaveTextContent('private-loss')
    expect(ack).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('reconciles a write with a lost response against a fresh list and never overwrites it', async () => {
    const delivery = link(1, 'accepted', 'other')
    const entry = { ...delivery.config.config.providers[0]!, id: 'accepted', apiKey: 'masked' }
    vi.mocked(providersApi.create).mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValueOnce(new ApiError(400, 'bad request'))
    vi.mocked(providersApi.list).mockResolvedValue({ providers: [entry], activeId: null })
    await open(delivery)
    await act(async () => submit().click())
    expect(choice('accepted')).toBeDisabled()
    expect(choice('accepted')).toHaveAccessibleDescription(/Already exists/)
    await act(async () => submit().click())
    expect(vi.mocked(providersApi.create).mock.calls.map(([input]) => input.name)).toEqual(['accepted', 'other', 'other'])
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('only reads when checking an ambiguous result after an unavailable list', async () => {
    vi.mocked(providersApi.create).mockRejectedValueOnce(new TypeError('offline'))
    vi.mocked(providersApi.list).mockRejectedValueOnce(new Error('list failed'))
    await open(link(1, 'ambiguous'))
    await act(async () => submit().click())
    expect(submit()).toBeDisabled()
    expect(choice('ambiguous')).toBeDisabled()
    const refresh = screen.getByRole('button', { name: 'Refresh status' })
    refresh.focus()
    expect(refresh).toHaveFocus()
    expect(refresh).toHaveAccessibleDescription('Sent without confirmation. Check the item on the destination host.')
    await act(async () => refresh.click())
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(providersApi.list).toHaveBeenCalledTimes(2)
    expect(choice('ambiguous')).not.toBeChecked()
    expect(submit()).toBeDisabled()
    expect(ack).not.toHaveBeenCalled()
  })

  it('preloads existing providers before enabling edits and allows a read-only retry', async () => {
    useProviderStore.setState({ hasLoadedProviders: false })
    vi.mocked(providersApi.list).mockRejectedValueOnce(new Error('private-failure'))
    await open(link(1, 'one'))
    expect(submit()).toBeDisabled()
    expect(screen.getByRole('alert')).not.toHaveTextContent('private-failure')
    const retry = screen.getByRole('button', { name: 'Retry' })
    retry.focus()
    expect(retry).toHaveFocus()
    expect(retry).toHaveAccessibleDescription('Failed to import configuration')
    expect(retry).toHaveAttribute('aria-describedby', screen.getByRole('alert').id)
    await act(async () => retry.click())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(retry).not.toBeInTheDocument()
    expect(submit()).not.toHaveAccessibleDescription()
    expect(submit()).toBeEnabled()
    fireEvent.click(choice('one'))
    expect(submit()).toBeDisabled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(providersApi.create).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('does not infer refusal from a single failed transport even after an empty read-back', async () => {
    vi.mocked(providersApi.create).mockRejectedValueOnce(new Error('fixture'))
    await open(link(1, 'retry'))
    await act(async () => submit().click())
    expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'warning', message: expect.stringMatching(/without confirmation/) })
    expect(providersApi.list).toHaveBeenCalledOnce()
    expect(choice('retry')).toBeDisabled()
    expect(submit()).toBeDisabled()
    await act(async () => screen.getByRole('button', { name: 'Refresh status' }).click())
    expect(providersApi.list).toHaveBeenCalledTimes(2)
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(ack).not.toHaveBeenCalled()
  })

  it('does not offer an overlapping target to a new link while its first creation is pending', async () => {
    const accepted = Promise.withResolvers<void>()
    vi.mocked(providersApi.create).mockImplementationOnce(async input => {
      await accepted.promise
      return saved(input)
    })
    await open(link(1, 'one'))
    fireEvent.click(submit())
    await deliver(link(2, 'other'))
    await deliver(link(3, 'one', 'two'))
    expect(choice('one')).toBeDisabled()
    expect(submit()).toBeDisabled()
    await act(async () => accepted.resolve())
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(choice('one')).toBeDisabled()
    expect(ack).not.toHaveBeenCalled()
    await act(async () => submit().click())
    expect(vi.mocked(providersApi.create).mock.calls.map(([input]) => input.name)).toEqual(['one', 'two'])
    expect(ack).toHaveBeenCalledExactlyOnceWith(3)
  })

  it('retains accepted and uncertain results across deliveries even while a list is stale', async () => {
    const writes = vi.mocked(providersApi.create)
    writes.mockImplementationOnce(async input => saved(input))
      .mockRejectedValueOnce(new TypeError('unconfirmed'))
      .mockRejectedValueOnce(new ApiError(422, 'refused'))
    await open(link(1, 'one', 'two', 'three'))
    await act(async () => submit().click())
    await deliver(link(2, 'different'))
    await deliver(link(3, 'three', 'two', 'one'))
    expect(choice('one')).toBeDisabled()
    expect(choice('two')).toBeDisabled()
    expect(choice('three')).toBeEnabled()
    expect(choice('three')).not.toHaveAccessibleDescription(/Failed/)
    await act(async () => submit().click())
    expect(writes.mock.calls.map(([input]) => input.name)).toEqual(['one', 'two', 'three', 'three'])
    expect(ack).not.toHaveBeenCalled()
  })

  it('keeps the first matching read-back of a missing receipt when a later refresh is stale', async () => {
    const delivery = link(1, 'accepted', 'other')
    const entry = { ...delivery.config.config.providers[0]!, id: 'accepted', apiKey: 'masked' }
    vi.mocked(providersApi.create).mockResolvedValueOnce({} as never)
    vi.mocked(providersApi.list).mockResolvedValueOnce({ providers: [entry], activeId: null })
    await open(delivery)
    await act(async () => submit().click())
    expect(providersApi.list).toHaveBeenCalledTimes(2)
    expect(providersApi.create).toHaveBeenCalledTimes(2)
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('never adds an initially skipped target to a retry after an incomplete refresh', async () => {
    const delivery = link(1, 'existing', 'saved', 'refused')
    const existing = { ...delivery.config.config.providers[0]!, id: 'existing', apiKey: 'masked' }
    useProviderStore.setState({ providers: [existing] })
    const writes = vi.mocked(providersApi.create)
    writes.mockImplementationOnce(async input => saved(input))
      .mockRejectedValueOnce(new ApiError(409, 'refused'))
    await open(delivery)
    expect(choice('existing')).toBeDisabled()
    await act(async () => submit().click())
    expect(choice('existing')).toBeDisabled()
    await act(async () => submit().click())
    expect(writes.mock.calls.map(([input]) => input.name)).toEqual(['saved', 'refused', 'refused'])
  })

  it('allows a new delivery after an observed creation was subsequently removed', async () => {
    const delivery = link(1, 'saved')
    const existing = { ...delivery.config.config.providers[0]!, id: 'saved', apiKey: 'masked' }
    vi.mocked(providersApi.list).mockResolvedValueOnce({ providers: [existing], activeId: null })
    await open(delivery)
    await act(async () => submit().click())
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
    await act(() => useProviderStore.getState().fetchProviders())
    await deliver(link(2, 'saved'))
    expect(choice('saved')).toBeEnabled()
    expect(providersApi.create).toHaveBeenCalledOnce()
    await act(async () => submit().click())
    expect(ack.mock.calls).toEqual([[1], [2]])
  })

  it('drops a stale preview and lets a new connection explicitly import the same destination', async () => {
    vi.mocked(providersApi.create).mockRejectedValueOnce(new Error('lost'))
    await open(link(1, 'one'))
    await act(async () => submit().click())
    expect(choice('one')).toBeDisabled()
    act(() => endConnection())
    expect(screen.queryByRole('dialog')).toBeNull()
    await deliver(link(2, 'one'))
    expect(choice('one')).toBeEnabled()
    expect(providersApi.create).toHaveBeenCalledOnce()
    await act(async () => submit().click())
    expect(providersApi.create).toHaveBeenCalledTimes(2)
    expect(ack).toHaveBeenCalledExactlyOnceWith(2)
  })

  it('keeps accepted targets disabled through a failed list refresh and a read-only retry', async () => {
    vi.mocked(providersApi.list).mockRejectedValueOnce(new Error('unavailable'))
    const writes = vi.mocked(providersApi.create)
    writes.mockImplementationOnce(async input => saved(input))
      .mockRejectedValueOnce(new ApiError(403, 'refused'))
    await open(link(1, 'accepted', 'retry'))
    await act(async () => submit().click())
    expect(submit()).toBeDisabled()
    await act(async () => screen.getByRole('button', { name: 'Retry' }).click())
    expect(choice('accepted')).toBeDisabled()
    expect(choice('retry')).toBeEnabled()
    await act(async () => submit().click())
    expect(writes.mock.calls.map(([input]) => input.name)).toEqual(['accepted', 'retry', 'retry'])
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('discards an expired link or a shared credential for multiple targets before the preview', async () => {
    const expired = link(1, 'expired')
    expired.config.timestamp -= 31 * 86_400_000
    take.mockResolvedValue(expired)
    await act(async () => { render(<DeepLinkConfigImport />) })
    await deliver({ ...link(2, 'one', 'two'), apiKey: 'fixture-key' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(ack.mock.calls).toEqual([[1], [2]])
    expect(providersApi.create).not.toHaveBeenCalled()
  })

  it('does not send the tail to another connection or replay the accepted prefix after remount', async () => {
    const pending = Promise.withResolvers<void>()
    vi.mocked(providersApi.create).mockImplementationOnce(async input => {
      await pending.promise
      return saved(input)
    })
    const delivery = link(1, 'first', 'tail')
    const view = await open(delivery)
    fireEvent.click(submit())
    view.unmount()
    await open(structuredClone(delivery))
    expect(choice('first')).toBeDisabled()
    await act(async () => pending.resolve())
    expect(choice('first')).toBeDisabled()
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(ack).not.toHaveBeenCalled()
    const next = Promise.withResolvers<void>()
    vi.mocked(providersApi.create).mockImplementationOnce(async input => {
      await next.promise
      return saved(input)
    })
    await deliver(link(2, 'other', 'new-tail'))
    const reads = vi.mocked(providersApi.list).mock.calls.length
    fireEvent.click(submit())
    await act(async () => {
      endConnection()
      endConnection()
      next.resolve()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(vi.mocked(providersApi.create).mock.calls.map(([input]) => input.name)).toEqual(['first', 'other'])
    expect(providersApi.list).toHaveBeenCalledTimes(reads)
    expect(toast).not.toHaveBeenCalled()
  })
})

describe('deep link delivery', () => {
  it('keeps the cold-start link through remount and acknowledges only the live dialog', async () => {
    const ready = Promise.withResolvers<void>()
    vi.spyOn(desktopRuntime, 'whenDesktopServerReady').mockReturnValue(ready.promise)
    window.desktopHost = { ...window.desktopHost!, isDesktop: true }
    take.mockResolvedValue(link(1, 'startup'))
    const first = render(<DeepLinkConfigImport />)
    await act(async () => {})
    expect(take).not.toHaveBeenCalled()
    first.unmount()
    const second = render(<DeepLinkConfigImport />)
    await act(async () => ready.resolve())
    expect(screen.getByRole('dialog')).toHaveTextContent('startup')
    second.unmount()
    expect(unlisten).toHaveBeenCalledOnce()
    expect(ack).not.toHaveBeenCalled()
    await open(link(1, 'startup'))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
    expect(providersApi.create).not.toHaveBeenCalled()
  })

  it.each(['valid', 'invalid', 'failed'])('ignores a late %s take after a newer notification', async kind => {
    const old = Promise.withResolvers<Delivery>()
    take.mockReturnValueOnce(old.promise)
    await act(async () => { render(<DeepLinkConfigImport />) })
    await deliver(link(2, 'latest'))
    await act(async () => {
      if (kind === 'failed') old.reject(new Error('late'))
      else old.resolve(kind === 'valid' ? link(1, 'old') : { receipt: 1, invalid: true })
    })
    expect(screen.getByRole('dialog')).toHaveTextContent('latest')
    expect(ack).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
  })

  it('ignores an invalid take from a previous mount and disposes late subscriptions', async () => {
    const subscription = Promise.withResolvers<() => void>()
    vi.spyOn(window.desktopHost!.configImport, 'onPending').mockReturnValueOnce(subscription.promise)
    const first = render(<DeepLinkConfigImport />)
    first.unmount()
    await act(async () => subscription.resolve(unlisten))
    expect(unlisten).toHaveBeenCalledOnce()
    expect(take).not.toHaveBeenCalled()

    const old = Promise.withResolvers<Delivery>()
    take.mockReturnValueOnce(old.promise)
    const second = render(<DeepLinkConfigImport />)
    await act(async () => {})
    second.unmount()
    await open(link(2, 'latest'))
    await act(async () => old.resolve({ receipt: 1, invalid: true }))
    expect(ack).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveTextContent('latest')
  })

  it('blocks stale confirmation and dismissal while reading the replacement', async () => {
    await open(link(1, 'old'))
    const next = Promise.withResolvers<Delivery>()
    take.mockReturnValueOnce(next.promise)
    await act(async () => notify())
    fireEvent.click(submit())
    fireEvent.keyDown(document, { key: 'Escape' })
    await act(async () => next.resolve(link(2, 'latest')))
    expect(providersApi.create).not.toHaveBeenCalled()
    expect(ack).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveTextContent('latest')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(ack).toHaveBeenCalledExactlyOnceWith(2)
  })

  it('clears superseded previews for missing, rejected and invalid deliveries', async () => {
    await open(link(1, 'old'))
    await deliver(null)
    expect(screen.queryByRole('dialog')).toBeNull()
    await deliver(link(2, 'middle'))
    take.mockRejectedValueOnce(new Error('unavailable'))
    await act(async () => notify())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(ack).not.toHaveBeenCalled()
    await deliver(link(3, 'prior'))
    await deliver({ receipt: 4, invalid: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(ack).toHaveBeenCalledExactlyOnceWith(4)
    expect(toast).toHaveBeenLastCalledWith({ type: 'error', message: 'Invalid or expired link' })
    expect(providersApi.create).not.toHaveBeenCalled()
  })

  it('does not surface an old invalid-link acknowledgement over a newer dialog', async () => {
    const invalidAck = Promise.withResolvers<void>()
    ack.mockReturnValueOnce(invalidAck.promise)
    await open(link(1, 'old'))
    await deliver({ receipt: 2, invalid: true })
    await deliver(link(3, 'latest'))
    await act(async () => invalidAck.resolve())
    expect(toast).not.toHaveBeenCalled()
    expect(ack).toHaveBeenCalledExactlyOnceWith(2)
    expect(screen.getByRole('dialog')).toHaveTextContent('latest')
  })

  it('stops before the first write if a new delivery arrived during provider lookup', async () => {
    const read = Promise.withResolvers<Awaited<ReturnType<typeof providersApi.list>>>()
    useProviderStore.setState({ hasLoadedProviders: false })
    vi.mocked(providersApi.list).mockReturnValueOnce(read.promise)
    await open(link(1, 'old'))
    fireEvent.click(submit())
    await deliver(link(2, 'latest'))
    await act(async () => read.resolve({ providers: [], activeId: null }))
    expect(providersApi.create).not.toHaveBeenCalled()
    expect(ack).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveTextContent('latest')
  })

  it.each(['resolved', 'rejected'])('isolates a late %s write even when the original link arrives again', async outcome => {
    const accepted = Promise.withResolvers<void>()
    vi.mocked(providersApi.create).mockImplementationOnce(async input => {
      await accepted.promise
      return saved(input)
    })
    await open(link(1, 'one', 'two'))
    fireEvent.click(submit())
    await deliver(link(2, 'other'))
    await deliver(link(3, 'one', 'two'))
    await act(async () => {
      if (outcome === 'resolved') accepted.resolve()
      else accepted.reject(new Error('late'))
    })
    expect(providersApi.create).toHaveBeenCalledTimes(1)
    expect(ack).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveTextContent('one')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(ack).toHaveBeenCalledExactlyOnceWith(3)
  })

  it('keeps a single in-flight import for a repeated receipt and locale change', async () => {
    const accepted = Promise.withResolvers<void>()
    vi.mocked(providersApi.create).mockImplementationOnce(async input => {
      await accepted.promise
      return saved(input)
    })
    await open(link(1, 'one'))
    const button = submit()
    await act(async () => {
      button.click()
      button.click()
    })
    await deliver(link(1, 'one'))
    expect(screen.getByRole('button', { name: 'Importing...' })).toBeDisabled()
    await act(async () => useSettingsStore.setState({ locale: 'zh' }))
    expect(take).toHaveBeenCalledTimes(2)
    await act(async () => accepted.resolve())
    expect(providersApi.create).toHaveBeenCalledTimes(1)
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
    expect(toast).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('finishes a submitted import once if the same receipt is still being read when the write settles', async () => {
    const accepted = Promise.withResolvers<void>()
    const reading = Promise.withResolvers<Delivery>()
    vi.mocked(providersApi.create).mockImplementationOnce(async input => {
      await accepted.promise
      return saved(input)
    })
    await open(link(1, 'same'))
    fireEvent.click(submit())
    take.mockReturnValueOnce(reading.promise)
    await act(async () => notify())
    await act(async () => accepted.resolve())
    expect(ack).not.toHaveBeenCalled()
    await deliver(link(1, 'same'))
    expect(providersApi.create).toHaveBeenCalledOnce()
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => reading.resolve(link(1, 'same')))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('allows retry of the current failure and never reopens an acknowledged receipt', async () => {
    vi.mocked(providersApi.create).mockRejectedValueOnce(new ApiError(400, 'fixture'))
    await open(link(1, 'retry'))
    await act(async () => submit().click())
    expect(toast).toHaveBeenCalledExactlyOnceWith({ type: 'error', message: 'Failed to import configuration' })
    expect(ack).not.toHaveBeenCalled()
    await act(async () => submit().click())
    await deliver(link(1, 'retry'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(ack).toHaveBeenCalledExactlyOnceWith(1)
    expect(providersApi.create).toHaveBeenCalledTimes(2)
  })

  it('keeps the legacy no-argument contract and handles a failed acknowledgement without replaying', async () => {
    const legacy = link(1, 'legacy')
    const host = window.desktopHost!.configImport
    const legacyTake = vi.fn(async () => ({ config: legacy.config }))
    window.desktopHost = { ...browserHost, configImport: { take: legacyTake, ack, onPending: host.onPending } }
    ack.mockRejectedValueOnce(new Error('unavailable'))
    render(<DeepLinkConfigImport />)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await act(async () => {})
    expect(legacyTake).toHaveBeenCalledExactlyOnceWith()
    expect(ack).toHaveBeenCalledExactlyOnceWith()
    expect(providersApi.create).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

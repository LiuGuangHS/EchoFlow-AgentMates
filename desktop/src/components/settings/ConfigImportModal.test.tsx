import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
      version: 1, source: 'fixture', timestamp: 1700000000000,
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

beforeEach(() => {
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
  useProviderStore.setState({ providers: [], hasLoadedProviders: true })
  vi.spyOn(providersApi, 'create').mockImplementation(async input => saved(input))
  vi.spyOn(providersApi, 'list').mockResolvedValue({ providers: [], activeId: null })
})

afterEach(() => {
  cleanup()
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
    vi.mocked(providersApi.create).mockRejectedValueOnce(new Error('fixture'))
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

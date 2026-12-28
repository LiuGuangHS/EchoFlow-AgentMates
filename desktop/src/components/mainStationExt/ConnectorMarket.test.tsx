import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { mainStationExtApi, type ConnectorDetail, type ConnectorInstallResult } from '@/api/mainStationExt'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import { ConnectorMarket } from './ConnectorMarket'

vi.mock('@/api/mainStationExt', () => ({
  mainStationExtApi: { listConnectors: vi.fn(), getConnector: vi.fn(), installConnector: vi.fn() },
}))

const api = vi.mocked(mainStationExtApi)
const addToast = vi.fn()
const success = (mcpName: string): ConnectorInstallResult => ({ ok: true, mcpName, scope: 'user', warnings: [] })
const items = [
  { slug: 'github', name: 'GitHub', nameEn: 'GitHub', description: 'Code', descriptionEn: 'Code' },
  { slug: 'notion', name: 'Notion', nameEn: 'Notion', description: 'Docs', descriptionEn: 'Docs' },
]

function detail(slug: string, authMode: ConnectorDetail['authMode']): ConnectorDetail {
  return {
    ...items.find(item => item.slug === slug)!,
    mcpName: slug, transport: 'http', authMode,
    requiresOAuth: authMode === 'oauth', requiresToken: authMode === 'token',
    previewConfig: {}, warnings: [],
  }
}

function installButton(slug: string) {
  return within(screen.getByText(slug).parentElement!).getByRole('button', { name: 'Install' })
}

async function openMarket() {
  const view = render(<ConnectorMarket />)
  await screen.findByRole('heading', { name: 'GitHub' })
  return view
}

beforeEach(() => {
  vi.resetAllMocks()
  useSettingsStore.setState({ locale: 'en' })
  useUIStore.setState({ addToast })
  api.listConnectors.mockResolvedValue({ items, stale: false })
  api.getConnector.mockImplementation(async slug => detail(slug, slug === 'github' ? 'none' : 'token'))
  api.installConnector.mockImplementation(async slug => success(slug))
})

afterEach(() => {
  cleanup()
  useSettingsStore.setState(useSettingsStore.getInitialState(), true)
  useUIStore.setState(useUIStore.getInitialState(), true)
})

describe('ConnectorMarket selection', () => {
  it('installs a direct target once when its card is clicked twice before details return', async () => {
    const first = Promise.withResolvers<ConnectorDetail>()
    api.getConnector.mockReturnValueOnce(first.promise)
    await openMarket()
    const install = installButton('github')
    fireEvent.click(install)
    fireEvent.click(install)
    await waitFor(() => expect(addToast).toHaveBeenCalledTimes(1))
    await act(async () => first.resolve(detail('github', 'none')))
    expect(api.installConnector).toHaveBeenCalledExactlyOnceWith('github', {})
  })

  it.each(['github', 'notion'])('only submits the selected token when %s details arrive first', async first => {
    const github = Promise.withResolvers<ConnectorDetail>()
    const notion = Promise.withResolvers<ConnectorDetail>()
    api.getConnector.mockReturnValueOnce(github.promise).mockReturnValueOnce(notion.promise)
    await openMarket()
    fireEvent.click(installButton('github'))
    fireEvent.click(installButton('notion'))
    expect(api.getConnector.mock.calls).toEqual([['github'], ['notion']])

    if (first === 'github') await act(async () => github.resolve(detail('github', 'none')))
    await act(async () => notion.resolve(detail('notion', 'token')))
    const input = screen.getByLabelText('Access token')
    fireEvent.change(input, { target: { value: ' fake-notion ' } })
    if (first === 'notion') await act(async () => github.resolve(detail('github', 'none')))

    expect(api.installConnector).not.toHaveBeenCalled()
    expect(input).toHaveValue(' fake-notion ')
    fireEvent.click(screen.getByRole('button', { name: 'Install connector' }))
    expect(api.installConnector).toHaveBeenCalledExactlyOnceWith('notion', { tokenValue: 'fake-notion' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it.each(['token', 'oauth', 'error'] as const)('ignores a late %s response while the new form is open', async response => {
    const old = Promise.withResolvers<ConnectorDetail>()
    api.getConnector.mockReturnValueOnce(old.promise)
    await openMarket()
    fireEvent.click(installButton('github'))
    fireEvent.click(installButton('notion'))
    const input = await screen.findByLabelText('Access token')
    fireEvent.change(input, { target: { value: 'fake-notion' } })
    await act(async () => {
      if (response === 'error') old.reject(new Error('offline'))
      else old.resolve(detail('github', response))
    })
    expect(screen.getByRole('dialog', { name: 'Enter token for Notion' })).toBeInTheDocument()
    expect(input).toHaveValue('fake-notion')
    expect(addToast).not.toHaveBeenCalled()
    expect(api.installConnector).not.toHaveBeenCalled()
  })

  it('distinguishes A → B → A and keeps the cancelled selection closed', async () => {
    const old = Promise.withResolvers<ConnectorDetail>()
    const middle = Promise.withResolvers<ConnectorDetail>()
    api.getConnector.mockReturnValueOnce(old.promise).mockReturnValueOnce(middle.promise)
    await openMarket()
    fireEvent.click(installButton('notion'))
    fireEvent.click(installButton('github'))
    fireEvent.click(installButton('notion'))
    const cancel = await screen.findByRole('button', { name: 'Cancel' })
    await act(async () => old.resolve(detail('notion', 'none')))
    expect(api.installConnector).not.toHaveBeenCalled()
    fireEvent.click(cancel)
    await act(async () => middle.resolve(detail('github', 'token')))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.installConnector).not.toHaveBeenCalled()
  })

  it('rejects details for a different target and allows retrying the selected connector', async () => {
    api.getConnector.mockResolvedValueOnce(detail('github', 'none'))
    await openMarket()
    fireEvent.click(installButton('notion'))
    await waitFor(() => expect(addToast).toHaveBeenCalledWith({ type: 'error', message: 'Could not load connector details.' }))
    expect(api.installConnector).not.toHaveBeenCalled()
    fireEvent.click(installButton('notion'))
    expect(await screen.findByRole('dialog', { name: 'Enter token for Notion' })).toBeInTheDocument()
  })

  it('discards a direct install detail after leaving the market', async () => {
    const pending = Promise.withResolvers<ConnectorDetail>()
    api.getConnector.mockReturnValueOnce(pending.promise)
    const view = await openMarket()
    fireEvent.click(installButton('github'))
    view.unmount()
    await act(async () => pending.resolve(detail('github', 'none')))
    expect(api.installConnector).not.toHaveBeenCalled()
    expect(addToast).not.toHaveBeenCalled()
  })
})

describe('ConnectorMarket install receipts', () => {
  async function startDirectInstall() {
    const pending = Promise.withResolvers<ConnectorInstallResult>()
    api.installConnector.mockReturnValueOnce(pending.promise)
    await openMarket()
    fireEvent.click(installButton('github'))
    await waitFor(() => expect(api.installConnector).toHaveBeenCalledExactlyOnceWith('github', {}))
    return pending
  }

  async function enterToken(value = 'fake-notion') {
    fireEvent.click(installButton('notion'))
    const input = await screen.findByLabelText('Access token')
    fireEvent.change(input, { target: { value } })
    return input
  }

  it.each(['success', 'failure'])('reports the original %s without changing the new form', async outcome => {
    const github = await startDirectInstall()
    const input = await enterToken()
    await act(async () => {
      if (outcome === 'success') github.resolve(success('github-mcp'))
      else github.reject(new ApiError(409, { error: 'CONNECTOR_MCP_CONFLICT' }))
    })
    expect(screen.getByRole('dialog', { name: 'Enter token for Notion' })).toContainElement(input)
    expect(input).toHaveValue('fake-notion')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(addToast).toHaveBeenCalledExactlyOnceWith({
      type: outcome === 'success' ? 'success' : 'error',
      message: expect.stringMatching(/github/i),
    })
    expect(api.installConnector).toHaveBeenCalledExactlyOnceWith('github', {})
  })

  it('can cancel and reopen a clean form during an unrelated install', async () => {
    const github = await startDirectInstall()
    const input = await enterToken()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => github.resolve(success('github')))
    fireEvent.click(installButton('notion'))
    expect(await screen.findByLabelText('Access token')).toHaveValue('')
    expect(api.installConnector).toHaveBeenCalledExactlyOnceWith('github', {})
  })

  it('keeps the second submit locked when the first finishes and allows retry after conflict', async () => {
    const github = await startDirectInstall()
    const notion = Promise.withResolvers<ConnectorInstallResult>()
    api.installConnector.mockReturnValueOnce(notion.promise)
    const input = await enterToken(' fake-notion ')
    const submit = screen.getByRole('button', { name: 'Install connector' })
    expect(input).toBeEnabled()
    fireEvent.click(submit)
    expect.soft(input).toBeDisabled()
    await act(async () => github.resolve(success('github')))
    expect(api.installConnector.mock.calls).toEqual([['github', {}], ['notion', { tokenValue: 'fake-notion' }]])
    expect.soft(input).toBeDisabled()
    expect(submit).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(installButton('notion')).toBeDisabled()
    expect(installButton('github')).toBeEnabled()
    await act(async () => notion.reject(new ApiError(409, { error: 'CONNECTOR_MCP_CONFLICT' })))
    expect(screen.getByText(/already exists/)).toBeInTheDocument()
    expect(input).toHaveValue(' fake-notion ')
    expect(input).toBeEnabled()
    expect(submit).toBeEnabled()
    fireEvent.change(input, { target: { value: 'fake-retry' } })
    expect(input).toHaveValue('fake-retry')
    expect(api.installConnector).toHaveBeenCalledTimes(2)

    const retry = Promise.withResolvers<ConnectorInstallResult>()
    api.installConnector.mockReturnValueOnce(retry.promise)
    fireEvent.click(submit)
    expect.soft(input).toBeDisabled()
    expect.soft(submit).toBeDisabled()
    await act(async () => retry.resolve(success('notion')))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.installConnector).toHaveBeenCalledTimes(3)
    expect(api.installConnector).toHaveBeenLastCalledWith('notion', { tokenValue: 'fake-retry' })
  })

  it('blocks duplicate confirmation in one event batch', async () => {
    await openMarket()
    await enterToken()
    const submit = screen.getByRole('button', { name: 'Install connector' })
    await act(async () => {
      submit.click()
      submit.click()
    })
    expect(api.installConnector).toHaveBeenCalledExactlyOnceWith('notion', { tokenValue: 'fake-notion' })
    expect(addToast).toHaveBeenCalledTimes(1)
  })

  it('keeps a submitted target busy across remounts and reports its failure outside the old dialog', async () => {
    const pending = Promise.withResolvers<ConnectorInstallResult>()
    api.installConnector.mockReturnValueOnce(pending.promise)
    const view = await openMarket()
    await enterToken()
    fireEvent.click(screen.getByRole('button', { name: 'Install connector' }))
    view.unmount()
    await openMarket()
    expect(installButton('notion')).toBeDisabled()
    await act(async () => pending.reject(new Error('offline')))
    expect(installButton('notion')).toBeEnabled()
    expect(addToast).toHaveBeenCalledExactlyOnceWith({ type: 'error', message: expect.stringMatching(/notion.*offline/i) })
    expect(api.installConnector).toHaveBeenCalledTimes(1)
  })
})

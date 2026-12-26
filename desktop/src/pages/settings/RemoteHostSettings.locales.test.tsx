import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { en } from '@/i18n/locales/en'
import { zh } from '@/i18n/locales/zh'
import { zh as zhTW } from '@/i18n/locales/zh-TW'
import { jp } from '@/i18n/locales/jp'
import { kr } from '@/i18n/locales/kr'
import { browserHost } from '@/lib/desktopHost/browserHost'
import type { RemoteConnection, RemoteHostRequest, RemoteHostResult } from '@/lib/desktopHost/remoteHosts'
import { useSettingsStore } from '@/stores/settingsStore'
import { RemoteHostSettings } from './RemoteHostSettings'

const dictionaries = { en, zh, 'zh-TW': zhTW, jp, kr }
const initialLocale = useSettingsStore.getState().locale

afterEach(() => {
  cleanup()
  useSettingsStore.setState({ locale: initialLocale })
  delete window.desktopHost
})

it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('renders the restricted IM workflow in %s', async locale => {
  useSettingsStore.setState({ locale })
  const labels = dictionaries[locale]
  const connection: RemoteConnection = {
    generation: 1, revision: 1, activeId: 'host',
    profiles: [{ id: 'host', name: 'Fixture', baseUrl: 'https://fixture.test', hostId: 'host', expiresAt: null }],
    hello: {
      protocol: 1, hostId: 'host', deviceId: 'fixture', version: '1', platform: 'linux', directory: '/fixture',
      expiresAt: Date.now() + 60000,
      capabilities: {
        projects: false, git: false, browser: false, login: false, extensions: false, settings: false,
        localRuntimeControl: false, im: true, imControl: true, imSelection: true, imReconnect: true,
      },
      diagnostics: { headless: true, systemBrowser: false, chineseFonts: 'available' },
    },
  }
  let change!: (next: RemoteConnection) => void
  const request = vi.fn(async (_input: RemoteHostRequest): Promise<RemoteHostResult> => ({ connection }))
  window.desktopHost = {
    ...browserHost, isDesktop: true, kind: 'electron',
    remoteHosts: { request, onChange: async handler => { change = handler; return () => {} } },
  }
  render(<RemoteHostSettings />)
  expect(await screen.findByText(labels['remoteHost.loadIm'])).toBeVisible()
  const status = screen.getByRole('button', { name: labels['trace.status'] })
  const apply = screen.getByRole('button', { name: labels['remoteHost.selectIm'] })
  request.mockResolvedValueOnce({ connection, running: [], configured: [] })
  fireEvent.click(status)
  expect(await screen.findByText(labels['remoteHost.noIm'])).toBeVisible()
  expect(apply).toBeDisabled()
  request.mockResolvedValueOnce({ connection, running: ['wechat'], configured: ['wechat', 'slack'] })
  fireEvent.click(status)
  expect(await screen.findByText(labels['remoteHost.selectImHint'])).toBeVisible()
  const reconnect = labels['remoteHost.reconnectOne']
  expect(reconnect).toContain('{platform}')
  expect(screen.getByRole('button', { name: reconnect.replace('{platform}', 'wechat') })).toBeEnabled()
  expect(apply).toBeDisabled()
  const slack = screen.getByRole('checkbox', { name: 'slack' })
  fireEvent.click(slack)
  expect(apply).toBeEnabled()
  fireEvent.click(apply)
  await waitFor(() => expect(slack).not.toBeChecked())
  expect(request).toHaveBeenLastCalledWith({ action: 'selectIm', id: 'host', generation: 1, platforms: ['slack'] })
  const hello = connection.hello!
  act(() => change({ ...connection, revision: 2, hello: { ...hello, capabilities: { ...hello.capabilities, im: false } } }))
  expect(apply).not.toBeInTheDocument()
  expect(slack).not.toBeInTheDocument()
})

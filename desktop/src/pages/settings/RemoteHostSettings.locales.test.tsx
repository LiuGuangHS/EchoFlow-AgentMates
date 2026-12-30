import '@testing-library/jest-dom'
import { Profiler } from 'react'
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

function setup(locale: keyof typeof dictionaries, onCommit?: () => void) {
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
  const settings = <RemoteHostSettings />
  render(onCommit ? <Profiler id="remote-host" onRender={onCommit}>{settings}</Profiler> : settings)
  return { request, connection, labels, change: (next: RemoteConnection) => change(next) }
}

it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('explains a rejected host address in %s', async locale => {
  const { connection, labels, change } = setup(locale)
  await screen.findByText(labels['remoteHost.pairHint'])
  act(() => change({ ...connection, generation: 2, hello: undefined, error: 'originRejected' }))
  expect(screen.getByRole('alert')).toHaveTextContent(labels['remoteHost.originRejected'])
  expect(screen.getByLabelText(labels['remoteHost.pairLink'])).toBeEnabled()
})

it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('renders the restricted IM workflow in %s', async locale => {
  const { request, connection, labels, change } = setup(locale)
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

it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('renders pairing guidance, partial results and both skill actions in %s', async locale => {
  const { request, connection, labels, change } = setup(locale)
  await screen.findByText(labels['remoteHost.pairHint'])
  const hello = connection.hello!
  const granted = { ...connection, revision: 2, hello: {
    ...hello, capabilities: { ...hello.capabilities, settings: true, extensions: true },
  } }
  act(() => change(granted))
  request.mockResolvedValueOnce({
    connection: granted,
    choices: [
      { kind: 'settings', name: 'preferences', id: 'settings', status: 'matched' },
      { kind: 'provider', name: 'Unknown', id: 'unknown', status: 'unknown', sameName: true },
      { kind: 'skill', name: 'Skipped', id: 'skipped', status: 'skipped' },
    ],
    skills: [{ name: 'Update', id: 'update', status: 'ready', rollback: true }],
  })
  fireEvent.click(screen.getByRole('button', { name: labels['common.select'] }))
  expect(await screen.findByText(labels['remoteHost.syncReview'])).toBeVisible()
  for (const key of ['remoteHost.syncMatched', 'remoteHost.syncUnknown', 'remoteHost.syncConflict', 'remoteHost.syncSkipped'] as const) {
    expect(screen.getByText(labels[key])).toBeVisible()
  }
  expect(screen.getByRole('button', { name: labels['remoteHost.skillRollback'] })).toBeEnabled()
  const upload = screen.getByRole('button', { name: labels['remoteHost.skillUpload'] })
  expect(upload).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Update' }))
  expect(upload).toBeEnabled()
})

it.each(['en', 'zh', 'zh-TW', 'jp', 'kr'] as const)('desktop sync gives source-specific manual install instructions on older hosts in %s', async locale => {
  const { request, connection, labels, change } = setup(locale)
  await screen.findByText(labels['remoteHost.pairHint'])
  const hello = connection.hello!
  const granted = { ...connection, revision: 2, hello: {
    ...hello, capabilities: { ...hello.capabilities, settings: true, extensions: true },
  } }
  act(() => change(granted))
  const sources = [
    { source: 'clawhub', skill: 'alice/pin', version: '2.1.0' },
    { source: 'skillhub', skill: 'guide', version: '1.4.2' },
  ] as const
  const choices = sources.map(manualInstall => ({
    kind: 'skill', name: manualInstall.skill.split('/').pop()!, id: manualInstall.source, status: 'unsupported', manualInstall,
  } as const))
  request.mockResolvedValueOnce({ connection: granted, choices })
  fireEvent.click(screen.getByRole('button', { name: labels['common.select'] }))
  await screen.findByText('pin')
  const template = labels['remoteHost.skillVersionManual']
  for (const field of ['{source}', '{skill}', '{version}']) expect(template).toContain(field)
  for (const { source, skill, version } of sources) {
    const guidance = template.replace('{source}', labels[`market.source.${source}`])
      .replace('{skill}', skill).replace('{version}', version)
    expect(screen.getByText(guidance)).toBeVisible()
  }
  expect(screen.queryByRole('checkbox')).toBeNull()
  expect(screen.queryByRole('button', { name: labels['remoteHost.sync'] })).toBeNull()
})

it('keeps the IM status requested as soon as the host form appears', async () => {
  let clicked = false
  // Click in the first form commit, before passive effects, regardless of scheduler timing.
  const { request, connection, labels } = setup('en', () => {
    if (clicked) return
    const status = screen.queryByRole('button', { name: en['trace.status'] })
    if (!status) return
    clicked = true
    status.click()
  })
  request.mockImplementation(async ({ action }) => action === 'im'
    ? { connection, running: [], configured: [] }
    : { connection })

  expect(await screen.findByText(labels['remoteHost.noIm'])).toBeVisible()
  expect(request.mock.calls.map(([input]) => input.action)).toEqual(['status', 'im'])
})

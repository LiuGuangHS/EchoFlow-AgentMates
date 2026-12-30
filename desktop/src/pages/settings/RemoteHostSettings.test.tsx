import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '@/api/client'
import { publicAccessApi } from '@/api/publicAccess'
import { browserHost } from '@/lib/desktopHost/browserHost'
import type { RemoteConnection, RemoteHostRequest, RemoteHostResult } from '@/lib/desktopHost/remoteHosts'
import { RemoteHostSettings } from './RemoteHostSettings'

vi.mock('@/i18n', () => ({
  useTranslation: () => (key: string, params?: { platform?: string }) => params?.platform ? key + ' ' + params.platform : key,
}))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  delete window.desktopHost
})

function setup(local = false) {
  let changed: (next: RemoteConnection) => void = () => {}
  const connection: RemoteConnection = {
    generation: 7, revision: 1, activeId: local ? 'local' : 'a',
    profiles: [{ id: 'a', hostId: 'host-a', name: 'Alpha', baseUrl: 'https://a.test', expiresAt: null, sessionOnly: true }],
    hello: local ? undefined : {
      protocol: 1, hostId: 'host-a', deviceId: 'fixture', version: '0.9.0', platform: 'linux', directory: '/srv/one', expiresAt: Date.now() + 60000,
      capabilities: { projects: true, git: true, browser: true, login: true, extensions: false, im: true, settings: true, localRuntimeControl: false },
      diagnostics: { headless: true, systemBrowser: false, chineseFonts: 'missing' },
    },
  }
  const request = vi.fn(async (input: RemoteHostRequest): Promise<RemoteHostResult> => {
    if (input.action === 'pair') return { connection, pairing: 'pending' }
    if (input.action === 'preview') return { connection, choices: [
      { kind: 'provider', id: 'key', name: 'Test', status: 'ready' },
      { kind: 'mcp', id: 'mcp', name: 'Local helper', status: 'unsupported' },
    ] }
    if (input.action === 'apply') return { connection, choices: [{ kind: 'provider', id: 'key', name: 'Test', status: 'added' }] }
    return { connection }
  })
  window.desktopHost = {
    ...browserHost, isDesktop: true, kind: 'electron',
    remoteHosts: { request, onChange: async handler => { changed = handler; return () => {} } },
    publicAccess: { ...browserHost.publicAccess, getStatus: vi.fn().mockResolvedValue({ state: 'failed', diagnostic: 'edge-tls' }) },
  }
  return { request, connection, change: (next: RemoteConnection) => changed(next) }
}

it('only mounts the sharing controls on explicit local request', async () => {
  const { connection, change } = setup(true)
  vi.spyOn(api, 'get').mockResolvedValue({ devices: [] })
  vi.spyOn(publicAccessApi, 'get').mockResolvedValue({ devices: [], pending: [], enabled: false, port: null, publicUrl: null })
  render(<RemoteHostSettings />)
  const share = await screen.findByRole('button', { name: 'remoteHost.shareThisMachine' })
  expect(share).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(share)
  expect(await screen.findByRole('button', { name: 'publicAccess.enable' })).toBeVisible()
  fireEvent.click(share)
  expect(screen.queryByRole('button', { name: 'publicAccess.enable' })).toBeNull()
  act(() => change({ ...connection, activeId: 'a', generation: 8, revision: 2 }))
  expect(screen.queryByRole('button', { name: 'remoteHost.shareThisMachine' })).toBeNull()
})

it('starts with no IM selection and never sends a blanket restart', async () => {
  const { connection, request, change } = setup()
  Object.assign(connection.hello!.capabilities, { imControl: true, imSelection: true })
  render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  for (const name of ['remoteHost.startIm', 'remoteHost.restartIm']) expect(screen.queryByRole('button', { name })).toBeNull()
  request.mockResolvedValueOnce({ connection, running: ['wechat'], configured: ['wechat', 'slack'] })
  fireEvent.click(screen.getByRole('button', { name: 'trace.status' }))
  const channel = await screen.findByRole('checkbox', { name: 'slack' })
  expect(screen.queryByRole('button', { name: /remoteHost.reconnectOne/ })).toBeNull()
  const apply = screen.getByRole('button', { name: 'remoteHost.selectIm' })
  expect(apply).toBeDisabled()
  fireEvent.click(channel)
  request.mockResolvedValueOnce({ connection, running: [], states: { slack: 'connecting' } })
  fireEvent.click(apply)
  await waitFor(() => expect(channel).not.toBeChecked())
  expect(request).toHaveBeenLastCalledWith({ action: 'selectIm', generation: 7, id: 'a', platforms: ['slack'] })
  act(() => change({ ...connection, revision: 2, hello: { ...connection.hello!, capabilities: { ...connection.hello!.capabilities, im: false } } }))
  expect(screen.queryByRole('checkbox', { name: 'slack' })).toBeNull()
})

it('reconnects one configured platform independently of the selection and shows the reported state', async () => {
  const { connection, request } = setup()
  Object.assign(connection.hello!.capabilities, { imControl: true, imSelection: true, imReconnect: true })
  render(<RemoteHostSettings />)
  const status = await screen.findByRole('button', { name: 'trace.status' })
  expect(screen.queryByRole('button', { name: /remoteHost.reconnectOne/ })).toBeNull()
  request.mockResolvedValueOnce({
    connection, running: ['slack'], configured: ['wechat', 'slack'], states: { wechat: 'expired', slack: 'online' },
  })
  fireEvent.click(status)
  const reconnect = await screen.findByRole('button', { name: 'remoteHost.reconnectOne wechat' })
  const slack = screen.getByRole('checkbox', { name: 'slack' })
  fireEvent.click(slack)
  let finish!: (reply: RemoteHostResult) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(reconnect)
  expect(request).toHaveBeenLastCalledWith({ action: 'reconnectIm', generation: 7, id: 'a', platform: 'wechat' })
  expect(reconnect).toBeDisabled()
  expect(status).toBeDisabled()
  expect(screen.getByRole('button', { name: 'remoteHost.selectIm' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'remoteHost.reconnectOne slack' })).toBeDisabled()
  await act(async () => finish({ connection, running: ['slack'], states: { wechat: 'connecting', slack: 'online' } }))
  expect(screen.getByText(/wechat: remoteHost.im.connecting/)).toHaveTextContent('slack: remoteHost.im.online')
  expect(slack).toBeChecked()
  request.mockResolvedValueOnce({
    connection, running: ['slack'], states: { wechat: 'expired', slack: 'online' }, configured: ['wechat', 'slack'],
  })
  fireEvent.click(status)
  expect(await screen.findByText(/wechat: remoteHost.im.expired/)).toBeVisible()
  expect(reconnect).toBeEnabled()
  request.mockResolvedValueOnce({
    connection, running: ['slack'], states: { wechat: 'offline', slack: 'online' },
    imUnconfirmed: 'wechat', imBusy: true, configured: ['wechat', 'slack'],
  })
  fireEvent.click(reconnect)
  expect(await screen.findByRole('alert')).toHaveTextContent('remoteHost.reconnectOne wechat · session.activity.status.unknown')
  expect(screen.getByText(/wechat: remoteHost.im.offline/)).toBeVisible()
  expect(reconnect).toBeDisabled()
  expect(status).toBeEnabled()
  request.mockResolvedValueOnce({ connection, error: 'offline' })
  fireEvent.click(status)
  await waitFor(() => expect(screen.queryByText(/wechat: remoteHost.im.offline/)).toBeNull())
  expect(screen.queryByRole('button', { name: /remoteHost.reconnectOne/ })).toBeNull()
})

it('reads back a connecting worker without repeating reconnect or clearing the group selection', async () => {
  const { connection, request } = setup()
  Object.assign(connection.hello!.capabilities, { imControl: true, imSelection: true, imReconnect: true })
  render(<RemoteHostSettings />)
  const status = await screen.findByRole('button', { name: 'trace.status' })
  const configured = ['wechat', 'slack'] as const
  request.mockResolvedValueOnce({ connection, running: [], states: {}, configured: [...configured] })
  fireEvent.click(status)
  const reconnect = await screen.findByRole('button', { name: 'remoteHost.reconnectOne wechat' })
  const slack = screen.getByRole('checkbox', { name: 'slack' })
  fireEvent.click(slack)
  request.mockResolvedValueOnce({ connection, running: [], states: { wechat: 'connecting' } })
  request.mockResolvedValueOnce({ connection, running: ['wechat'], states: { wechat: 'online' }, configured: [...configured] })
  fireEvent.click(reconnect)
  expect(await screen.findByText(/wechat: remoteHost.im.connecting/)).toBeVisible()
  expect(reconnect).toBeDisabled()
  expect(status).toBeEnabled()
  expect(await screen.findByText(/wechat: remoteHost.im.online/, {}, { timeout: 2500 })).toBeVisible()
  expect(reconnect).toBeEnabled()
  expect(slack).toBeChecked()
  expect(request.mock.calls.map(([input]) => input.action)).toEqual(['status', 'im', 'reconnectIm', 'im'])
})

it('discards a response from an earlier grant even when the bridge returns the latest connection', async () => {
  const { connection, request, change } = setup()
  Object.assign(connection.hello!.capabilities, { imControl: true, imReconnect: true })
  render(<RemoteHostSettings />)
  const status = await screen.findByRole('button', { name: 'trace.status' })
  request.mockResolvedValueOnce({ connection, running: [], states: {}, configured: ['wechat'] })
  fireEvent.click(status)
  const reconnect = await screen.findByRole('button', { name: 'remoteHost.reconnectOne wechat' })
  let finish!: (reply: RemoteHostResult) => void
  request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(reconnect)
  const hello = connection.hello!
  act(() => change({ ...connection, revision: 2, hello: { ...hello, capabilities: { ...hello.capabilities, imReconnect: false } } }))
  const restored = { ...connection, revision: 3 }
  act(() => change(restored))
  await act(async () => finish({ connection: restored, running: ['wechat'], states: { wechat: 'online' }, configured: ['wechat'] }))
  expect(screen.queryByText(/wechat: remoteHost.im.online/)).toBeNull()
  expect(screen.queryByRole('button', { name: /remoteHost.reconnectOne/ })).toBeNull()
  expect(status).toBeEnabled()
})

it('controls standalone channels only with the dedicated capability', async () => {
  const { connection, request, change } = setup()
  render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  expect(screen.queryByRole('button', { name: 'remoteHost.stopIm' })).toBeNull()
  const granted = { ...connection, revision: 2, hello: {
    ...connection.hello!, capabilities: { ...connection.hello!.capabilities, imControl: true },
  } }
  act(() => change(granted))
  request.mockResolvedValueOnce({ connection: granted, running: [], states: { wechat: 'reconnecting' } })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.startIm' }))
  expect(await screen.findByText('wechat: remoteHost.im.reconnecting')).toBeVisible()
  request.mockResolvedValueOnce({ connection: granted, running: [], states: {} })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.stopIm' }))
  await waitFor(() => expect(screen.queryByText('wechat: remoteHost.im.reconnecting')).toBeNull())
  expect(request).toHaveBeenCalledWith({ action: 'stopIm', generation: 7, id: 'a' })
})

it('requires an MCP preflight before adding the selected configuration', async () => {
  const { connection, request } = setup()
  connection.hello!.capabilities.extensions = true
  render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  const choice = { id: 'mcp', name: 'Demo', status: 'idle', operation: 'preflight' } as const
  request.mockResolvedValueOnce({ connection, choices: [], mcpChoices: [choice] })
  fireEvent.click(screen.getByRole('button', { name: 'common.select' }))
  const preflight = await screen.findByRole('button', { name: 'remoteHost.mcpPreflight' })
  request.mockResolvedValueOnce({ connection, mcpChoice: { ...choice, status: 'ready', operation: 'apply' } })
  fireEvent.click(preflight)
  expect(request).toHaveBeenLastCalledWith({
    action: 'syncMcp', id: 'a', generation: 7, operation: 'preflight', candidate: 'mcp',
  })
  const add = await screen.findByRole('button', { name: 'common.add' })
  request.mockResolvedValueOnce({ connection, mcpChoice: { ...choice, status: 'added', operation: 'rollback' } })
  fireEvent.click(add)
  expect(await screen.findByRole('button', { name: 'remoteHost.mcpRollback' })).toBeEnabled()
})

it('requires a fresh confirmation for an added MCP after reconnect and drops it on capability loss', async () => {
  const { connection, change, request } = setup()
  Object.assign(connection.hello!.capabilities, { extensions: true, mcpAddRollback: true })
  render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  const review = async (active: RemoteConnection, id: string) => {
    const choice = { id, name: 'Demo', status: 'idle', operation: 'preflight' } as const
    request.mockResolvedValueOnce({ connection: active, choices: [], mcpChoices: [choice] })
    fireEvent.click(screen.getByRole('button', { name: 'common.select' }))
    const check = await screen.findByRole('button', { name: 'remoteHost.mcpPreflight' })
    request.mockResolvedValueOnce({ connection: active, mcpChoice: { ...choice, status: 'added', operation: 'rollback' } })
    fireEvent.click(check)
    fireEvent.click(await screen.findByRole('button', { name: 'remoteHost.mcpRollback' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('remoteHost.mcpRollbackHint')
    expect(request).toHaveBeenLastCalledWith({
      action: 'syncMcp', operation: 'preflight', candidate: id, id: active.activeId, generation: active.generation,
    })
  }
  await review(connection, 'old')
  const reconnected = { ...connection, generation: 8, revision: 2 }
  act(() => change(reconnected))
  expect(screen.queryByRole('dialog')).toBeNull()
  await review(reconnected, 'new')
  const restored = { id: 'new', name: 'Demo', status: 'restored', operation: 'preflight' } as const
  request.mockResolvedValueOnce({ connection: reconnected, mcpChoice: restored })
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'remoteHost.mcpRollback' }))
  expect(await screen.findByText('remoteHost.mcpRestored')).toBeVisible()
  expect(request).toHaveBeenLastCalledWith({
    action: 'syncMcp', operation: 'rollback', candidate: 'new', id: 'a', generation: 8,
  })
  await review(reconnected, 'withdrawn')
  act(() => change({ ...reconnected, revision: 3, hello: {
    ...reconnected.hello!, capabilities: { ...reconnected.hello!.capabilities, mcpAddRollback: false },
  } }))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('button', { name: 'remoteHost.mcpRollback' })).toBeNull()
})

it('only offers the confirmed deletion for manual retry when reviewing installed skills', async () => {
  const { request, connection } = setup()
  connection.hello!.capabilities.extensions = true
  render(<RemoteHostSettings />)
  const preview = await screen.findByRole('button', { name: 'common.select' })
  request.mockResolvedValueOnce({ connection, choices: [
    { kind: 'skill', id: '1', name: 'Hidden', status: 'added' },
    { kind: 'skill', id: '2', name: 'Changed', status: 'conflict' },
    { kind: 'skill', id: '3', name: 'Old host', status: 'unknown' },
    { kind: 'skill', id: '4', name: 'Deleted', status: 'ready' },
  ] })
  fireEvent.click(preview)
  const retry = await screen.findByRole('checkbox', { name: 'Deleted' })
  expect(screen.getAllByRole('checkbox')).toEqual([retry])
  expect(screen.getByText('echoflowApiOfficialLogin.added')).toBeVisible()
  expect(screen.getByText('remoteHost.syncConflict')).toBeVisible()
  expect(screen.getByText('remoteHost.syncUnknown')).toBeVisible()
  expect(screen.getByRole('button', { name: 'remoteHost.sync' })).toBeDisabled()
  fireEvent.click(retry)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' })) })
  expect(request).toHaveBeenCalledWith({ action: 'apply', id: 'a', generation: 7, selection: ['4'] })
})

it('desktop sync keeps a large catalog selectable within the 100-item IPC limit', async () => {
  const { request, connection } = setup()
  connection.hello!.capabilities.extensions = true
  const choices = Array.from({ length: 101 }, (_, index) => ({
    kind: 'skill', name: 'Guide ' + index, id: 'guide-' + index, status: 'ready',
  } as const))
  render(<RemoteHostSettings />)
  const select = await screen.findByRole('button', { name: 'common.select' })
  request.mockResolvedValueOnce({ connection, choices })
  fireEvent.click(select)
  const boxes = await screen.findAllByRole('checkbox')
  expect(boxes).toHaveLength(101)
  for (const box of boxes.slice(0, 100)) fireEvent.click(box)
  expect(boxes[100]).toBeDisabled()
  expect(screen.getByText('100 / 100')).toBeVisible()
  expect(boxes[0]).toBeEnabled()
  fireEvent.click(boxes[0]!)
  expect(boxes[100]).toBeEnabled()
  fireEvent.click(boxes[100]!)
  request.mockResolvedValueOnce({ connection, choices: [] })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'common.select' })).toBeEnabled())
  expect(request).toHaveBeenLastCalledWith({
    action: 'apply', generation: 7, id: 'a', selection: choices.slice(1).map(choice => choice.id),
  })
})

it('desktop sync asks for a fresh selection when the confirmed document changed', async () => {
  const { request, connection } = setup()
  connection.hello!.capabilities.extensions = true
  render(<RemoteHostSettings />)
  const select = await screen.findByRole('button', { name: 'common.select' })
  const skill = { kind: 'skill', name: 'Guide', id: 'picked' } as const
  request.mockResolvedValueOnce({ connection, choices: [{ ...skill, status: 'ready' }] })
  fireEvent.click(select)
  fireEvent.click(await screen.findByRole('checkbox', { name: skill.name }))
  request.mockResolvedValueOnce({ connection, choices: [{ ...skill, status: 'changed' }] })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' }))
  expect(await screen.findByText('remoteHost.skillChanged')).toBeVisible()
  expect(screen.queryByRole('checkbox', { name: skill.name })).toBeNull()
  expect(screen.queryByRole('button', { name: 'remoteHost.sync' })).toBeNull()
  expect(screen.getByRole('button', { name: 'common.select' })).toBeEnabled()
})

it('desktop sync clears a checked skill when only version binding is withdrawn and restored', async () => {
  const { request, connection, change } = setup()
  const hello = connection.hello!
  Object.assign(hello.capabilities, { extensions: true, mcpAddRollback: true, skillVersionBinding: true })
  render(<RemoteHostSettings />)
  const select = await screen.findByRole('button', { name: 'common.select' })
  request.mockResolvedValueOnce({ connection, choices: [{ kind: 'skill', name: 'Guide', id: 'versioned', status: 'ready' }] })
  fireEvent.click(select)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Guide' }))
  expect(screen.getByRole('button', { name: 'remoteHost.sync' })).toBeEnabled()
  act(() => change({
    ...connection, revision: 2, hello: { ...hello, capabilities: { ...hello.capabilities, skillVersionBinding: false } },
  }))
  act(() => change({ ...connection, revision: 3 }))
  expect(screen.queryByRole('checkbox', { name: 'Guide' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'remoteHost.sync' })).toBeNull()
  expect(select).toBeEnabled()
})

it('routes directory skills through explicit confirmation outside the regular batch', async () => {
  const { connection, request } = setup()
  connection.hello!.capabilities.extensions = true
  render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  const skill = { id: 'candidate', name: 'example', status: 'ready' } as const
  request.mockResolvedValueOnce({ connection, choices: [], skills: [skill] })
  fireEvent.click(screen.getByRole('button', { name: 'common.select' }))
  const checkbox = await screen.findByRole('checkbox', { name: 'example' })
  const upload = screen.getByRole('button', { name: 'remoteHost.skillUpload' })
  expect(upload).toBeDisabled()
  fireEvent.click(checkbox)
  request.mockResolvedValueOnce({ connection, skill: { ...skill, status: 'added' } })
  fireEvent.click(upload)
  expect(request).toHaveBeenLastCalledWith({
    action: 'syncSkill', id: 'a', generation: 7, operation: 'upload', candidate: 'candidate',
  })
  expect(await screen.findByText('remoteHost.skillDone')).toBeVisible()
})

it('removes previous selections and ignores an old receipt when the active host changes', async () => {
  const { request, connection, change } = setup()
  render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  fireEvent.click(screen.getByRole('button', { name: 'common.select' }))
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Test' }))
  let respond!: (reply: RemoteHostResult) => void
  request.mockImplementationOnce(() => new Promise(resolve => { respond = resolve }))
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' }))
  const other: RemoteConnection = {
    generation: 8, revision: 2, activeId: 'b',
    profiles: [{ id: 'b', name: 'Beta', hostId: 'host-b', baseUrl: 'https://b.test', expiresAt: null }],
    hello: { ...connection.hello!, hostId: 'host-b', directory: '/srv/two' },
  }
  act(() => change(other))
  expect(await screen.findByText('/srv/two')).toBeVisible()
  expect(screen.queryByRole('checkbox', { name: 'Test' })).toBeNull()
  await act(async () => respond({ connection, choices: [{ kind: 'provider', id: 'key', name: 'Test', status: 'added' }] }))
  expect(screen.queryByText('echoflowApiOfficialLogin.added')).toBeNull()
  expect(screen.getByRole('button', { name: 'common.select' })).toBeEnabled()
})

it('presents prerequisites and only sends the explicitly selected provider to the current host', async () => {
  const { request } = setup()
  render(<RemoteHostSettings />)
  expect(await screen.findByText('/srv/one')).toBeVisible()
  expect(screen.getByText('remoteHost.sessionOnly')).toBeVisible()
  expect(screen.getByText(/remoteHost.headless/)).toHaveTextContent(/remoteHost.noBrowser.*remoteHost.noFonts/)
  fireEvent.click(screen.getByRole('button', { name: 'common.select' }))
  const check = await screen.findByRole('checkbox', { name: 'Test' })
  expect(screen.getByText(/settings.providers.apiKey/)).toBeVisible()
  expect(check).not.toBeChecked()
  expect(screen.getByText('remoteHost.syncUnsupported')).toBeVisible()
  const apply = screen.getByRole('button', { name: 'remoteHost.sync' })
  expect(apply).toBeDisabled()
  fireEvent.click(check)
  fireEvent.click(apply)
  expect(request).toHaveBeenCalledWith({ action: 'apply', selection: ['key'], id: 'a', generation: 7 })
  expect(await screen.findByText('echoflowApiOfficialLogin.added')).toBeVisible()
  expect(screen.queryByRole('checkbox')).toBeNull()
})

it('clears the one-use link, requires the owning desktop approval, and cancels the pending claim on leaving', async () => {
  const { request } = setup()
  const { unmount } = render(<RemoteHostSettings />)
  const label = await screen.findByLabelText('remoteHost.name')
  const address = screen.getByLabelText('remoteHost.pairLink')
  const button = screen.getByRole('button', { name: 'publicAccess.requestPair' })
  fireEvent.change(label, { target: { value: 'Desktop A' } })
  fireEvent.change(address, { target: { value: 'https://a.test/?token=local' } })
  expect(button).toBeDisabled()
  const link = 'https://a.test/remote#pair=' + 'a'.repeat(43)
  fireEvent.change(address, { target: { value: link } })
  fireEvent.click(button)
  expect(await screen.findByText('publicAccess.phonePending')).toBeVisible()
  expect(screen.queryByDisplayValue(link)).toBeNull()
  expect(request).toHaveBeenCalledWith({ action: 'pair', name: 'Desktop A', link, attempt: expect.any(String) })
  unmount()
  expect(request).toHaveBeenCalledWith({ action: 'cancelPair', attempt: expect.any(String) })
})

it('keeps a partial result alongside the transport error and only enables a fresh selection for unsent work', async () => {
  const { request, connection } = setup()
  render(<RemoteHostSettings />)
  const select = await screen.findByRole('button', { name: 'common.select' })
  const list = ['Done', 'Uncertain', 'Later'].map(name => ({ kind: 'provider', name, id: name, status: 'ready' } as const))
  request.mockResolvedValueOnce({ connection, choices: list })
  fireEvent.click(select)
  for (const item of list) fireEvent.click(await screen.findByRole('checkbox', { name: item.name }))
  const choices = [
    { ...list[0]!, status: 'added' as const }, { ...list[1]!, status: 'unknown' as const },
    { ...list[2]!, status: 'skipped' as const },
  ]
  request.mockResolvedValueOnce({ connection, choices, error: 'offline' })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' }))
  expect(await screen.findByText('remoteHost.syncUnknown')).toBeVisible()
  expect(screen.getByText('echoflowApiOfficialLogin.added')).toBeVisible()
  expect(screen.getByText('remoteHost.syncSkipped')).toBeVisible()
  expect(screen.getByText('remoteHost.offline')).toBeVisible()
  expect(screen.queryByRole('checkbox')).toBeNull()
  request.mockResolvedValueOnce({ connection, choices: [choices[0]!, choices[1]!, { ...list[2]!, id: 'fresh' }] })
  fireEvent.click(select)
  const later = await screen.findByRole('checkbox', { name: 'Later' })
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  expect(later).not.toBeChecked()
  fireEvent.click(later)
  request.mockResolvedValueOnce({ connection, choices: [{ ...list[2]!, id: 'fresh', status: 'added' }] })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' }))
  await waitFor(() => expect(screen.getAllByText('echoflowApiOfficialLogin.added')).toHaveLength(2))
  expect(screen.getByText('remoteHost.syncUnknown')).toBeVisible()
  expect(request).toHaveBeenLastCalledWith({ action: 'apply', selection: ['fresh'], id: 'a', generation: 7 })
})

it('cancels an in-flight batch on leaving and ignores a receipt after a grant is restored', async () => {
  const { connection, request, change } = setup()
  const { unmount } = render(<RemoteHostSettings />)
  let finish!: (reply: RemoteHostResult) => void
  const start = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'common.select' }))
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Test' }))
    request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' }))
    expect(screen.getByRole('button', { name: 'common.cancel' })).toBeEnabled()
  }
  await start()
  const hello = connection.hello!
  act(() => change({ ...connection, revision: 2, hello: { ...hello, capabilities: { ...hello.capabilities, settings: false } } }))
  const restored = { ...connection, revision: 3 }
  act(() => change(restored))
  await act(async () => finish({ connection: restored, choices: [{ kind: 'provider', name: 'Test', id: 'key', status: 'added' }] }))
  expect(screen.queryByText('echoflowApiOfficialLogin.added')).toBeNull()
  request.mockResolvedValueOnce({ connection: restored, choices: [{ kind: 'provider', name: 'Test', id: 'other', status: 'ready' }] })
  await start()
  unmount()
  expect(request).toHaveBeenLastCalledWith({ action: 'cancelSync', candidate: 'other', id: 'a', generation: 7 })
  await act(async () => finish({ connection: restored, cancelled: true }))
})

it('requires a fresh selection after losing a sync receipt', async () => {
  const { request, connection } = setup()
  render(<RemoteHostSettings />)
  fireEvent.click(await screen.findByRole('button', { name: 'common.select' }))
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Test' }))
  request.mockResolvedValueOnce({ connection, error: 'offline' })
  fireEvent.click(screen.getByRole('button', { name: 'remoteHost.sync' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('remoteHost.offline')
  expect(screen.queryByRole('button', { name: 'remoteHost.sync' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'common.select' }))
  expect(await screen.findByRole('checkbox', { name: 'Test' })).not.toBeChecked()
  expect(request.mock.calls.filter(([input]) => input.action === 'apply')).toHaveLength(1)
})

it('drops pending actions and cached results after the host withdraws an individual capability', async () => {
  const { connection, request, change } = setup()
  render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  const granted = {
    ...connection, revision: 2,
    hello: { ...connection.hello!, capabilities: { ...connection.hello!.capabilities, extensions: true } },
  }
  act(() => change(granted))
  request.mockResolvedValueOnce({
    connection: granted, choices: [{ kind: 'skill', id: 'fixture', name: 'Sample', status: 'ready' }],
  })
  fireEvent.click(screen.getByRole('button', { name: 'common.select' }))
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Sample' }))
  let finish!: (reply: RemoteHostResult) => void
  request.mockImplementationOnce(() => new Promise(done => { finish = done }))
  fireEvent.click(screen.getByRole('button', { name: 'trace.status' }))
  act(() => change({
    ...connection, revision: 3, hello: { ...connection.hello!, capabilities: { ...connection.hello!.capabilities, im: false } },
  }))
  await act(async () => finish({ connection: granted, running: ['telegram'] }))
  act(() => change({ ...granted, revision: 4 }))
  expect(screen.queryByText('telegram')).toBeNull()
  expect(screen.queryByRole('button', { name: 'remoteHost.sync' })).toBeNull()
})

it('changes a single scoped privilege only on the owning desktop and shows the registered proxy stage', async () => {
  setup(true)
  vi.spyOn(publicAccessApi, 'get').mockResolvedValue({
    devices: [{ id: 'd1', name: 'Desk', expiresAt: Date.now() + 60000, createdAt: Date.now() }],
    pending: [], enabled: true, port: 8900, publicUrl: 'https://a.test',
  })
  vi.spyOn(api, 'get').mockResolvedValue({ devices: [{ id: 'd1', grants: [] }] })
  const put = vi.spyOn(api, 'put').mockResolvedValue({})
  render(<RemoteHostSettings />)
  const login = await screen.findByRole('switch', { name: 'remoteHost.login' })
  expect(login).not.toBeChecked()
  expect(screen.getByText('remoteHost.edgeTls')).toBeVisible()
  expect(put).not.toHaveBeenCalled()
  fireEvent.click(login)
  await waitFor(() => expect(put).toHaveBeenCalledWith('/api/remote-host/grants', { deviceId: 'd1', grant: 'login', enabled: true }))
})

it('cancels a login relay when its settings page is dismissed', async () => {
  const { request } = setup()
  const { unmount } = render(<RemoteHostSettings />)
  await screen.findByText('/srv/one')
  request.mockImplementationOnce(() => new Promise(() => {}))
  fireEvent.click(screen.getAllByRole('button', { name: 'remoteHost.login' })[0]!)
  expect(await screen.findByText('remoteHost.loginWaiting')).toBeVisible()
  unmount()
  expect(request).toHaveBeenCalledWith({ action: 'cancelLogin', id: 'a', generation: 7, provider: 'claude' })
})

import { afterEach, expect, it, vi } from 'vitest'
import { sessionsApi } from '@/api/sessions'
import { PHONE_EXPORT_MAX_BYTES, type WorkspaceEvent, type WorkspaceRequest } from '../../../src/shared/phoneWorkspace'
import * as clipboard from './clipboard'
import * as phone from './phoneWorkspace'
import { runSessionMarkdown, sessionFilename, sessionMarkdown } from './sessionMarkdown'

const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('keeps the transcript order and markdown while omitting binary and signed metadata', () => {
  const result = sessionMarkdown('Plan', [
    { id: '1', type: 'user', timestamp: '', content: { role: 'user', content: 'first' } },
    { id: '2', type: 'assistant', timestamp: '', content: [
      { type: 'thinking', thinking: 'consider', signature: 'private' },
      { type: 'text', text: '**Answer**' },
      { type: 'tool_use', name: 'Read', input: { path: 'sample' } },
      { type: 'image', source: { media_type: 'image/png', type: 'base64', data: 'private' } },
      { type: 'redacted_thinking', data: 'private' },
      { type: 'tool_result', is_error: true, content: 'failed' },
    ], toolUseResult: 'do not repeat' },
  ])
  expect(result).toMatch(/# Plan[\s\S]*first[\s\S]*consider[\s\S]*\*\*Answer\*\*[\s\S]*sample[\s\S]*image\/png[\s\S]*failed/)
  expect(result).not.toMatch(/private|do not repeat/)
  expect(sessionFilename('CON.txt')).toBe('session-CON.txt.md')
  const file = sessionFilename('🌱'.repeat(200))
  expect(new TextEncoder().encode(file).length).toBeLessThanOrEqual(255)
  expect(file).toMatch(/^(🌱)+\.md$/u)
})

it('coalesces repeated exports and discards an old host before writing the clipboard', async () => {
  const controller = new AbortController()
  const history = vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
  const run = runSessionMarkdown('a', 'A', 'copy', controller.signal)
  const duplicate = runSessionMarkdown('a', 'A', 'export', controller.signal)
  controller.abort()
  await expect(run).resolves.toBeUndefined()
  await expect(duplicate).resolves.toBeUndefined()
  expect(history).toHaveBeenCalledOnce()
})

it('downloads Markdown in the browser and releases the URL even when the click fails', async () => {
  vi.useFakeTimers()
  const create = vi.fn(() => 'blob:transcript')
  const revoke = vi.fn()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  })
  vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.isConnected).toBe(true)
    expect(this.download).toBe('总结-一.md')
  })
  await expect(runSessionMarkdown('a', '总结/一', 'export')).resolves.toBeUndefined()
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'text/markdown;charset=utf-8' }))
  click.mockImplementationOnce(() => { throw new Error('Download blocked') })
  await expect(runSessionMarkdown('a', 'A', 'export')).resolves.toBe('sidebar.exportFailed')
  expect(click).toHaveBeenCalledTimes(2)
  expect(document.querySelector('a[download]')).toBeNull()
  expect(revoke).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1000)
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(revoke).toHaveBeenCalledWith('blob:transcript')
})

it('binds the UTF-8 transcript and its sanitized heading to the full history read and native receipt', async () => {
  const receive = (event: WorkspaceEvent) => window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }))
  const outbound: WorkspaceRequest[] = []
  let status = 200
  const workspace = new phone.PhoneWorkspace({
    postMessage(data) {
      const message: WorkspaceRequest = JSON.parse(data)
      outbound.push(message)
      if (message.type === 'request') {
        receive({ type: 'response', id: message.id, status: 200, body: { messages: [] } })
      }
      if (message.type === 'saveExport') {
        receive({ type: 'response', id: message.id, status })
      }
    },
  })
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected browser request')))
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  const started = workspace.start()
  receive({ type: 'welcome', name: 'Phone', fileExport: true, markdownExport: true })
  try {
    await started
    expect(outbound.shift()).toEqual({ type: 'hello' })
    const history = { type: 'request', method: 'GET', path: '/api/sessions/' + sessionId + '/messages?mode=full' }
    const title = '..\\计划%2F一\r\n二\u202e'
    await expect(runSessionMarkdown(sessionId, title, 'export')).resolves.toBe('common.fileSaved')
    expect(outbound.splice(0)).toMatchObject([history, {
      type: 'saveExport', sessionId, name: '--计划-一 二-.md',
      data: Buffer.from('# ..\\计划%2F一 二\u202e\n').toString('base64'),
    }])
    status = 204
    await expect(runSessionMarkdown(sessionId, '🌱'.repeat(100), 'export')).resolves.toBeUndefined()
    expect(outbound.splice(0)).toMatchObject([history, { type: 'saveExport', sessionId, name: '🌱'.repeat(61) + '.md' }])
    status = 500
    await expect(runSessionMarkdown(sessionId, 'CON', 'export')).resolves.toBe('sidebar.exportFailed')
    expect(outbound).toMatchObject([history, { type: 'saveExport', sessionId, name: 'session-CON.md' }])
    expect(fetch).not.toHaveBeenCalled()
    expect(click).not.toHaveBeenCalled()
  } finally {
    window.dispatchEvent(new Event('pagehide'))
  }
})

it('rejects oversized UTF-8, invalid and incomplete transcripts before encoding for the picker', async () => {
  const postMessage = vi.fn()
  const workspace = new phone.PhoneWorkspace({ postMessage })
  workspace.connected = true
  workspace.fileExport = true
  workspace.markdownExport = true
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL')
  vi.spyOn(sessionsApi, 'getFullHistory')
    .mockResolvedValueOnce({ messages: [
      { id: 'm', type: 'user', timestamp: '', content: '界'.repeat(PHONE_EXPORT_MAX_BYTES / 3) },
    ] })
    .mockResolvedValueOnce({ messages: [] })
    .mockResolvedValueOnce({ messages: [], page: {
      historyComplete: true, contentTruncated: true, omittedOversizedEntries: 0,
      nextCursor: null, hasMore: false, sourceVersion: 'v1', scannedBytes: 0,
    } })
  await expect(runSessionMarkdown(sessionId, 'A', 'export')).resolves.toBe('sidebar.exportFailed')
  await expect(runSessionMarkdown(sessionId, 'A\0B', 'export')).resolves.toBe('sidebar.exportFailed')
  await expect(runSessionMarkdown(sessionId, 'A', 'export')).resolves.toBe('sidebar.incompleteHistory')
  expect(read).not.toHaveBeenCalled()
  expect(postMessage).not.toHaveBeenCalled()
})

it('keeps copy available on old phones without downloading to the browser', async () => {
  const postMessage = vi.fn()
  const workspace = new phone.PhoneWorkspace({ postMessage })
  workspace.connected = true
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
  await expect(runSessionMarkdown(sessionId, 'Plan', 'export')).resolves.toBe('sidebar.exportFailed')
  await expect(runSessionMarkdown(sessionId, 'Plan', 'copy')).resolves.toBe('common.copied')
  expect(copy).toHaveBeenCalledExactlyOnceWith('# Plan\n')
  expect(postMessage).not.toHaveBeenCalled()
  expect(click).not.toHaveBeenCalled()
})

it('drops a history result after rebinding and ignores late picker confirmations after abort', async () => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  const saveExport = vi.spyOn(workspace, 'saveExport').mockResolvedValue(true)
  const replacement = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  const otherSave = vi.spyOn(replacement, 'saveExport').mockResolvedValue(true)
  const current = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(sessionsApi, 'getFullHistory').mockResolvedValue({ messages: [] })
  const controller = new AbortController()
  const old = runSessionMarkdown(sessionId, 'Old', 'export', controller.signal)
  current.mockReturnValue(replacement)
  await expect(old).resolves.toBeUndefined()
  expect(saveExport).not.toHaveBeenCalled()
  expect(otherSave).not.toHaveBeenCalled()
  current.mockReturnValue(workspace)
  saveExport.mockImplementationOnce(async () => {
    controller.abort()
    return true
  })
  await expect(runSessionMarkdown(sessionId, 'New', 'export', controller.signal)).resolves.toBeUndefined()
  expect(saveExport).toHaveBeenCalledExactlyOnceWith('New.md', expect.objectContaining({
    type: 'text/markdown;charset=utf-8',
  }), { sessionId, signal: controller.signal })
})

import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../api/client'
import { endConnection } from '../../api/connectionLifetime'
import * as phone from '../../lib/phoneWorkspace'
import type { CreateSessionOptions } from '../../stores/sessionStore'
import { useDraftSessionCreation } from './useDraftSessionCreation'

const original = '346bb148-edcb-42c5-aa0a-1e958eacc108'
const create = vi.fn<(workDir?: string, options?: CreateSessionOptions) => Promise<string>>()
const outbound: unknown[] = []
let workspace: phone.PhoneWorkspace
vi.mock('../../stores/sessionStore', () => ({ useSessionStore: () => create }))
vi.mock('../../i18n', () => ({ useTranslation: () => (key: string) => key }))

function start(pendingId?: string) {
  const controller = new AbortController()
  const draft = {
    pendingId,
    signal: controller.signal,
    current: vi.fn(() => true),
    save: vi.fn<(id?: string) => void>(),
  }
  const { result, rerender, unmount } = renderHook((editor: number) => useDraftSessionCreation(editor), { initialProps: 1 })
  const submit = () => result.current.createSession('/repo', { projectKey: '/root' }, draft)
  return { controller, draft, result, rerender, unmount, submit }
}

beforeEach(() => {
  create.mockReset().mockResolvedValue('created')
  workspace = new phone.PhoneWorkspace({ postMessage: data => outbound.push(JSON.parse(data)) })
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  workspace.durableDrafts = true
  vi.spyOn(workspace, 'flushDrafts').mockResolvedValue(true)
})

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'))
  outbound.length = 0
  vi.restoreAllMocks()
})

describe('phone draft creation receipts', () => {
  it.each([
    [null, false],
    [{}, false],
    [{ code: 'INVALID_RESPONSE', error: 'INVALID_RESPONSE', message: 'unreadable' }, false],
    [{ error: 'BAD_REQUEST', message: 'bad folder' }, true],
    [{ message: 'invalid project' }, true],
  ] as const)('clears the lookup key only for explicit validation failures (%j)', async (body, rejected) => {
    const { draft, submit } = start()
    const error = new ApiError(400, body)
    create.mockRejectedValueOnce(error)
    await expect(submit()).rejects.toBe(error)
    const requestId = draft.save.mock.calls[0]?.[0]
    expect(requestId).toEqual(expect.any(String))
    expect(create).toHaveBeenCalledExactlyOnceWith('/repo', { projectKey: '/root', requestId })
    expect(draft.save.mock.calls).toEqual(rejected ? [[requestId], []] : [[requestId]])
    expect(workspace.creating.size).toBe(0)
  })

  it.each(['connection', 'launch', 'editor', 'unmount'])('releases a pending review on %s change', async change => {
    const { submit, result, controller, rerender, unmount, draft } = start(original)
    create.mockRejectedValueOnce(new ApiError(409, null))
    let pending!: Promise<string | null>
    await act(async () => { pending = submit() })
    expect(result.current.creationDialog).toBeTruthy()
    expect(workspace.creating.has(original)).toBe(true)
    await act(async () => {
      if (change === 'connection') endConnection()
      if (change === 'launch') controller.abort()
      if (change === 'editor') rerender(2)
      if (change === 'unmount') unmount()
    })
    expect(workspace.creating.size).toBe(0)
    await expect(pending).resolves.toBeNull()
    expect(create).toHaveBeenCalledExactlyOnceWith('/repo', {
      projectKey: '/root', requestId: original, recoverOnly: true,
    })
    expect(draft.save).not.toHaveBeenCalled()
  })

  it.each(['launch', 'connection'])('cancels an outstanding native flush with its %s', async change => {
    vi.mocked(workspace.flushDrafts).mockRestore()
    const ready = workspace.start()
    const welcome = { type: 'welcome', name: 'Computer', durableDrafts: true }
    window.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(welcome) }))
    await ready
    const { submit, controller, draft } = start()
    const pending = submit()
    expect(outbound).toEqual([{ type: 'hello' }, { type: 'flushDrafts', id: 1 }])
    if (change === 'connection') endConnection()
    else controller.abort()
    await expect(pending).resolves.toBeNull()
    expect(outbound.slice(2)).toEqual([{ type: 'cancel', id: 1 }])
    if (change === 'launch') expect(draft.save).toHaveBeenLastCalledWith(undefined)
    else expect(draft.save).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
    expect(workspace.creating.size).toBe(0)
  })

  it('leaves a newer edit intact when native storage fails during the flush', async () => {
    const { submit, draft } = start()
    vi.mocked(workspace.flushDrafts).mockImplementationOnce(async () => {
      draft.current.mockReturnValue(false)
      return false
    })
    await expect(submit()).resolves.toBeNull()
    expect(draft.save).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
  })

  it.each(['save', 'flush'])('rolls back a never-sent request when native %s throws', async stage => {
    const { draft, submit } = start()
    const failure = new Error('bridge unavailable')
    if (stage === 'save') draft.save.mockImplementationOnce(() => { throw failure })
    else vi.mocked(workspace.flushDrafts).mockRejectedValueOnce(failure)
    await expect(submit()).rejects.toThrow('chat.phoneDraftSaveFailed')
    expect(draft.save.mock.calls).toEqual([[expect.any(String)], [undefined]])
    expect(workspace.flushDrafts).toHaveBeenCalledTimes(stage === 'save' ? 0 : 1)
    expect(create).not.toHaveBeenCalled()
    expect(workspace.creating.size).toBe(0)
  })

  it('shares the in-flight receipt across editors and never creates on a lost recovery response', async () => {
    const first = start(original)
    const reopened = start(original)
    let fail!: (error: Error) => void
    create.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
    const pending = first.submit()
    await expect(reopened.submit()).rejects.toThrow('empty.createWaiting')
    fail(new Error('lost recovery response'))
    await expect(pending).rejects.toThrow('lost recovery response')
    expect(workspace.creating.size).toBe(0)
    expect(create).toHaveBeenCalledExactlyOnceWith('/repo', {
      projectKey: '/root', requestId: original, recoverOnly: true,
    })
    expect(first.draft.save).not.toHaveBeenCalled()
    expect(reopened.draft.save).not.toHaveBeenCalled()
    expect(first.result.current.creationDialog).toBeFalsy()
  })

  it('preserves legacy creation but only looks up a receipt restored after a capability change', async () => {
    workspace.durableDrafts = false
    await start().submit()
    expect(create).toHaveBeenCalledExactlyOnceWith('/repo', { projectKey: '/root' })
    const { submit, draft } = start(original)
    await submit()
    expect(create).toHaveBeenLastCalledWith('/repo', { projectKey: '/root', requestId: original, recoverOnly: true })
    expect(draft.save).not.toHaveBeenCalled()
    expect(workspace.flushDrafts).not.toHaveBeenCalled()
  })
})

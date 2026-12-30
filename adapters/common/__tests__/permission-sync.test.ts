import { describe, expect, it, mock } from 'bun:test'
import {
  captureImPermissionCommands, imPermissionInstance, recordImPermissionAttempt, submitImPermissionDecision, syncImPermissionState,
} from '../permission-sync.js'
import type { ServerMessage, WsBridge } from '../ws-bridge.js'

function harness() {
  const runtime = { state: 'permission_pending' as 'idle' | 'thinking' | 'streaming' | 'tool_executing' | 'permission_pending', pendingPermissionCount: 2 }
  const pending = new Map([['chat', new Set(['first', 'second'])], ['other', new Set(['unrelated'])]])
  return { runtime, pending }
}

function approvalSession() {
  const runtime = { state: 'idle' as const, pendingPermissionCount: 0 }
  const pending = new Map<string, Set<string>>()
  const submittingPermissions = new Map<string, Set<string>>()
  const options = {
    submittingPermissions,
    requestSyncState: mock((_chatId: string) => true),
    onSettled: mock((_id: string) => {}),
  }
  const frame = (message: ServerMessage) => syncImPermissionState('chat', message, runtime, pending, options)
  return { runtime, pending, submittingPermissions, options, frame }
}

describe('IM approval reconciliation for restored sessions (#1286)', () => {
  it('removes approvals answered in Desktop, without decrementing twice', () => {
    const { runtime, pending } = harness()
    const resolved = { type: 'permission_resolved', permissionType: 'tool', requestId: 'first' }
    expect(syncImPermissionState('chat', resolved, runtime, pending)).toBe(true)
    expect([...pending.get('chat')!]).toEqual(['second'])
    expect(runtime).toEqual({ state: 'permission_pending', pendingPermissionCount: 1 })
    syncImPermissionState('chat', resolved, runtime, pending)
    expect(runtime.pendingPermissionCount).toBe(1)

    syncImPermissionState('chat', { ...resolved, requestId: 'second' }, runtime, pending)
    expect(runtime).toEqual({ state: 'thinking', pendingPermissionCount: 0 })
    expect(pending.has('chat')).toBe(false)
    expect([...pending.get('other')!]).toEqual(['unrelated'])
  })

  it('ignores late errors, cancels, replays and confirmations for a replaced approval instance', () => {
    const { runtime, pending, submittingPermissions, options, frame } = approvalSession()
    const request = { type: 'permission_request', requestId: 'first', requestInstanceId: 'a', toolName: 'Read' }
    const resolved = { type: 'permission_resolved', requestId: 'first', permissionType: 'tool' }
    const rejected = { ...resolved, type: 'error', approvalOutcome: 'rejected' }
    frame(request)
    frame({ ...request, requestInstanceId: 'b', submitting: true })
    frame({ type: 'permission_requests_snapshot', toolRequestIds: ['first', 'second'], turnActive: true })
    for (const requestInstanceId of ['a', '', null, 42, 'bad id', undefined]) {
      const ignored = frame({ ...request, requestInstanceId })
      frame({ ...rejected, requestInstanceId })
      frame({ ...resolved, requestInstanceId })
      frame({ ...resolved, requestInstanceId, allowed: true })
      expect(runtime.pendingPermissionCount).toBe(2)
      expect(submittingPermissions.get('chat')?.has('first')).toBe(true)
      expect(ignored).toBe(true)
      frame({ ...rejected, requestInstanceId, approvalOutcome: 'uncertain' })
    }
    expect(options.requestSyncState.mock.calls).toEqual([['chat'], ['chat']])
    frame({ ...rejected, requestInstanceId: 'b' })
    expect(submittingPermissions.has('chat')).toBe(false)
    expect(options.onSettled.mock.calls).toEqual([['first']])
    frame({ ...resolved, requestInstanceId: 'b' })
    frame({ ...resolved, requestInstanceId: 'b', allowed: false })
    expect(options.onSettled.mock.calls).toEqual([['first'], ['first']])
    expect([...pending.get('chat')!]).toEqual(['second'])
  })

  it.each(['permission_resolved', 'permission_requests_snapshot'])('ignores a replay of an approval retired by %s before ID reuse', type => {
    const { runtime, pending, submittingPermissions, options, frame } = approvalSession()
    const old = { type: 'permission_request', requestId: 'r', requestInstanceId: 'old', toolName: 'Read' }
    const cancel = { type: 'permission_resolved', permissionType: 'tool', requestId: 'r', requestInstanceId: 'old' }
    frame(old)
    const original = pending.get('chat')
    frame(type === 'permission_resolved' ? cancel : { type, toolRequestIds: [], turnActive: false })
    expect(pending.has('chat')).toBe(false)
    expect(imPermissionInstance(original, 'r')).toBeUndefined()
    frame({ ...old, requestInstanceId: 'new', submitting: true })
    frame(old)
    frame(cancel)
    expect(options.onSettled.mock.calls).toEqual([['r']])
    expect(submittingPermissions.get('chat')?.has('r')).toBe(true)
    expect(runtime.pendingPermissionCount).toBe(1)
  })

  it.each(['owner', 'transport'])('protects an uncertain local approval instance after %s failure until replacement', source => {
    const { pending, submittingPermissions, options, frame } = approvalSession()
    const request = { type: 'permission_request', requestId: 'first', requestInstanceId: 'a', toolName: 'Read' }
    const error = { type: 'error', permissionType: 'tool', requestId: 'first', requestInstanceId: 'a' }
    let sends = 0
    const submit = () => submitImPermissionDecision(
      'chat', { requestId: 'first', allowed: false }, pending.get('chat'), submittingPermissions, {
        requestSyncState: options.requestSyncState,
        sendPermissionResponse() {
          sends++
          if (source === 'transport' && sends === 1) throw new Error('acceptance unknown')
          return true
        },
      },
    )
    frame(request)
    expect(submit()).toBe(source === 'transport' ? 'uncertain' : 'sent')
    if (source === 'owner') frame({ ...error, approvalOutcome: 'uncertain' })
    frame({ ...request, submitting: true })
    frame({ type: 'permission_requests_snapshot', toolRequestIds: ['first', 'second'], turnActive: true })
    frame({ ...error, approvalOutcome: 'rejected' })
    expect(submit()).toBe('submitting')
    expect(sends).toBe(1)
    expect(options.requestSyncState).toHaveBeenCalledTimes(1)

    expect(frame({ ...request, requestInstanceId: 'b' })).toBe(false)
    expect(submit()).toBe('sent')
    frame({ ...error, approvalOutcome: 'rejected' })
    expect(submit()).toBe('submitting')
    frame({ ...error, requestInstanceId: 'b', approvalOutcome: 'rejected' })
    expect(submit()).toBe('sent')
    expect(sends).toBe(3)
  })

  it.each(['1', '/always r'])('pins queued %s to the approval instance visible at admission', text => {
    const { pending, submittingPermissions, frame } = approvalSession()
    const transport = { sendPermissionResponse: mock(() => true) }
    const request = { type: 'permission_request', requestId: 'r', toolName: 'Read', requestInstanceId: 'a' }
    frame(request)
    const owner = pending.get('chat')
    const queued = captureImPermissionCommands(owner)
    frame({ ...request, requestInstanceId: 'b' })
    const current = captureImPermissionCommands(pending.get('chat'))
    frame({ type: 'permission_requests_snapshot', toolRequestIds: ['r', 'other'], turnActive: true })
    expect(pending.get('chat')).toBe(owner)
    expect(imPermissionInstance(owner, 'r')).toBe('b')
    expect(imPermissionInstance(owner, 'other')).toBeUndefined()
    expect(captureImPermissionCommands(owner)('1')).toBeNull()
    const stale = queued(text)!
    expect(stale.target).toEqual({ pending: owner, requestInstanceId: 'a' })
    expect(submitImPermissionDecision('chat', stale, owner, submittingPermissions, transport)).toBe('not_pending')
    expect(submittingPermissions.size).toBe(0)
    expect(transport.sendPermissionResponse).not.toHaveBeenCalled()
    expect(submitImPermissionDecision('chat', current('3')!, owner, submittingPermissions, transport)).toBe('sent')
    expect(submitImPermissionDecision('chat', stale, owner, submittingPermissions, transport)).toBe('not_pending')
    expect(transport.sendPermissionResponse).toHaveBeenCalledWith('chat', 'r', false, undefined)
    expect(transport.sendPermissionResponse).toHaveBeenCalledTimes(1)
  })

  it('rejects a queued reply without its original pending owner on legacy peers', () => {
    const pending = new Set<string>()
    const submitting = new Map<string, Set<string>>()
    const transport = { sendPermissionResponse: mock(() => true) }
    const queued = [undefined, pending, new Set(['r'])].map(captureImPermissionCommands)
    pending.add('r')
    expect(imPermissionInstance(undefined, 'r')).toBeUndefined()
    expect(imPermissionInstance(pending, 'r')).toBeUndefined()
    expect(queued[0]!('1')).toBeNull()
    expect(queued[1]!('1')).toBeNull()
    for (const parse of queued) {
      expect(submitImPermissionDecision('chat', parse('/deny r')!, pending, submitting, transport)).toBe('not_pending')
    }
    expect(transport.sendPermissionResponse).not.toHaveBeenCalled()
    const legacy = captureImPermissionCommands(pending)('2')!
    expect(submitImPermissionDecision('chat', legacy, pending, submitting, transport)).toBe('sent')
    expect(transport.sendPermissionResponse).toHaveBeenCalledWith('chat', 'r', true, 'always')
  })

  it.each(['resolution', 'snapshot'])('drops a queued legacy reply after %s and ID reuse beside a surviving request', via => {
    const { runtime, pending } = harness()
    const submitting = new Map<string, Set<string>>()
    const transport = { sendPermissionResponse: mock<WsBridge['sendPermissionResponse']>(() => true) }
    const visible = captureImPermissionCommands(pending.get('chat'))
    const queued = visible('/allow first')!
    syncImPermissionState('chat', via === 'resolution'
      ? { type: 'permission_resolved', permissionType: 'tool', requestId: 'first' }
      : { type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: ['second'] }, runtime, pending)
    syncImPermissionState('chat', {
      type: 'permission_requests_snapshot', turnActive: true, toolRequestIds: ['second', 'first'],
    }, runtime, pending)
    const current = pending.get('chat')
    expect(submitImPermissionDecision('chat', queued, current, submitting, transport)).toBe('not_pending')
    expect(submitImPermissionDecision('chat', visible('/deny first')!, current, submitting, transport)).toBe('not_pending')
    expect(submitImPermissionDecision('chat', visible('/deny second')!, current, submitting, transport)).toBe('sent')
    expect(submitImPermissionDecision('chat', captureImPermissionCommands(current)('/allow first')!, current, submitting, transport)).toBe('sent')
    expect(transport.sendPermissionResponse.mock.calls).toEqual([
      ['chat', 'second', false, undefined], ['chat', 'first', true, undefined],
    ])
  })

  it('keeps tool approvals intact when computer-use approval IDs overlap', () => {
    const { runtime, pending } = harness()
    syncImPermissionState('chat', { type: 'permission_resolved', permissionType: 'computer_use', requestId: 'first' }, runtime, pending)
    expect([...pending.get('chat')!]).toEqual(['first', 'second'])
    expect(runtime.pendingPermissionCount).toBe(2)
  })

  it('uses the reconnect snapshot to remove stale approvals and deduplicate replay', () => {
    const { runtime, pending } = harness()
    runtime.pendingPermissionCount = 9
    syncImPermissionState('chat', { type: 'permission_requests_snapshot', toolRequestIds: ['second', 'second', 'new'], turnActive: true }, runtime, pending)
    expect([...pending.get('chat')!]).toEqual(['second', 'new'])
    expect(runtime).toEqual({ state: 'permission_pending', pendingPermissionCount: 2 })
  })

  it('unblocks switching after a disconnected approval was resolved and the turn finished', () => {
    const { runtime, pending } = harness()
    syncImPermissionState('chat', { type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: false }, runtime, pending)
    expect(runtime).toEqual({ state: 'idle', pendingPermissionCount: 0 })
    expect(pending.has('chat')).toBe(false)
  })

  it('keeps a continuing turn busy after its last approval disappears', () => {
    const { runtime, pending } = harness()
    syncImPermissionState('chat', { type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: true }, runtime, pending)
    expect(runtime).toEqual({ state: 'thinking', pendingPermissionCount: 0 })
    runtime.state = 'streaming'
    syncImPermissionState('chat', { type: 'permission_requests_snapshot', toolRequestIds: [], turnActive: true }, runtime, pending)
    expect(runtime.state).toBe('streaming')
  })

  it('preserves approvals when an older snapshot only reports turn activity', () => {
    const { runtime, pending } = harness()
    syncImPermissionState('chat', { type: 'permission_requests_snapshot', turnActive: true }, runtime, pending)
    expect(runtime).toEqual({ state: 'permission_pending', pendingPermissionCount: 2 })
  })

  it('never coerces an invalid authoritative array into an empty pending set', () => {
    const { runtime, pending } = harness()
    syncImPermissionState('chat', { type: 'permission_requests_snapshot', toolRequestIds: [null], turnActive: false }, runtime, pending)
    expect([...pending.get('chat')!]).toEqual(['first', 'second'])
    expect(runtime.pendingPermissionCount).toBe(2)
  })

  it('only unlocks a matching rejected tool decision; uncertain asks its owner and stays locked', () => {
    const { runtime, pending } = harness()
    const submittingPermissions = new Map([['chat', new Set(['first'])], ['other', new Set(['first'])]])
    const requestSyncState = mock(() => true)
    const options = { submittingPermissions, requestSyncState }
    const error = { type: 'error', code: 'FIXTURE', message: 'fixture', permissionType: 'tool', requestId: 'first', approvalOutcome: 'rejected' }
    for (const message of [{ ...error, requestId: 'second' }, { ...error, permissionType: 'computer_use' }, { ...error, approvalOutcome: undefined }]) {
      expect(syncImPermissionState('chat', message, runtime, pending, options)).toBe(true)
      expect(submittingPermissions.get('chat')?.has('first')).toBe(true)
    }
    syncImPermissionState('chat', { ...error, approvalOutcome: 'uncertain' }, runtime, pending, options)
    expect(requestSyncState).toHaveBeenCalledWith('chat')
    expect(submittingPermissions.get('chat')?.has('first')).toBe(true)
    syncImPermissionState('chat', error, runtime, pending, options)
    expect(submittingPermissions.has('chat')).toBe(false)
    expect(submittingPermissions.get('other')?.has('first')).toBe(true)
    expect(pending.get('chat')?.has('first')).toBe(true)
    expect(runtime.pendingPermissionCount).toBe(2)
  })

  it('keeps a numbered uncertain outcome locked against unrelated refusals on an observer', () => {
    const { runtime, pending } = harness()
    const submittingPermissions = new Map<string, Set<string>>()
    const options = { submittingPermissions, requestSyncState: mock(() => true) }
    const error = { type: 'error', permissionType: 'tool', requestId: 'first', approvalOutcome: 'rejected' }
    syncImPermissionState('chat', { type: 'permission_request', requestId: 'first', submitting: true }, runtime, pending, options)
    syncImPermissionState('chat', { ...error, inputAttemptId: 'unknown', approvalOutcome: 'uncertain' }, runtime, pending, options)
    expect(options.requestSyncState).toHaveBeenCalledTimes(1)
    for (const message of [error, { ...error, inputAttemptId: 'different' }]) {
      syncImPermissionState('chat', message, runtime, pending, options)
      expect(submittingPermissions.get('chat')?.has('first')).toBe(true)
    }
    syncImPermissionState('chat', { ...error, inputAttemptId: 'unknown' }, runtime, pending, options)
    expect(submittingPermissions.has('chat')).toBe(false)
  })

  it('accepts a coalesced refusal only for the pending local attempt, never for an uncertain decision', () => {
    const { runtime, pending } = harness()
    const submittingPermissions = new Map<string, Set<string>>()
    const options = { submittingPermissions, requestSyncState: mock(() => true), onSettled: mock(() => {}) }
    const sendPermissionResponse = mock((chatId: string, requestId: string) => {
      recordImPermissionAttempt(chatId, requestId, 'local-' + requestId)
      return true
    })
    const submit = (requestId: string) => submitImPermissionDecision(
      'chat', { requestId, allowed: true }, pending.get('chat'), submittingPermissions, { sendPermissionResponse },
    )
    expect(submit('first')).toBe('sent')
    expect(submit('second')).toBe('sent')
    const request = {
      type: 'permission_request', requestId: 'first', toolName: 'ExitPlanMode', input: {},
      rejectedInputAttemptIds: ['desktop', 'local-first'],
    }
    const error = {
      type: 'error', requestId: 'first', permissionType: 'tool', approvalOutcome: 'rejected',
      inputAttemptId: 'desktop', rejectedInputAttemptIds: request.rejectedInputAttemptIds,
    }
    for (const message of [
      { ...request, requestId: 'second' },
      { ...request, submitting: true },
      { ...request, submitting: 'false' },
      { ...request, toolName: 'AskUserQuestion' },
      { ...request, rejectedInputAttemptIds: ['local-first', 'bad id'] },
      { ...error, permissionType: 'computer_use' },
      { ...error, approvalOutcome: undefined },
      { ...error, inputAttemptId: 'local-first', rejectedInputAttemptIds: [null] },
    ]) {
      syncImPermissionState('chat', message, runtime, pending, options)
      expect(submittingPermissions.get('chat')).toEqual(new Set(['first', 'second']))
    }
    syncImPermissionState('chat', { ...error, inputAttemptId: 'local-first', approvalOutcome: 'uncertain' }, runtime, pending, options)
    syncImPermissionState('chat', request, runtime, pending, options)
    syncImPermissionState('chat', error, runtime, pending, options)
    expect(submit('first')).toBe('submitting')
    expect(options.requestSyncState).toHaveBeenCalledTimes(1)
    syncImPermissionState('chat', { ...error, requestId: 'second', rejectedInputAttemptIds: ['local-second'] }, runtime, pending, options)
    expect([...submittingPermissions.get('chat')!]).toEqual(['first'])
    expect([...pending.get('chat')!]).toEqual(['first', 'second'])
    expect(options.onSettled).not.toHaveBeenCalled()
    expect(sendPermissionResponse).toHaveBeenCalledTimes(2)
  })

  it('does not use coalesced lists to release an observer or an unnumbered decision', () => {
    const { runtime, pending } = harness()
    const submittingPermissions = new Map<string, Set<string>>()
    const options = { submittingPermissions, requestSyncState: () => true }
    syncImPermissionState('chat', { type: 'permission_request', requestId: 'first', submitting: true }, runtime, pending, options)
    expect(submitImPermissionDecision('chat', { requestId: 'second', allowed: false }, pending.get('chat'),
      submittingPermissions, { sendPermissionResponse: () => true })).toBe('sent')
    for (const requestId of ['first', 'second']) {
      syncImPermissionState('chat', {
        type: 'error', permissionType: 'tool', requestId, approvalOutcome: 'rejected', rejectedInputAttemptIds: ['foreign'],
      }, runtime, pending, options)
    }
    expect(submittingPermissions.get('chat')).toEqual(new Set(['first', 'second']))
  })

  it('settles each pending or submitting ID once, only from a valid explicit tool snapshot', () => {
    const { runtime, pending } = harness()
    const submittingPermissions = new Map([['chat', new Set(['first', 'submitting-only'])]])
    const onSettled = mock((_requestId: string) => {})
    const options = { submittingPermissions, requestSyncState: () => true, onSettled }
    for (const message of [
      { type: 'permission_resolved', permissionType: 'computer_use', requestId: 'first' },
      { type: 'permission_requests_snapshot', computerUseRequestIds: [], turnActive: false },
      { type: 'permission_requests_snapshot', toolRequestIds: [null], turnActive: false },
      { type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [1], turnActive: false },
      { type: 'permission_requests_snapshot', toolRequestIds: [] },
    ]) {
      syncImPermissionState('chat', message, runtime, pending, options)
      expect(onSettled).not.toHaveBeenCalled()
      expect(submittingPermissions.get('chat')?.size).toBe(2)
      expect(runtime.pendingPermissionCount).toBe(2)
    }
    const snapshot = { type: 'permission_requests_snapshot', toolRequestIds: ['second'], turnActive: true }
    syncImPermissionState('chat', snapshot, runtime, pending, options)
    expect(onSettled.mock.calls).toEqual([['first'], ['submitting-only']])
    expect(submittingPermissions.has('chat')).toBe(false)
    syncImPermissionState('chat', snapshot, runtime, pending, options)
    syncImPermissionState('chat', { type: 'permission_resolved', permissionType: 'tool', requestId: 'first' }, runtime, pending, options)
    expect(onSettled).toHaveBeenCalledTimes(2)
    expect(runtime.pendingPermissionCount).toBe(1)
  })

  it('retains pending on send false, locks before send, and never treats throw as a retry permit', () => {
    const pending = new Set(['first'])
    const submitting = new Map<string, Set<string>>()
    const decision = { requestId: 'first', allowed: false }
    const transport = { sendPermissionResponse: mock(() => false), requestSyncState: mock(() => { throw new Error('sync disconnected') }) }
    expect(submitImPermissionDecision('chat', decision, pending, submitting, transport)).toBe('send_failed')
    expect(submitting.size).toBe(0)
    expect(pending.has('first')).toBe(true)
    transport.sendPermissionResponse.mockImplementation(() => {
      expect(submitting.get('chat')?.has('first')).toBe(true)
      throw new Error('send acceptance unknown')
    })
    expect(submitImPermissionDecision('chat', decision, pending, submitting, transport)).toBe('uncertain')
    expect(transport.requestSyncState).toHaveBeenCalledWith('chat')
    expect(submitImPermissionDecision('chat', decision, pending, submitting, transport)).toBe('submitting')
    expect(transport.sendPermissionResponse).toHaveBeenCalledTimes(2)
    expect(pending.has('first')).toBe(true)
  })

  it('leaves unrelated event routing and late duplicate resolutions unchanged', () => {
    const runtime = { state: 'idle' as const, pendingPermissionCount: 0 }
    const pending = new Map<string, Set<string>>()
    expect(syncImPermissionState('chat', { type: 'content_delta', text: 'hello' }, runtime, pending)).toBe(false)
    syncImPermissionState('chat', { type: 'permission_resolved', permissionType: 'tool', requestId: 'already-done' }, runtime, pending)
    expect(runtime).toEqual({ state: 'idle', pendingPermissionCount: 0 })
  })
})

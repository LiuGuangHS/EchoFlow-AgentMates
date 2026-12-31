import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as questionDecision from './autoQuestionDecisionService.js'
import { ConversationService, ControlRequestNotSentError, ControlRequestOutcomeUnknownError } from './conversationService.js'
import { sessionService } from './sessionService.js'
import { SettingsService } from './settingsService.js'

let home: string
let originalEnv: NodeJS.ProcessEnv
beforeEach(async () => {
  originalEnv = { ...process.env }
  home = await mkdtemp(join(tmpdir(), 'permission-recovery-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.CLAUDE_CONFIG_DIR = home
})
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  await rm(home, { recursive: true, force: true })
})

function createPendingService(send?: (line: string) => number | void) {
  const service = new ConversationService()
  const request = { toolName: 'Read', input: { file_path: '/fixture' } }
  const session = {
    sdkSocket: send ? { send } : null,
    pendingOutbound: [] as string[],
    pendingPermissionRequests: new Map([['req-1', request]]),
    sdkMessages: [],
    outputCallbacks: [],
  }
  ;(service as any).sessions.set('session-1', session)
  return { service, session, request }
}

const permissionPayload = JSON.stringify({
  type: 'control_request', request_id: 'req-1',
  request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: '/fixture' } },
})

function answerInstance(service: ConversationService, instance: string) {
  return service.respondToPermission(
    'session-1', 'req-1', true, undefined, undefined, undefined, undefined, false, undefined, instance,
  )
}

function requireApprovalInstance(id: string | undefined): string {
  if (typeof id !== 'string' || !id) throw new Error('Expected a server-issued approval instance ID')
  return id
}

function installWorker(service: ConversationService, id: string, send: (line: string) => number | void) {
  ;(service as any).sessions.set(id, {
    teamWorker: { parentSessionId: 'session-1', teamName: id, name: 'sam' },
    sdkSocket: { send },
    pendingPermissionRequests: new Map(),
    pendingOutbound: [],
    outputCallbacks: [],
    sdkMessages: [],
  })
}

test('approval instance comes from the server and survives reconnect and UUID replay', () => {
  const { service, session } = createPendingService(() => 1)
  session.pendingPermissionRequests.clear()
  const requests: string[] = []
  service.onOutput('session-1', frame => requests.push(frame.request.request_instance_id))
  const frame = JSON.parse(permissionPayload)
  frame.uuid = 'same-frame'
  frame.request.request_instance_id = 'sdk-value'
  let admitted: string | undefined
  service.handleSdkPayload('session-1', JSON.stringify(frame), {
    canAcceptPermissionRequest(message) {
      admitted = message.request.request_instance_id
      return true
    },
  })
  service.detachSdkConnection('session-1', session.sdkSocket!)
  service.attachSdkConnection('session-1', { send: () => 1 })
  service.handleSdkPayload('session-1', JSON.stringify(frame))
  expect(admitted).toBeString()
  expect(admitted).not.toBe('sdk-value')
  expect(requests).toEqual([requireApprovalInstance(admitted)])
  expect(service.getPendingPermissionRequests('session-1', true)[0]?.requestInstanceId).toBe(admitted)
  expect(service.getPendingPermissionRequests('session-1')[0]).not.toHaveProperty('requestInstanceId')
  expect(service.getPendingPermissionToolName('session-1', 'req-1', 'sdk-value')).toBeUndefined()
  expect(service.getPendingPermissionToolName('session-1', 'req-1', admitted)).toBe('Read')
})

test.each(['prompt', 'process'])('approval instance rejects an old decision after replacing the %s', change => {
  const sent: string[] = []
  const { service, session } = createPendingService(line => sent.push(line))
  const ask = () => {
    service.handleSdkPayload('session-1', permissionPayload)
    return requireApprovalInstance(service.getPendingPermissionRequests('session-1', true)[0]?.requestInstanceId)
  }
  const first = ask()
  if (change === 'process') {
    ;(service as any).sessions.set('session-1', { ...session, pendingPermissionRequests: new Map() })
    expect(answerInstance(service, first)).toBe(false)
  }
  const current = ask()
  expect(current).toBeString()
  expect(current).not.toBe(first)
  expect(answerInstance(service, first)).toBe(false)
  expect(sent).toEqual([])
  expect(service.getPendingPermissionToolName('session-1', 'req-1', first)).toBeUndefined()
  expect(service.hasPendingPermissionRequest('session-1', 'req-1')).toBe(true)
  expect(answerInstance(service, current)).toBe(true)
  expect(answerInstance(service, current)).toBe(false)
  expect(service.hasPendingPermissionRequest('session-1', 'req-1')).toBe(false)
  expect(sent).toHaveLength(1)
  expect(JSON.parse(sent[0]!).response.request_id).toBe('req-1')
})

test('approval instance keeps worker identity on countdowns and ignores stale activity', async () => {
  const sent: string[] = []
  const { service, session } = createPendingService()
  session.pendingPermissionRequests.clear()
  const frames: Array<{ agent_id: string; request_instance_id: string }> = []
  service.onOutput('session-1', frame => frames.push(frame.request))
  const settings = spyOn(SettingsService.prototype, 'getUserSettings')
    .mockResolvedValue({ autoQuestion: { enabled: true, timeoutMinutes: 1 } })
  try {
    for (const worker of ['alpha', 'beta']) {
      installWorker(service, worker, () => sent.push(worker))
      service.handleSdkPayload(worker, JSON.stringify({
        type: 'control_request', request_id: worker,
        request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: {}, agent_id: 'wrong' },
      }))
    }
    await Promise.resolve()
    const [alpha, beta] = service.getPendingPermissionRequests('session-1', true)
    const alphaId = requireApprovalInstance(alpha?.requestInstanceId)
    const betaId = requireApprovalInstance(beta?.requestInstanceId)
    expect(alphaId).not.toBe(betaId)
    service.cancelAutoQuestionAnswer('session-1', 'beta', alphaId)
    expect(service.getPendingPermissionRequests('beta')[0]?.autoAnswerDeadline).toBeNumber()
    service.cancelAutoQuestionAnswer('session-1', 'beta', betaId)
    expect(service.getPendingPermissionRequests('beta')[0]?.autoAnswerDeadline).toBeNull()
    expect(frames.map(frame => frame.agent_id)).toEqual(['sam@alpha', 'sam@beta', 'sam@alpha', 'sam@beta', 'sam@beta'])
    for (const frame of frames) {
      expect(frame.request_instance_id).toBe(frame.agent_id === 'sam@alpha' ? alphaId : betaId)
    }
    expect(service.respondToPermission('session-1', 'beta', false)).toBe(true)
    expect(sent).toEqual(['beta'])
  } finally {
    settings.mockRestore()
    for (const holder of service['sessions'].values()) service['clearSessionAutoAnswerWaits'](holder)
  }
})

test('approval countdown cannot follow a synchronous worker cancellation to the lead or start a timer', async () => {
  const { service, session } = createPendingService()
  session.pendingPermissionRequests.clear()
  installWorker(service, 'worker', () => 1)
  const worker = service['sessions'].get('worker')!
  const observed: string[] = []
  service.onOutput('session-1', frame => observed.push(frame.type))
  service.onOutput('worker', frame => {
    if (typeof frame.request?.auto_answer_deadline === 'number') {
      service.handleSdkPayload('worker', JSON.stringify({ type: 'control_cancel_request', request_id: 'req-1' }))
    }
  })
  const settings = spyOn(SettingsService.prototype, 'getUserSettings')
    .mockResolvedValue({ autoQuestion: { enabled: true, timeoutMinutes: 1 } } as never)
  let question: ReturnType<typeof worker.pendingPermissionRequests.get>
  try {
    service.handleSdkPayload('worker', JSON.stringify({
      type: 'control_request', request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: {} },
    }))
    question = worker.pendingPermissionRequests.get('req-1')
    await Promise.resolve()
    expect(observed).toEqual(['control_request', 'control_cancel_request'])
    expect(question!.autoAnswerTimer).toBeUndefined()
    expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  } finally {
    settings.mockRestore()
    service['clearAutoAnswerWait'](question)
  }
})

test('a model change cannot cross an SDK reattachment while waiting to write', async () => {
  const sent: string[] = []
  const { service, session } = createPendingService(line => sent.push(line))
  const change = service.setModel('session-1', 'next', 1000, new AbortController().signal)
  expect(service.attachSdkConnection('session-1', { send: line => sent.push(line) })).toBe(true)
  await expect(change).rejects.toBeInstanceOf(ControlRequestNotSentError)
  expect(sent).toEqual([])
  expect(session.pendingOutbound).toEqual([])
  expect(session.outputCallbacks).toHaveLength(0)
})

test('a matching control ID alone cannot confirm a model change before approval', async () => {
  const sent: string[] = []
  const { service, session } = createPendingService(line => {
    sent.push(line)
    service.handleSdkPayload('session-1', JSON.stringify({
      type: 'control_response', response: { request_id: JSON.parse(line).request_id },
    }))
  })
  Object.assign(session, { runtimeSelection: { modelId: 'previous' } })
  await expect(service.setModel('session-1', 'next', 1000, new AbortController().signal))
    .rejects.toBeInstanceOf(ControlRequestOutcomeUnknownError)
  expect(sent).toHaveLength(1)
  expect(service.getSessionRuntimeSelection('session-1')?.modelId).toBe('previous')
  expect(session.outputCallbacks).toHaveLength(0)
})

for (const received of [false, true]) {
  test(`retains owner evidence when send throws ${received ? 'after receipt' : 'before receipt'} and never resubmits`, () => {
    let sends = 0
    const consumed: unknown[] = []
    const { service, session, request } = createPendingService(line => {
      sends++
      if (received) consumed.push(JSON.parse(line))
      throw new Error('fixture socket send failed')
    })
    expect(() => service.respondToPermission('session-1', 'req-1', true)).toThrow('fixture socket send failed')
    expect(session.pendingPermissionRequests.get('req-1')).toBe(request)
    expect(service.getPendingPermissionRequests('session-1')).toEqual([
      { requestId: 'req-1', toolName: 'Read', input: { file_path: '/fixture' } },
    ])
    expect(() => service.respondToPermission('session-1', 'req-1', false)).toThrow('outcome is uncertain')
    expect(sends).toBe(1)
    expect(consumed).toHaveLength(received ? 1 : 0)
    expect(session.pendingOutbound).toEqual([])
  })
}

test('SDK request replay cannot replace unresolved evidence or unlock resubmission', () => {
  let sends = 0
  const { service, session, request } = createPendingService(() => {
    sends++
    throw new Error('fixture send failed')
  })
  expect(() => service.respondToPermission('session-1', 'req-1', true)).toThrow()
  service.handleSdkPayload('session-1', permissionPayload)
  expect(session.pendingPermissionRequests.get('req-1')).toBe(request)
  expect(() => service.respondToPermission('session-1', 'req-1', true)).toThrow('outcome is uncertain')
  expect(sends).toBe(1)
})

test('worker parent and direct responses share the same uncertain owner', () => {
  let sends = 0
  let parentSends = 0
  const { service, session } = createPendingService(() => { parentSends++ })
  const child = {
    ...session,
    teamWorker: { parentSessionId: 'session-1', teamName: 'fixture', name: 'reader' },
    sdkSocket: { send() { sends++; throw new Error('worker send failed') } },
  }
  session.pendingPermissionRequests = new Map()
  ;(service as any).sessions.set('worker', child)
  expect(() => service.respondToPermission('session-1', 'req-1', true)).toThrow('worker send failed')
  expect(service.getPendingPermissionRequests('session-1')).toHaveLength(1)
  expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(true)
  expect(service.isPermissionResponsePending('worker', 'req-1')).toBe(true)
  expect(service.isPermissionResponsePending('session-1', 'other')).toBe(false)
  expect(() => service.respondToPermission('worker', 'req-1', true)).toThrow('outcome is uncertain')
  expect(() => service.respondToPermission('session-1', 'req-1', false)).toThrow('outcome is uncertain')
  expect(sends).toBe(1)
  expect(parentSends).toBe(0)
})

test('claims the owner before abort listeners or socket callbacks can submit again', () => {
  let sends = 0
  const { service, request } = createPendingService(() => {
    sends++
    expect(() => service.respondToPermission('session-1', 'req-1', false)).toThrow('outcome is uncertain')
  })
  const controller = new AbortController()
  let abortResult: unknown
  controller.signal.addEventListener('abort', () => {
    try { abortResult = service.respondToPermission('session-1', 'req-1', false) }
    catch (error) { abortResult = error }
  })
  Object.assign(request, { autoAnswerAbortController: controller })
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(true)
  expect(abortResult).toBeInstanceOf(Error)
  expect(sends).toBe(1)
})

test('successful responses clear pending and cannot be replayed or submitted again', () => {
  const sent: unknown[] = []
  const { service } = createPendingService(line => sent.push(JSON.parse(line)))
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(true)
  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  service.handleSdkPayload('session-1', permissionPayload)
  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  expect(service.respondToPermission('session-1', 'req-1', false)).toBe(false)
  expect(sent).toHaveLength(1)
})

test('approval continuity invalidates the old prompt before aborting its countdown', () => {
  const sent: string[] = []
  const { service, request } = createPendingService(line => sent.push(line))
  const controller = new AbortController()
  Object.assign(request, { toolName: 'AskUserQuestion', requestInstanceId: 'old', autoAnswerAbortController: controller })
  controller.signal.addEventListener('abort', () => { answerInstance(service, 'old') })
  service.handleSdkPayload('session-1', permissionPayload)
  expect(controller.signal.aborted).toBe(true)
  expect(sent).toEqual([])
  expect(service.respondToPermission('session-1', 'req-1', false)).toBe(true)
  expect(sent).toHaveLength(1)
})

test('approval activity cannot publish a stale deadline after an abort listener replaces the prompt', () => {
  const { service, request } = createPendingService()
  const controller = new AbortController()
  Object.assign(request, { toolName: 'AskUserQuestion', requestInstanceId: 'old', autoAnswerAbortController: controller })
  controller.signal.addEventListener('abort', () => service.handleSdkPayload('session-1', permissionPayload))
  const observed: string[] = []
  service.onOutput('session-1', frame => observed.push(frame.request.tool_name))
  service.cancelAutoQuestionAnswer('session-1', 'req-1', 'old')
  expect(observed).toEqual(['Read'])
  expect(service.getPendingPermissionToolName('session-1', 'req-1')).toBe('Read')
})

test.each(['abort', 'send'])('approval handoff isolates a replacement installed during %s', phase => {
  const sent: string[] = []
  const { service, session, request } = createPendingService(() => {
    sent.push('original')
    if (phase === 'send') replace()
    return -1
  })
  function replace() {
    ;(service as any).sessions.set('session-1', {
      ...session, pendingPermissionRequests: new Map(), permissionResponseRequestIds: new Set(),
      sdkSocket: { send: () => sent.push('replacement') },
    })
    service.handleSdkPayload('session-1', permissionPayload)
  }
  const controller = new AbortController()
  Object.assign(request, { toolName: 'AskUserQuestion', autoAnswerAbortController: controller })
  if (phase === 'abort') controller.signal.addEventListener('abort', replace)
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(phase === 'send')
  expect(service.hasPendingPermissionRequest('session-1', 'req-1')).toBe(true)
  expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(false)
  expect(service.respondToPermission('session-1', 'req-1', false)).toBe(true)
  expect(sent).toEqual(phase === 'send' ? ['original', 'replacement'] : ['replacement'])
})

test('approval owner cannot redirect a refusal to a replacement installed during admission', () => {
  const sent: string[] = []
  const { service, session } = createPendingService(line => sent.push(line))
  session.pendingPermissionRequests.clear()
  service.handleSdkPayload('session-1', permissionPayload, {
    canAcceptPermissionRequest() {
      ;(service as any).sessions.set('session-1', { ...session, pendingPermissionRequests: new Map() })
      service.handleSdkPayload('session-1', permissionPayload)
      return false
    },
  })
  expect(sent).toEqual([])
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(true)
  expect(sent).toHaveLength(1)
})

test.each(['control_cancel_request', 'control_response'])('approval owner forwards only the server instance for a synchronous %s', type => {
  const { service, session } = createPendingService()
  session.pendingPermissionRequests.clear()
  const terminal = type === 'control_response'
    ? { type, response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'deny' } } }
    : { type, request_id: 'req-1' }
  installWorker(service, 'worker', () => {
    service.handleSdkPayload('worker', JSON.stringify({ ...terminal, request_instance_id: 'sdk-value' }))
    return -1
  })
  service.handleSdkPayload('worker', permissionPayload)
  const instance = requireApprovalInstance(service.getPendingPermissionRequests('session-1', true)[0]?.requestInstanceId)
  const observed: unknown[] = []
  service.onOutput('session-1', frame => observed.push(frame))
  service.onOutput('worker', frame => observed.push(frame))
  expect(answerInstance(service, instance)).toBe(false)
  const expected = { ...terminal, request_instance_id: instance }
  expect(observed).toEqual([expected, expected])
  expect(service.hasPendingPermissionRequest('session-1', 'req-1')).toBe(false)
  expect(service.respondToPermission('worker', 'req-1', false)).toBe(false)
})

test('a successful SDK send only retires the request it claimed', () => {
  const replacement = { toolName: 'Read', input: { file_path: '/replacement' } }
  let sends = 0
  const { service, session } = createPendingService(() => {
    sends++
    service.handleSdkPayload('session-1', permissionPayload)
    expect(session.pendingPermissionRequests.get('req-1')?.input.file_path).toBe('/fixture')
    session.pendingPermissionRequests.set('req-1', replacement)
    return -1
  })
  service.respondToPermission('session-1', 'req-1', true)
  expect(session.pendingPermissionRequests.get('req-1')).toBe(replacement)
  expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(true)
  expect(() => service.respondToPermission('session-1', 'req-1', true)).toThrow('outcome is uncertain')
  expect(sends).toBe(1)
})

test.each(['worker', 'lead'])('a shared ID cannot redirect a decision or activity to the first worker (%s)', async second => {
  const sent: string[] = []
  const { service, session } = createPendingService(() => { sent.push('lead') })
  session.pendingPermissionRequests.clear()
  const sessions = (service as any).sessions
  const settings = spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ autoQuestion: { enabled: true, timeoutMinutes: 1 } } as never)
  const payload = JSON.stringify({
    type: 'control_request', request_id: 'req-1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: {} },
  })
  const otherId = second === 'worker' ? 'beta' : 'session-1'
  try {
    for (const id of ['alpha', otherId]) {
      if (id !== 'session-1') sessions.set(id, {
        ...session, pendingPermissionRequests: new Map(), sdkSocket: { send() { sent.push(id) } },
        teamWorker: { parentSessionId: 'session-1', teamName: id, name: 'sam' },
      })
      service.handleSdkPayload(id, payload)
    }
    await Promise.resolve()
    service.cancelAutoQuestionAnswer('session-1', 'req-1')
    expect(service.getPendingPermissionRequests('session-1').map(row => row.autoAnswerDeadline))
      .toEqual([expect.any(Number), expect.any(Number)])
    expect(service.getPendingPermissionToolName('session-1', 'req-1')).toBeUndefined()
    expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(true)
    expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
    expect(sent).toEqual([])
    expect(service.respondToPermission('alpha', 'req-1', false)).toBe(true)
    sessions.delete('alpha')
    expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
    expect(service.getPendingPermissionRequests('session-1')).toHaveLength(1)
    expect(sent).toEqual(['alpha'])
  } finally {
    settings.mockRestore()
    for (const holder of sessions.values()) (service as any).clearSessionAutoAnswerWaits(holder)
  }
})

test('a stop refusal belongs to the sending SDK even when a worker is waiting on the same ID', () => {
  const sent: string[] = []
  const { service, session } = createPendingService(() => { sent.push('lead') })
  ;(service as any).sessions.set('worker', {
    ...session, teamWorker: { parentSessionId: 'session-1', teamName: 'fixture', name: 'reader' },
    sdkSocket: { send() { sent.push('worker') } },
  })
  session.pendingPermissionRequests = new Map()
  service.handleSdkPayload('session-1', permissionPayload, { canAcceptPermissionRequest: () => false })
  expect(service.getPendingPermissionRequests('worker')).toHaveLength(1)
  expect(sent).toEqual(['lead'])
})

test('a surviving worker keeps only the unambiguous lead decisions after the lead exits', () => {
  const sent: string[] = []
  const { service, session } = createPendingService()
  const sessions = (service as any).sessions
  sessions.set('worker', {
    ...session, pendingPermissionRequests: new Map(),
    teamWorker: { parentSessionId: 'session-1', teamName: 'fixture', name: 'reader' },
    sdkSocket: { send(line: string) { sent.push(JSON.parse(line).response.request_id) } },
  })
  service.handleSdkPayload('worker', permissionPayload)
  service.handleSdkPayload('worker', permissionPayload.replace('req-1', 'unique'))
  const pending = service.getPendingPermissionRequests('worker', true)
  sessions.delete('session-1')
  expect(service.getPendingPermissionRequests('session-1', true)).toEqual(pending)
  service.handleSdkPayload('worker', permissionPayload)
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
  expect(service.respondToPermission('session-1', 'unique', true)).toBe(true)
  expect(service.respondToPermission('worker', 'req-1', false)).toBe(true)
  expect(sent).toEqual(['unique', 'req-1'])
})

test('a dropped approval can be answered again but backpressure consumes exactly one response', () => {
  const attempts: string[] = []
  const { service, session, request } = createPendingService(line => {
    attempts.push(JSON.parse(line).response.response.behavior)
    return attempts.length === 1 ? 0 : -1
  })
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
  expect(session.pendingPermissionRequests.get('req-1')).toBe(request)
  expect(session.pendingOutbound).toEqual([])
  expect(service.respondToPermission('session-1', 'req-1', false)).toBe(true)
  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
  expect(attempts).toEqual(['allow', 'deny'])
})

test('an explicitly dropped queued decision stays ahead of subsequent frames on reattach', () => {
  const { service, session } = createPendingService()
  expect(service.respondToPermission('session-1', 'req-1', false)).toBe(true)
  session.pendingOutbound.push('next')
  const queued = session.pendingOutbound.slice()
  let attached = 0
  Object.assign(session, { resolveSdkAttached: () => { attached++ } })
  const first: string[] = []
  expect(service.attachSdkConnection('session-1', { send(line) {
    first.push(line)
    return 0
  } })).toBe(false)
  expect(attached).toBe(0)
  expect(session.sdkSocket).toBeNull()
  expect(first).toEqual([queued[0]!])
  expect(session.pendingOutbound).toEqual(queued)
  const received: string[] = []
  expect(service.attachSdkConnection('session-1', { send(line) {
    received.push(line)
    return -1
  } })).toBe(true)
  expect(attached).toBe(1)
  expect(received).toEqual(queued)
  expect(session.pendingOutbound).toEqual([])
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
})

test('queued acceptance clears pending and delivers only once when the socket attaches', () => {
  const { service, session } = createPendingService()
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(true)
  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  expect(session.pendingOutbound).toHaveLength(1)
  expect(service.respondToPermission('session-1', 'req-1', false)).toBe(false)
  const sent: string[] = []
  expect(service.attachSdkConnection('session-1', { send: line => { sent.push(line) } })).toBe(true)
  expect(sent).toHaveLength(1)
  expect(JSON.parse(sent[0]!).response.response.behavior).toBe('allow')
  expect(session.pendingOutbound).toEqual([])
})

test('completed worker responses do not fall through to the parent on duplicates', () => {
  let sends = 0
  const { service, session } = createPendingService(() => { sends++ })
  ;(service as any).sessions.set('worker', {
    ...session,
    teamWorker: { parentSessionId: 'session-1', teamName: 'fixture', name: 'reader' },
  })
  session.pendingPermissionRequests = new Map()
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(true)
  expect(service.respondToPermission('session-1', 'req-1', false)).toBe(false)
  expect(sends).toBe(1)
})

for (const terminal of [
  { type: 'control_cancel_request', request_id: 'req-1' },
  { type: 'control_response', request_id: 'req-1' },
  { type: 'control_response', response: { request_id: 'req-1' } },
]) {
  test(`authoritative ${JSON.stringify(terminal)} clears pending without unlocking sends`, () => {
    let sends = 0
    const { service } = createPendingService(() => { sends++; throw new Error('fixture send failed') })
    expect(() => service.respondToPermission('session-1', 'req-1', true)).toThrow()
    service.handleSdkPayload('session-1', JSON.stringify(terminal))
    expect(service.getPendingPermissionRequests('session-1')).toEqual([])
    service.handleSdkPayload('session-1', permissionPayload)
    expect(service.getPendingPermissionRequests('session-1')).toEqual([])
    expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
    expect(sends).toBe(1)
  })
}

test('Stop rejects an unregistered request once without creating replayable pending state', () => {
  const sent: any[] = []
  const { service, session } = createPendingService(line => { sent.push(JSON.parse(line)) })
  session.pendingPermissionRequests.clear()
  for (let i = 0; i < 2; i++) {
    service.handleSdkPayload('session-1', permissionPayload, { canAcceptPermissionRequest: () => false })
  }
  expect(sent).toHaveLength(1)
  expect(sent[0].response.response.behavior).toBe('deny')
  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  expect(session.sdkMessages).toEqual([])
})

test('missing sessions still return false', () => {
  expect(new ConversationService().respondToPermission('missing', 'req-1', true)).toBe(false)
})

test('approval instance follows an automatic answer to its receipt', async () => {
  const sent: string[] = []
  const { service, session, request } = createPendingService(line => sent.push(line))
  Object.assign(request, {
    toolName: 'AskUserQuestion', requestInstanceId: 'automatic',
    input: { questions: [{ question: 'Scope', options: [{ label: 'Local' }, { label: 'Global' }] }] },
  })
  const observed: unknown[] = []
  service.onOutput('session-1', event => observed.push(event))
  const settings = spyOn(SettingsService.prototype, 'getUserSettings')
    .mockResolvedValue({ autoQuestion: { enabled: true, timeoutMinutes: 1 } } as never)
  const history = spyOn(sessionService, 'getSessionHistoryPage').mockResolvedValue({ messages: [{ type: 'user', content: 'Choose local.' }] } as never)
  const launch = spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
  const decision = spyOn(questionDecision, 'decideAutoQuestionAnswers').mockResolvedValue({ Scope: 'Local' })
  try {
    await (service as any).autoAnswerQuestion('session-1', session, 'req-1', request)
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0]!).response.request_id).toBe('req-1')
    expect(observed).toEqual([{
      type: 'control_response', request_instance_id: 'automatic',
      response: { request_id: 'req-1', response: { behavior: 'allow' } },
    }])
    expect(service.hasPendingPermissionRequest('session-1', 'req-1')).toBe(false)
  } finally {
    settings.mockRestore()
    history.mockRestore()
    launch.mockRestore()
    decision.mockRestore()
  }
})

test.each(['uncertain', 'dropped'])('%s automatic answers retain pending without repeating model decisions or losing their marker', async outcome => {
  const settings = spyOn(SettingsService.prototype, 'getUserSettings').mockResolvedValue({ autoQuestion: { enabled: true, timeoutMinutes: 1 } } as never)
  const history = spyOn(sessionService, 'getSessionHistoryPage').mockResolvedValue({ messages: [{ type: 'user', content: 'Choose local scope.' }] } as never)
  const launch = spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
  const decision = spyOn(questionDecision, 'decideAutoQuestionAnswers').mockResolvedValue({ Scope: 'Local' })
  const warning = spyOn(console, 'warn').mockImplementation(() => {})
  const sent: any[] = []
  const { service, session, request } = createPendingService(line => {
    sent.push(JSON.parse(line))
    if (outcome === 'dropped') return sent.length === 1 ? 0 : -1
    throw new Error('fixture send failed after receipt')
  })
  const observed: unknown[] = []
  service.onOutput('session-1', event => observed.push(event))
  Object.assign(request, {
    toolName: 'AskUserQuestion',
    autoAnswerDeadline: Date.now() - 1,
    input: { questions: [{ question: 'Scope', options: [{ label: 'Local', description: 'Local scope' }, { label: 'Global', description: 'Global scope' }] }], metadata: { source: 'fixture' } },
  })
  try {
    await (service as any).autoAnswerQuestion('session-1', session, 'req-1', request)
    expect(service.getPendingPermissionRequests('session-1')).toMatchObject([{ requestId: 'req-1', autoAnswerDeadline: null }])
    expect(observed).toEqual([expect.objectContaining({
      type: 'control_request', request_id: 'req-1',
      request: expect.objectContaining({ auto_answer_deadline: null, input: request.input }),
    })])
    expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(outcome === 'uncertain')
    expect(sent[0].response.response.updatedInput.metadata).toEqual({ source: 'fixture', autoAnswered: true })
    service.refreshAutoQuestionSettings()
    await (service as any).scheduleAutoQuestionAnswer('session-1', session, 'req-1', request)
    await (service as any).autoAnswerQuestion('session-1', session, 'req-1', request)
    expect((request as any).autoAnswerTimer).toBeUndefined()
    expect(decision).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(1)
    if (outcome === 'dropped') {
      service.handleSdkPayload('session-1', JSON.stringify({
        type: 'control_request', request_id: 'req-1',
        request: { subtype: 'can_use_tool', tool_name: request.toolName, input: request.input },
      }))
      await Promise.resolve()
      expect(service.getPendingPermissionRequests('session-1')[0]?.autoAnswerDeadline).toBeNull()
      expect(service.respondToPermission('session-1', 'req-1', false)).toBe(true)
      expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
      expect(sent.map(frame => frame.response.response.behavior)).toEqual(['allow', 'deny'])
    }
  } finally {
    ;(service as any).clearAutoAnswerWait(request)
    ;(service as any).clearAutoAnswerWait(session.pendingPermissionRequests.get('req-1'))
    settings.mockRestore()
    history.mockRestore()
    launch.mockRestore()
    decision.mockRestore()
    warning.mockRestore()
  }
})

test.each(['throw', 'drop'])('an SDK terminal received inside a failed send cannot resurrect the question (%s)', outcome => {
  const cancel = { type: 'control_cancel_request', request_id: 'req-1' }
  const { service, request } = createPendingService(() => {
    service.handleSdkPayload('session-1', JSON.stringify(cancel))
    if (outcome === 'drop') return 0
    throw new Error('late failure')
  })
  Object.assign(request, { toolName: 'AskUserQuestion', autoAnswerDeadline: Date.now() })
  const observed: unknown[] = []
  service.onOutput('session-1', event => observed.push(event))
  const respond = () => service.respondToPermission('session-1', 'req-1', true)
  if (outcome === 'throw') expect(respond).toThrow('late failure')
  else expect(respond()).toBe(false)
  service.handleSdkPayload('session-1', permissionPayload)
  expect(observed).toEqual([cancel])
  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(false)
})

test('a refreshed question preserves manual control and replaces the input used to check late attachments', () => {
  const { service, session, request } = createPendingService(() => 0)
  Object.assign(request, { toolName: 'AskUserQuestion', input: { version: 1 } })
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
  service.handleSdkPayload('session-1', JSON.stringify({
    type: 'control_request', request_id: 'req-1',
    request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { version: 2 } },
  }))
  expect(session.pendingPermissionRequests.get('req-1')?.input).not.toBe(request.input)
  expect(service.getPendingPermissionRequests('session-1')).toMatchObject([{
    requestId: 'req-1', input: { version: 2 }, autoAnswerDeadline: null,
  }])
})

test.each(['timeout', 'replacement'])('an automatic decision leaves the live question actionable after %s', async outcome => {
  const checked = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const enabled = { autoQuestion: { enabled: true, timeoutMinutes: 1 } } as never
  const settings = spyOn(SettingsService.prototype, 'getUserSettings')
    .mockResolvedValueOnce(enabled)
    .mockImplementationOnce(async () => {
      checked.resolve()
      await resume.promise
      return enabled
    })
  const history = spyOn(sessionService, 'getSessionHistoryPage').mockResolvedValue({ messages: [{ type: 'user', content: 'Choose local.' }] } as never)
  const launch = spyOn(sessionService, 'getSessionLaunchInfo').mockResolvedValue(null)
  // The decision service returns null on model timeout, before SDK delivery.
  const decision = spyOn(questionDecision, 'decideAutoQuestionAnswers')
    .mockResolvedValue(outcome === 'timeout' ? null : { Scope: 'Local' })
  const sent: string[] = []
  const { service, session, request } = createPendingService(line => sent.push(line))
  Object.assign(request, {
    toolName: 'AskUserQuestion',
    input: { questions: [{ question: 'Scope', options: [{ label: 'Local' }, { label: 'Global' }] }] },
  })
  const deciding = (service as any).autoAnswerQuestion('session-1', session, 'req-1', request)
  try {
    if (outcome === 'replacement') {
      await checked.promise
      const replacement = { ...session, pendingPermissionRequests: new Map([['req-1', { ...request, input: {} }]]) }
      ;(service as any).sessions.set('session-1', replacement)
    }
    resume.resolve()
    await deciding
    expect(sent).toEqual([])
    expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(false)
    expect(service.getPendingPermissionRequests('session-1')).toMatchObject([{ requestId: 'req-1', toolName: 'AskUserQuestion' }])
    expect(service.respondToPermission('session-1', 'req-1', false)).toBe(true)
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0]!).response.response.behavior).toBe('deny')
  } finally {
    resume.resolve()
    await deciding
    settings.mockRestore()
    history.mockRestore()
    launch.mockRestore()
    decision.mockRestore()
  }
})

test('a local approval and its SDK echo do not publish another outcome', () => {
  const sent: string[] = []
  const { service } = createPendingService(line => sent.push(line))
  const observed: unknown[] = []
  service.onOutput('session-1', event => observed.push(event))

  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(true)
  service.handleSdkPayload('session-1', sent[0]!)
  // The submitting client already broadcast its decision. A separate SDK
  // command still has to reach its own waiting callback.
  const command = { type: 'control_response', response: { request_id: 'set-model' } }
  service.handleSdkPayload('session-1', JSON.stringify(command))
  expect(observed).toEqual([command])
})

test('a cancelled prompt cannot reopen or settle again without a frame UUID', () => {
  const { service } = createPendingService()
  const observed: unknown[] = []
  service.onOutput('session-1', event => observed.push(event))
  const cancel = { type: 'control_cancel_request', request_id: 'req-1' }

  service.handleSdkPayload('session-1', JSON.stringify(cancel))
  service.handleSdkPayload('session-1', permissionPayload)
  service.handleSdkPayload('session-1', JSON.stringify(cancel))

  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
  expect(observed).toEqual([cancel])
  expect(service.respondToPermission('session-1', 'req-1', true)).toBe(false)
})

test('the lead sees only the matching worker resolution, including after uncertain delivery', () => {
  const { service, session, request } = createPendingService(() => { throw new Error('lost acknowledgement') })
  const worker = {
    ...session, outputCallbacks: [],
    teamWorker: { parentSessionId: 'session-1', teamName: 'fixture', name: 'reader' },
  }
  session.pendingPermissionRequests = new Map()
  worker.pendingPermissionRequests.set('other', request)
  ;(service as any).sessions.set('worker', worker)
  const observed: unknown[] = []
  service.onOutput('session-1', event => observed.push(event))
  expect(() => service.respondToPermission('session-1', 'req-1', false)).toThrow('lost acknowledgement')

  const response = { type: 'control_response', response: {
    subtype: 'success', request_id: 'req-1',
    response: { behavior: 'deny', message: 'private', contentBlocks: [{ type: 'image' }] },
  } }
  service.handleSdkPayload('worker', JSON.stringify({ type: 'control_response', request_id: 'set-model' }))
  service.handleSdkPayload('worker', JSON.stringify(response))
  service.handleSdkPayload('worker', JSON.stringify(response))
  expect(service.getPendingPermissionRequests('session-1').map(entry => entry.requestId)).toEqual(['other'])
  expect(service.isPermissionResponsePending('session-1', 'req-1')).toBe(false)
  const cancel = { type: 'control_cancel_request', request_id: 'other' }
  service.handleSdkPayload('worker', JSON.stringify(cancel))
  expect(observed).toEqual([
    { type: 'control_response', response: { subtype: 'success', request_id: 'req-1', response: { behavior: 'deny' } } },
    cancel,
  ])
  expect(service.getPendingPermissionRequests('session-1')).toEqual([])
})

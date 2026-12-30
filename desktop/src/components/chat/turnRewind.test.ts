import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sessionsApi } from '../../api/sessions'
import { endConnection } from '../../api/connectionLifetime'
import { wsManager } from '../../api/websocket'
import { t } from '../../i18n'
import * as phone from '../../lib/phoneWorkspace'
import { createDefaultSessionState, useChatStore } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useWorkspaceReviewStore } from '../../stores/workspaceReviewStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import {
  captureRewindState, describeRewindResult, previewTurnRewind, rewindToTurnCheckpoint, RewindTargetChangedError,
} from './turnRewind'

beforeEach(() => {
  useChatStore.setState({ sessions: { lead: { ...createDefaultSessionState(), connectionState: 'connected', connectionSnapshotReady: true } } })
})

afterEach(() => {
  const timer = useChatStore.getState().sessions.lead?.elapsedTimer
  if (timer) clearInterval(timer)
  vi.restoreAllMocks()
  // A review update copies spied actions into a new Zustand snapshot.
  useWorkspaceReviewStore.setState(useWorkspaceReviewStore.getInitialState(), true)
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
  useChatStore.setState({ sessions: {} })
})

it.each([
  { target: { targetUserMessageId: 'u', userMessageIndex: 1, userMessageCount: 2 } },
  { target: { targetUserMessageId: 'u', userMessageIndex: 0, userMessageCount: 0 } },
  { previewToken: ' ' },
  { code: { available: true, filesChanged: [null] } },
])('rejects an inconsistent rewind preview before a commit (%o)', async change => {
  const checkpointTarget = { targetUserMessageId: 'u', userMessageIndex: 0 }
  vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    target: { ...checkpointTarget, userMessageCount: 1 },
    conversation: { messagesRemoved: 1 },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
    ...change,
  } as Awaited<ReturnType<typeof sessionsApi.rewind>>)
  await expect(previewTurnRewind('lead', { checkpointTarget, expectedContent: 'original' }))
    .rejects.toBeInstanceOf(RewindTargetChangedError)
})

it('rejects incorrect removed ids without changing the review tabs', async () => {
  const target = { targetUserMessageId: 'u', userMessageIndex: 0, userMessageCount: 1 }
  vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    target, mode: 'conversation', conversation: { messagesRemoved: 2, removedMessageIds: ['u', ''] },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
  })
  const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
  await expect(rewindToTurnCheckpoint('lead', { checkpointTarget: target, expectedContent: 'original' }, 'conversation'))
    .rejects.toBeInstanceOf(RewindTargetChangedError)
  expect(prune).not.toHaveBeenCalled()
})

it('rejects a preview when a CLI session is rebound to read-only file review', async () => {
  const source = captureRewindState('lead')
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('unexpected preview'))
  useChatStore.getState().handleServerMessage('lead', { type: 'antigravity_session', state: 'active' })
  await expect(previewTurnRewind('lead', {
    source, checkpointTarget: { targetUserMessageId: 'u', userMessageIndex: 0 }, expectedContent: 'old',
  })).rejects.toBeInstanceOf(RewindTargetChangedError)
  expect(rewind).not.toHaveBeenCalled()
})

it('rechecks the execution binding after a targeted Stop is accepted', async () => {
  const lead = useChatStore.getState().sessions.lead!
  useChatStore.setState({ sessions: { lead: { ...lead, chatState: 'thinking', stopTurnId: 'A' } } })
  const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('unexpected commit'))
  const request = rewindToTurnCheckpoint('lead', {
    source: captureRewindState('lead'),
    checkpointTarget: { targetUserMessageId: 'u', userMessageIndex: 0 }, expectedContent: 'old',
  }, 'conversation')
  expect(send).toHaveBeenCalledExactlyOnceWith('lead', {
    type: 'stop_generation', target: { sessionId: 'lead', turnId: 'A', forRewind: true },
  })
  const store = useChatStore.getState()
  store.handleServerMessage('lead', { type: 'stop_accepted' })
  store.handleServerMessage('lead', { type: 'antigravity_session', state: 'active' })
  await expect(request).rejects.toThrow(t('chat.stopTargetChanged'))
  expect(rewind).not.toHaveBeenCalled()
})

it('does not rewind a still-running CLI from an idle chat', async () => {
  const lead = useChatStore.getState().sessions.lead!
  useChatStore.setState({ sessions: { lead: { ...lead, cliRunState: 'running' } } })
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('unexpected commit'))
  await expect(rewindToTurnCheckpoint('lead', {
    source: captureRewindState('lead'),
    checkpointTarget: { targetUserMessageId: 'u', userMessageIndex: 0 }, expectedContent: 'old',
  }, 'conversation')).rejects.toThrow()
  expect(rewind).not.toHaveBeenCalled()
})

it('does not commit from a panel that lost its workspace after preview', async () => {
  const source = captureRewindState('lead')
  const previous = useSessionStore.getState().sessions
  const rewind = vi.spyOn(sessionsApi, 'rewind')
  try {
    useSessionStore.setState({ sessions: [{ id: 'lead', workDirExists: false } as typeof previous[number]] })
    await expect(rewindToTurnCheckpoint('lead', {
      source, checkpointTarget: { targetUserMessageId: 'u', userMessageIndex: 0 }, expectedContent: 'old',
    }, 'conversation')).rejects.toThrow()
    expect(rewind).not.toHaveBeenCalled()
  } finally {
    useSessionStore.setState({ sessions: previous })
  }
})

it.each(['local', 'lan', 'remote'])('uses the %s workspace rewind contract and preserves the review boundary', async host => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.remote = host === 'remote'
  if (host === 'local') workspace.projectRoot = '/project'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 3 }
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    mode: host === 'local' ? 'conversation' : 'both',
    target: { ...checkpointTarget, userMessageCount: 4 },
    conversation: { messagesRemoved: 2, removedMessageIds: ['prompt', 'reply'] },
    code: { available: true, filesChanged: ['file.ts'], insertions: 1, deletions: 0 },
  })
  const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
  const result = await rewindToTurnCheckpoint('lead', { checkpointTarget, expectedContent: ' original ' }, 'both')
  expect(rewind).toHaveBeenCalledExactlyOnceWith('lead', host === 'local'
    ? { targetUserMessageId: 'prompt', expectedContent: ' original ', mode: 'conversation' }
    : { ...checkpointTarget, expectedContent: ' original ', mode: 'both' })
  expect(prune).toHaveBeenCalledExactlyOnceWith('lead', 3)
  expect(describeRewindResult(result, 'both', key => key).message)
    .toBe(host === 'local' ? 'chat.rewindSuccessConversationOnly' : 'chat.rewindSuccessWithCode')
})

it.each([
  { id: 'other', messagesRemoved: 2 },
  { id: 'prompt', messagesRemoved: 0 },
  { id: 'prompt', messagesRemoved: 2, removedMessageIds: ['prompt'] },
])('keeps reviews intact on an inconsistent rewind receipt %o', async ({ id, messagesRemoved, removedMessageIds }) => {
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 0 }
  vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    target: { targetUserMessageId: id, userMessageIndex: 0, userMessageCount: 1 },
    conversation: { messagesRemoved, removedMessageIds },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
  })
  const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
  await expect(rewindToTurnCheckpoint('lead', { checkpointTarget, expectedContent: 'original' }, 'conversation'))
    .rejects.toBeInstanceOf(RewindTargetChangedError)
  expect(sessionsApi.rewind).toHaveBeenCalledOnce()
  expect(prune).not.toHaveBeenCalled()
})

it('does not clear the next host’s reviews when a rewind outlives its connection', async () => {
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 0 }
  vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    target: { ...checkpointTarget, userMessageCount: 1 },
    conversation: { messagesRemoved: 2 },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
  })
  const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
  const pending = rewindToTurnCheckpoint('lead', { checkpointTarget, expectedContent: 'original' }, 'conversation')
  endConnection()
  await expect(pending).rejects.toBeInstanceOf(RewindTargetChangedError)
  expect(sessionsApi.rewind).toHaveBeenCalledOnce()
  expect(prune).not.toHaveBeenCalled()
})

it('accepts a desktop receipt with removed ids from before the mode was echoed', async () => {
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 0 }
  const receipt = {
    target: { ...checkpointTarget, userMessageCount: 1 },
    conversation: { messagesRemoved: 2, removedMessageIds: ['prompt', 'reply'] },
    code: { available: true, filesChanged: ['file.ts'], insertions: 1, deletions: 0 },
  }
  vi.spyOn(sessionsApi, 'rewind').mockResolvedValue(receipt)
  await expect(rewindToTurnCheckpoint('lead', { checkpointTarget, expectedContent: 'original' }, 'both')).resolves.toEqual(receipt)
})

it.each([['', 'original'], ['prompt', '  ']] as const)('refuses an incomplete local selector before stopping the turn', async (id, content) => {
  const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
  workspace.projectRoot = '/project'
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  useChatStore.setState({ sessions: { lead: { ...createDefaultSessionState(), chatState: 'thinking' } } })
  const stop = vi.spyOn(useChatStore.getState(), 'stopGeneration').mockReturnValue(false)
  const rewind = vi.spyOn(sessionsApi, 'rewind')
  await expect(rewindToTurnCheckpoint('lead', {
    checkpointTarget: { targetUserMessageId: id, userMessageIndex: 0 }, expectedContent: content,
  }, 'conversation')).rejects.toThrow()
  expect(stop).not.toHaveBeenCalled()
  expect(rewind).not.toHaveBeenCalled()
})

it.each(['same host', 'changed host'])('binds a targeted stop to the preview and the transcript tail on the %s', async host => {
  const workspace = vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 0, userMessageCount: 2 }
  const receipt = {
    target: checkpointTarget, lastUserMessageId: 'tail',
    conversation: { messagesRemoved: 3, removedMessageIds: ['prompt', 'reply', 'tail'] },
    code: { available: true, filesChanged: ['page.ts'], insertions: 1, deletions: 0 },
  }
  const rewind = vi.spyOn(sessionsApi, 'rewind')
    .mockResolvedValueOnce({ ...receipt, previewToken: 'verified', restoreRevision: 'reviewed-files' })
    .mockResolvedValueOnce({ ...receipt, mode: 'both' })
  const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
  useChatStore.setState({ sessions: { lead: {
    ...createDefaultSessionState(), connectionState: 'connected', connectionSnapshotReady: true,
    chatState: 'thinking', stopTurnId: 'turn-A',
  } } })
  const source = captureRewindState('lead')
  const request = { checkpointTarget, expectedContent: 'Review this', source }
  const preview = await previewTurnRewind('lead', request)
  const selector = {
    targetUserMessageId: 'prompt', userMessageIndex: 0, expectedContent: request.expectedContent, expectedUserMessageCount: 2,
  }
  expect(rewind).toHaveBeenCalledExactlyOnceWith('lead', { ...selector, dryRun: true })
  const commit = rewindToTurnCheckpoint('lead', {
    ...request, previewToken: preview.previewToken, restoreRevision: preview.restoreRevision,
  }, 'both')
  expect(send).toHaveBeenCalledExactlyOnceWith('lead', {
    type: 'stop_generation', target: { sessionId: 'lead', turnId: 'turn-A', forRewind: true },
  })
  expect(rewind).toHaveBeenCalledOnce()
  if (host === 'changed host') workspace.mockReturnValue(new phone.PhoneWorkspace({ postMessage: vi.fn() }))
  useChatStore.getState().handleServerMessage('lead', { type: 'stop_accepted' })
  if (host === 'changed host') {
    await expect(commit).rejects.toThrow()
    expect(rewind).toHaveBeenCalledOnce()
    expect(prune).not.toHaveBeenCalled()
    return
  }
  await commit
  expect(rewind).toHaveBeenCalledTimes(2)
  expect(rewind).toHaveBeenLastCalledWith('lead', {
    ...selector, expectedLastUserMessageId: 'tail', previewToken: 'verified',
    expectedRestoreRevision: 'reviewed-files', stoppedTurnId: 'turn-A', mode: 'both',
  })
  expect(prune).toHaveBeenCalledExactlyOnceWith('lead', 0)
})

it.each(['wrong target', 'partial receipt'])('leaves review state intact for a %s from the desktop', async problem => {
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 0, userMessageCount: 1 }
  vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    target: problem === 'wrong target' ? { ...checkpointTarget, targetUserMessageId: 'other' } : checkpointTarget,
    conversation: { messagesRemoved: 2, ...(problem === 'partial receipt' && { removedMessageIds: ['prompt'] }) },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
  })
  const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
  const clear = vi.spyOn(useWorkspaceReviewStore.getState(), 'clearTurnReviews')
  await expect(rewindToTurnCheckpoint('lead', { checkpointTarget, expectedContent: 'Review this' }, 'conversation'))
    .rejects.toBeInstanceOf(RewindTargetChangedError)
  expect(prune).not.toHaveBeenCalled()
  expect(clear).not.toHaveBeenCalled()
})

it.each(['accepted', 'refused', 'disconnected'] as const)('waits for a targeted Stop before rewinding when %s', async outcome => {
  vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 1 }
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    target: { ...checkpointTarget, userMessageCount: 2 },
    conversation: { messagesRemoved: 2 },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
  })
  useChatStore.setState({ sessions: { lead: {
    ...createDefaultSessionState(), connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A',
  } } })
  const result = rewindToTurnCheckpoint('lead', {
    checkpointTarget, expectedContent: 'Review this', restoreRevision: 'preview-before-stop',
  }, 'both')
  expect(rewind).not.toHaveBeenCalled()
  if (outcome === 'accepted') {
    useChatStore.getState().handleServerMessage('lead', { type: 'stop_accepted' })
    await result
    expect(rewind).toHaveBeenCalledTimes(1)
    expect(rewind).toHaveBeenCalledWith('lead', expect.objectContaining({
      stoppedTurnId: 'A', expectedRestoreRevision: 'preview-before-stop',
    }))
  } else {
    if (outcome === 'disconnected') useChatStore.getState().disconnectSession('lead')
    else useChatStore.getState().handleServerMessage('lead', {
      type: 'error', code: 'STOP_TARGET_CHANGED', message: 'Changed',
    })
    await expect(result).rejects.toThrow(t(outcome === 'disconnected' ? 'chat.stopUnavailable' : 'chat.stopTargetChanged'))
    expect(rewind).not.toHaveBeenCalled()
  }
})

it.each(['replacement', 'new approval', 'after acceptance'] as const)(
  'does not rewind or clear an approval when the target changes (%s)',
  async (change) => {
    const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
    const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('unexpected rewind'))
    const session = { ...createDefaultSessionState(), connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A' } as const
    useChatStore.setState({ sessions: { lead: session } })
    const store = useChatStore.getState()
    const result = rewindToTurnCheckpoint('lead', {
      checkpointTarget: { targetUserMessageId: 'prompt', userMessageIndex: 0 }, expectedContent: 'Review this',
    }, 'conversation')
    expect(send).toHaveBeenCalledExactlyOnceWith('lead', {
      type: 'stop_generation', target: { sessionId: 'lead', turnId: 'A', forRewind: true },
    })
    if (change === 'after acceptance') store.handleServerMessage('lead', { type: 'stop_accepted' })
    if (change !== 'new approval') store.handleServerMessage('lead', { type: 'status', state: 'thinking', stopTurnId: 'B' })
    store.handleServerMessage('lead', { type: 'permission_request', requestId: 'new', toolName: 'Read', input: {} })
    if (change !== 'after acceptance') store.handleServerMessage('lead', { type: 'stop_accepted' })
    await expect(result).rejects.toThrow()
    expect(rewind).not.toHaveBeenCalled()
    expect(store.getSession('lead').pendingStop).toBeUndefined()
    expect(store.getSession('lead').pendingPermission?.requestId).toBe('new')
    expect(store.getSession('lead').stopTurnId).toBe(change === 'new approval' ? 'A' : 'B')
  },
)

it('does not expand a delayed confirmation to an anonymous live Stop', async () => {
  const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('unexpected rewind'))
  useChatStore.setState({ sessions: { lead: {
    ...createDefaultSessionState(), connectionState: 'connected', connectionSnapshotReady: true, chatState: 'thinking',
  } } })
  await expect(rewindToTurnCheckpoint('lead', {
    checkpointTarget: { targetUserMessageId: 'prompt', userMessageIndex: 0 },
    expectedContent: 'Review this', source: captureRewindState('lead'),
  }, 'conversation')).rejects.toThrow(t('chat.stopUnavailable'))
  expect(send).not.toHaveBeenCalled()
  expect(rewind).not.toHaveBeenCalled()
})

it('withholds rewind if the session reopens after Stop acceptance', async () => {
  const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockRejectedValue(new Error('Unexpected rewind'))
  useChatStore.setState({ sessions: { lead: {
    ...createDefaultSessionState(), connectionState: 'connected', chatState: 'thinking', stopTurnId: 'A',
  } } })
  const pending = rewindToTurnCheckpoint('lead', {
    checkpointTarget: { targetUserMessageId: 'prompt', userMessageIndex: 0 }, expectedContent: 'Review this',
  }, 'conversation')
  expect(send).toHaveBeenCalledExactlyOnceWith('lead', {
    type: 'stop_generation', target: { sessionId: 'lead', turnId: 'A', forRewind: true },
  })
  useChatStore.getState().handleServerMessage('lead', { type: 'stop_accepted' })
  useChatStore.getState().disconnectSession('lead')
  useChatStore.setState({ sessions: { lead: { ...createDefaultSessionState(), connectionState: 'connected' } } })
  await expect(pending).rejects.toThrow(t('chat.rewindTargetChanged'))
  expect(rewind).not.toHaveBeenCalled()
})

it.each(['both', 'conversation'] as const)('requires a sent stop before rewinding %s during a live turn', async mode => {
  const checkpointTarget = { targetUserMessageId: 'prompt', userMessageIndex: 1 }
  const request = { checkpointTarget, expectedContent: 'Review this' }
  const send = vi.spyOn(wsManager, 'send').mockImplementation(() => {})
  const rewind = vi.spyOn(sessionsApi, 'rewind').mockResolvedValue({
    target: { ...checkpointTarget, userMessageCount: 2 },
    conversation: { messagesRemoved: 2 },
    code: { available: false, filesChanged: [], insertions: 0, deletions: 0 },
  })
  const prune = vi.spyOn(useWorkspaceStore.getState(), 'pruneTurnReviewTabs')
  const clear = vi.spyOn(useWorkspaceReviewStore.getState(), 'clearTurnReviews')
  const live = {
    ...createDefaultSessionState(), connectionState: 'connected', connectionSnapshotReady: true, chatState: 'thinking',
  } as const
  useChatStore.setState({ sessions: { lead: { ...live, awaitingReconnectSync: true } } })

  await expect(rewindToTurnCheckpoint('lead', request, mode)).rejects.toThrow(t('chat.stopUnavailable'))
  expect(send).not.toHaveBeenCalled()
  expect(rewind).not.toHaveBeenCalled()
  expect(prune).not.toHaveBeenCalled()
  expect(clear).not.toHaveBeenCalled()

  useChatStore.setState({ sessions: { lead: live } })
  await rewindToTurnCheckpoint('lead', request, mode)
  expect(send).toHaveBeenCalledExactlyOnceWith('lead', { type: 'stop_generation' })
  expect(send).toHaveBeenCalledBefore(rewind)
  expect(rewind).toHaveBeenCalledExactlyOnceWith('lead', { ...checkpointTarget, expectedContent: 'Review this', mode })
  expect(prune).toHaveBeenCalledExactlyOnceWith('lead', 1)
  expect(clear).toHaveBeenCalledExactlyOnceWith('lead', 1)
})

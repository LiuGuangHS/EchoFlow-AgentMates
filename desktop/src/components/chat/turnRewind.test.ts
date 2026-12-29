import { afterEach, expect, it, vi } from 'vitest'
import { sessionsApi } from '../../api/sessions'
import { wsManager } from '../../api/websocket'
import { t } from '../../i18n'
import { createDefaultSessionState, useChatStore } from '../../stores/chatStore'
import { useWorkspaceReviewStore } from '../../stores/workspaceReviewStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { rewindToTurnCheckpoint } from './turnRewind'

afterEach(() => {
  vi.restoreAllMocks()
  useChatStore.setState({ sessions: {} })
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
  useWorkspaceReviewStore.setState(useWorkspaceReviewStore.getInitialState(), true)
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
  const result = rewindToTurnCheckpoint('lead', { checkpointTarget, expectedContent: 'Review this' }, 'both')
  expect(rewind).not.toHaveBeenCalled()
  if (outcome === 'accepted') {
    useChatStore.getState().handleServerMessage('lead', { type: 'stop_accepted' })
    await result
    expect(rewind).toHaveBeenCalledTimes(1)
  } else {
    if (outcome === 'disconnected') useChatStore.getState().disconnectSession('lead')
    else useChatStore.getState().handleServerMessage('lead', {
      type: 'error', code: 'STOP_TARGET_CHANGED', message: 'Changed',
    })
    await expect(result).rejects.toThrow(t(outcome === 'disconnected' ? 'chat.stopUnavailable' : 'chat.stopTargetChanged'))
    expect(rewind).not.toHaveBeenCalled()
  }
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
  const live = { ...createDefaultSessionState(), connectionState: 'connected', chatState: 'thinking' } as const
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

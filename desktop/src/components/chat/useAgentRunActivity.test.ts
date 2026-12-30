import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { subagentsApi } from '../../api/subagents'
import type { MessageEntry } from '../../types/session'
import { toolResultForCall } from './activityGroupModel'
import { resetAgentRunActivityCache, useAgentRunActivity } from './useAgentRunActivity'

const timestamp = '2026-01-01T00:00:00Z'
const call = (id: string, toolUseId: string, parentToolUseId?: string): MessageEntry => ({
  id, type: 'assistant', timestamp, parentToolUseId,
  content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: id } }],
})
const receipt = (id: string, toolUseId: string, parentToolUseId?: string): MessageEntry => ({
  id, type: 'user', timestamp, parentToolUseId,
  content: [{ type: 'tool_result', tool_use_id: toolUseId, content: id }],
})

async function load(messages: MessageEntry[]) {
  const target = { sessionId: 'session', toolUseId: 'agent' }
  vi.spyOn(subagentsApi, 'getRunByTool').mockResolvedValue({
    ...target, agentId: 'worker', status: 'completed', source: 'subagent-jsonl', truncated: false, messages,
  })
  const { result, unmount } = renderHook(() => useAgentRunActivity({ ...target, enabled: true }))
  await waitFor(() => expect(result.current.state.status).toBe('ready'))
  const { state } = result.current
  unmount()
  if (state.status !== 'ready') throw new Error('Activity did not load')
  return state.activity
}

afterEach(() => {
  resetAgentRunActivityCache()
  vi.restoreAllMocks()
})

describe('useAgentRunActivity', () => {
  it('uses the issuing UUID rather than the sequential parent for reversed history receipts', async () => {
    const activity = await load([
      call('a', 'read'), call('b', 'read'),
      { ...receipt('result-b', 'read'), sourceToolAssistantUUID: 'b', parentUuid: 'a' },
      { ...receipt('result-a', 'read'), sourceToolAssistantUUID: 'a', parentUuid: 'result-b' },
    ])
    expect(activity.toolCalls.map(row => toolResultForCall(row, activity.resultMap)?.content))
      .toEqual(['result-a', 'result-b'])
    expect(activity.unmatchedResults).toEqual([])
  })

  it('does not carry a legacy pending call across the omitted middle of a large run', async () => {
    const messages = Array.from({ length: 1002 }, (_, index): MessageEntry => ({
      id: String(index), type: 'assistant', timestamp, content: '',
    }))
    messages[49] = call('before', 'read')
    messages[50] = receipt('omitted result', 'read')
    messages[51] = call('omitted', 'read')
    messages[52] = receipt('other result', 'read')
    messages[53] = call('after', 'read')
    messages[54] = receipt('final result', 'read')
    const activity = await load(messages)
    expect(activity.truncated).toBe(true)
    expect(activity.toolCalls.map(row => toolResultForCall(row, activity.resultMap)?.content))
      .toEqual([undefined, 'final result'])
    expect(activity.unmatchedResults.map(row => row.content)).toEqual(['other result'])
  })

  it('pairs sequential legacy calls but leaves an overlapping receipt independent', async () => {
    const activity = await load([
      call('first', 'read'), receipt('result-a', 'read'),
      call('second', 'read'), receipt('result-b', 'read'),
      call('third', 'read'), call('fourth', 'read'), receipt('unknown', 'read'),
    ])
    expect(activity.toolCalls.map(row => toolResultForCall(row, activity.resultMap)?.content))
      .toEqual(['result-a', 'result-b', undefined, undefined])
    expect(activity.resultMap.has('read')).toBe(false)
    expect(activity.unmatchedResults.map(row => row.content)).toEqual(['unknown'])
  })

  it('keeps the same child tool id isolated across parents and root', async () => {
    const activity = await load([
      call('a', 'left'), call('b', 'right'), call('root', 'read'),
      call('x', 'read', 'left'), call('y', 'read', 'right'),
      receipt('right result', 'read', 'right'), receipt('root result', 'read'), receipt('left result', 'read', 'left'),
    ])
    const left = activity.childToolCallsByParent.get('left')![0]!
    const right = activity.childToolCallsByParent.get('right')![0]!
    expect([left, right, activity.toolCalls[2]!].map(row => toolResultForCall(row, activity.resultMap)?.content))
      .toEqual(['left result', 'right result', 'root result'])
  })

  it('keeps the child visible with its receipt if the fetched activity omitted the parent', async () => {
    const activity = await load([
      call('child', 'read', 'missing'), receipt('child result', 'read', 'missing'),
    ])
    expect(activity.toolCalls.map(row => row.id)).toEqual(['child-block-0'])
    expect(activity.resultMap.get('read')?.content).toBe('child result')
  })

  it('shows a child once when its parent id refers to two calls', async () => {
    const activity = await load([
      call('a', 'parent'), call('b', 'parent'), call('child', 'read', 'parent'), receipt('child result', 'read', 'parent'),
    ])
    expect(activity.childToolCallsByParent.has('parent')).toBe(false)
    expect(activity.toolCalls.map(row => row.id)).toEqual(['a-block-0', 'b-block-0', 'child-block-0'])
    expect(activity.resultMap.get('read')?.content).toBe('child result')
  })
})

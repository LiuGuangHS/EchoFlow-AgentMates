import { describe, expect, it } from 'vitest'
import { buildRenderModel } from '../../components/chat/MessageList'
import { mapHistoryMessagesToUiMessages } from '../../stores/chatStore'
import { findChatRenderTarget } from './chatTarget'

describe('trajectory chat targets with reused tool ids', () => {
  const timestamp = '2026-10-04T00:00:01.000Z'
  const toolUseId = 'Agent:0'
  const call = (id: string) => ({
    id, type: 'tool_use' as const, timestamp, content: [
      { type: 'tool_use', id: toolUseId, name: 'Agent', input: { description: id } },
    ],
  })

  it('selects the issuing block in restored chat history and declines ambiguous bare ids', () => {
    const messages = mapHistoryMessagesToUiMessages([
      call('first'), { id: 'break', type: 'user', timestamp, content: 'next' }, call('second'),
    ])
    const { renderItems } = buildRenderModel(messages)
    expect(findChatRenderTarget(renderItems, { toolUseId, uuids: ['second'] })).toEqual({ index: 2, toolUseId })
    expect(findChatRenderTarget(renderItems, { toolUseId, uuids: ['first'] })).toEqual({ index: 0, toolUseId })
    expect(findChatRenderTarget(renderItems, { toolUseId })).toEqual({ index: -1 })
    expect(findChatRenderTarget(renderItems.slice(0, 1), { toolUseId, uuids: ['second'] })).toEqual({ index: -1 })
  })

  it('resolves a namespaced team call by its issuing UUID without accepting an id prefix', () => {
    const items = [{ kind: 'team_card' as const, id: 'team', coordinationToolCalls: [
      { id: 'call-more-block-0', toolUseId: 'a/1', originalToolUseId: toolUseId },
      { id: 'call-block-2', toolUseId: 'b/1', originalToolUseId: toolUseId },
    ] }]
    expect(findChatRenderTarget(items, { toolUseId, uuids: ['call'] })).toEqual({ index: 0, toolUseId: 'b/1' })
    expect(findChatRenderTarget(items, { toolUseId })).toEqual({ index: -1 })
  })

  it('does not point to the first DOM row when a folded group reuses a rendered id', () => {
    const items = [{ kind: 'tool_group' as const, id: 'group', toolCalls: [
      { id: 'first-block-0', toolUseId }, { id: 'second-block-0', toolUseId },
    ] }]
    expect(findChatRenderTarget(items, { toolUseId, uuids: ['second'] })).toEqual({
      index: 0, toolUseId, toolMessageId: 'second-block-0',
    })
    expect(findChatRenderTarget(items, { toolUseId })).toEqual({ index: -1 })
    expect(findChatRenderTarget(items, { toolUseId, uuids: ['first', 'second'] })).toEqual({ index: -1 })
    items[0]!.toolCalls[0]!.id = 'second-block-0'
    expect(findChatRenderTarget(items, { toolUseId, uuids: ['second'] })).toEqual({ index: -1 })
  })
})

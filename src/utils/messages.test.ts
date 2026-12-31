import { describe, expect, expectTypeOf, spyOn, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { BUSINESS_ERROR_CODES } from '../constants/businessErrors.js'
import * as growthbook from '../services/analytics/growthbook.js'
import {
  getAssistantMessageFromError,
  getImageTooLargeErrorMessage,
} from '../services/api/errors.js'
import type { Tool } from '../Tool.js'
import { asAgentId } from '../types/ids.js'
import type { AssistantMessage, Message, NormalizedMessage, StreamEvent, UserMessage } from '../types/message.js'
import { createAttachmentMessage } from './attachments.js'
import { applyGrouping } from './groupToolUses.js'
import * as toolSearch from './toolSearch.js'
import {
  buildMessageLookups,
  buildSubagentLookups,
  createAssistantAPIErrorMessage,
  createAssistantMessage,
  createCompactBoundaryMessage,
  createProgressMessage,
  createUserMessage,
  ensureToolResultPairing,
  filterOrphanedThinkingOnlyMessages,
  getMessagesAfterCompactBoundary,
  getSiblingToolUseIDs,
  getToolUseID,
  hasUnresolvedHooks,
  hasUnresolvedHooksFromLookup,
  mergeUserContentBlocks,
  mergeUserMessages,
  normalizeAttachmentForAPI,
  normalizeMessages,
  normalizeMessagesForAPI,
  normalizeContentFromAPI,
  reorderAttachmentsForAPI,
  reorderMessagesInUI,
  replaceMediaWithPlaceholders,
  shouldShowUserMessage,
  type StreamingToolUse,
  stripCallerFieldFromAssistantMessage,
  stripSignatureBlocksAfterModelChange,
  stripToolReferenceBlocksFromUserMessage,
} from './messages.js'

function assistant(
  messageId: string,
  content: AssistantMessage['message']['content'],
): AssistantMessage {
  const message = createAssistantMessage({ content })
  message.message.id = messageId
  return message
}

function toolUse(id: string): AssistantMessage['message']['content'][number] {
  return {
    type: 'tool_use',
    id,
    name: 'Read',
    input: { file_path: `/tmp/${id}` },
  }
}

function toolResult(id: string) {
  return createUserMessage({
    content: [
      {
        type: 'tool_result',
        tool_use_id: id,
        content: 'ok',
      },
    ] as ContentBlockParam[],
  })
}

test('synthetic assistant replies and errors have the SDK nullable usage fields', () => {
  for (const reply of [
    createAssistantMessage({ content: 'done' }),
    createAssistantAPIErrorMessage({ content: 'failed' }),
  ]) {
    expect(reply.message.usage).toMatchObject({
      fallback_credit: null,
      output_tokens_details: null,
      service_tier: null,
      iterations: null,
    })
  }
})

test('without history snipping, normalization preserves the compact slice and skips nudges', () => {
  const before = createUserMessage({ content: 'old' })
  const boundary = createCompactBoundaryMessage('manual', 120, before.uuid)
  const after = createUserMessage({ content: 'new' })
  const history = [before, boundary, after]
  expect(getMessagesAfterCompactBoundary(history)).toEqual([boundary, after])
  const normalized = getMessagesAfterCompactBoundary(normalizeMessages(history))
  expectTypeOf(normalized).toEqualTypeOf<NormalizedMessage[]>()
  expect(normalized.map(item => item.uuid)).toEqual([boundary.uuid, after.uuid])
  const merged = mergeUserMessages(before, after)
  expect(merged.uuid).toBe(before.uuid)
  expect(normalizeAttachmentForAPI({ type: 'context_efficiency' })).toEqual([])
  expect(normalizeMessagesForAPI([after])[0]?.message.content).toBe('new')
})

test('drops a corrupt todo reminder from both attachment expansion and the 413 input', () => {
  const valid = createAttachmentMessage({ type: 'todo_reminder', content: [], itemCount: 0 })
  const broken = JSON.parse(JSON.stringify(valid))
  broken.attachment.content = null
  const prompt = createUserMessage({ content: 'continue' })
  expect(normalizeAttachmentForAPI(broken.attachment)).toEqual([])
  expect(normalizeAttachmentForAPI(valid.attachment)).toHaveLength(1)
  expect(reorderAttachmentsForAPI([prompt, broken, valid])).toEqual([valid, prompt])
  expect(broken.attachment.content).toBeNull()
})

test('tool result merging preserves string, media, reference and error shapes', () => {
  using gate = spyOn(growthbook, 'checkStatsigFeatureGate_CACHED_MAY_BE_STALE').mockReturnValue(true)
  const result = { type: 'tool_result', tool_use_id: 'tool' } satisfies ContentBlockParam
  const reminder = { type: 'text', text: ' reminder ' } satisfies ContentBlockParam
  const image = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'AQID' },
  } satisfies ContentBlockParam
  expect(mergeUserContentBlocks([result], [reminder])).toEqual([
    { ...result, content: 'reminder' },
  ])
  expect(mergeUserContentBlocks([{ ...result, content: ' ok ' }], [reminder])).toEqual([
    { ...result, content: 'ok\n\nreminder' },
  ])
  expect(mergeUserContentBlocks([{ ...result, content: [image] }], [reminder])).toEqual([
    { ...result, content: [image, { type: 'text', text: 'reminder' }] },
  ])
  const reference = {
    ...result, content: [{ type: 'tool_reference', tool_name: 'Read' }],
  } satisfies ContentBlockParam
  expect(mergeUserContentBlocks([reference], [reminder])).toEqual([reference, reminder])
  expect(mergeUserContentBlocks([{ ...result, is_error: true }], [image, reminder])).toEqual([
    { ...result, is_error: true, content: 'reminder' },
  ])
  expect(reminder.text).toBe(' reminder ')
})

test('disabling tool search keeps the restored toolset on both sides and strips caller', () => {
  using enabled = spyOn(toolSearch, 'isToolSearchEnabledOptimistic').mockReturnValue(false)
  const call = {
    type: 'tool_use', id: 'tool', name: 'Read', input: { file_path: 'README.md' }, toolset_name: 'files',
    cache_control: { type: 'ephemeral', ttl: '1h' },
  } satisfies ContentBlockParam
  const reply = assistant('toolset', [{ ...call, caller: { type: 'direct' } }])
  const result = {
    type: 'tool_result', tool_use_id: call.id, toolset_name: call.toolset_name, content: 'ok',
    cache_control: { type: 'ephemeral', ttl: '5m' },
  } satisfies ContentBlockParam
  const history = [reply, createUserMessage({ content: [result] })]
  const before = JSON.stringify(history)
  const wire = normalizeMessagesForAPI(history)
  expect(wire.map(row => row.message.content)).toEqual([[call], [result]])
  expect(ensureToolResultPairing(wire)).toEqual(wire)
  expect(stripCallerFieldFromAssistantMessage(reply).message.content).toEqual([call])
  enabled.mockReturnValue(true)
  expect(normalizeMessagesForAPI(history)[0]?.message.content).toEqual(reply.message.content)
  expect(JSON.stringify(history)).toBe(before)
})

test('restored tool references respect search availability without changing the stored result', () => {
  using enabled = spyOn(toolSearch, 'isToolSearchEnabledOptimistic').mockReturnValue(false)
  const call = { type: 'tool_use', id: 'search', name: 'ToolSearch', input: {} } as const
  const reply = assistant('lookup', [call])
  const reference = { type: 'tool_reference', tool_name: 'Read' } as const
  const text = { type: 'text', text: 'Write' } as const
  const result = {
    type: 'tool_result', tool_use_id: call.id, toolset_name: null,
    cache_control: { type: 'ephemeral' },
    content: [text],
  } satisfies ContentBlockParam
  const malformed = [null, { type: 'tool_reference' }, { type: 'tool_reference', tool_name: 42 }]
  const restored = createUserMessage({
    content: JSON.parse(JSON.stringify([{ ...result, content: [...malformed, text, reference] }])),
  })
  const history = [reply, restored]
  const before = structuredClone(history)
  expect([...toolSearch.extractDiscoveredToolNames(history)]).toEqual(['Read'])
  const disabled = normalizeMessagesForAPI(history)
  expect(ensureToolResultPairing(disabled).map(row => row.message.content)).toEqual([[call], [result]])
  expect(stripToolReferenceBlocksFromUserMessage(restored).message.content).toEqual([result])

  enabled.mockReturnValue(true)
  const available = normalizeMessagesForAPI(history, [{ name: 'Read' } as Tool])
  expect(available[1]?.message.content[0]).toEqual({ ...result, content: [text, reference] })
  expect(normalizeMessagesForAPI(history)[1]?.message.content).toEqual([result])
  expect(history).toEqual(before)
})

test('normalization keeps tool pairs and the compaction boundary across a transcript round trip', () => {
  const request = assistant('response', [toolUse('first'), toolUse('second')])
  const boundary = createCompactBoundaryMessage('manual', 120, request.uuid)
  const history: Message[] = [
    createUserMessage({ content: 'read both', origin: { kind: 'human' } }),
    request, toolResult('first'), toolResult('second'), boundary,
  ]
  const restored: Message[] = JSON.parse(JSON.stringify(history))
  const normalized = normalizeMessages(restored)
  expectTypeOf(normalized).toEqualTypeOf<NormalizedMessage[]>()
  expectTypeOf<AssistantMessage['message']['role']>().toEqualTypeOf<'assistant'>()
  expectTypeOf<UserMessage['message']['role']>().toEqualTypeOf<'user'>()
  const calls: string[] = []
  const results: string[] = []
  for (const item of normalized) {
    if (item.type === 'assistant') {
      const block = item.message.content[0]
      if (block.type === 'tool_use') calls.push(block.id)
    } else if (item.type === 'user') {
      const block = item.message.content[0]
      if (block.type === 'tool_result') results.push(block.tool_use_id)
    }
  }
  expect(calls).toEqual(['first', 'second'])
  expect(results).toEqual(calls)
  expect(normalized.at(-1)).toEqual(boundary)
  expect(new Set(normalized.map(item => item.uuid)).size).toBe(6)
})

describe('terminal tool batches after restore', () => {
  function receipt(issuer: AssistantMessage, text: string, error = false) {
    return createUserMessage({
      sourceToolAssistantUUID: issuer.uuid,
      content: [{ type: 'tool_result', tool_use_id: 'shared', content: text, is_error: error }],
    })
  }

  test('keeps both terminal calls and their own receipts when a late failure reuses the active id', () => {
    const first = assistant('reply', [toolUse('shared'), toolUse('peer')])
    const next = assistant('reply', [toolUse('shared')])
    const history = [
      first, toolResult('peer'), createUserMessage({ content: 'continue' }),
      next, receipt(next, 'new'), receipt(first, 'old', true),
    ]
    const before = JSON.stringify(history)
    const rows = normalizeMessages(history)
    const visible = reorderMessagesInUI(rows, [])
    const lookups = buildMessageLookups(rows, visible)
    expect(lookups.toolResultByToolUseID.get('shared')).toBe(rows[5])
    expect(lookups.erroredToolUseIDs.has('shared')).toBe(false)
    expect(visible.map(row => row.uuid)).toEqual([0, 6, 1, 2, 3, 4, 5].map(i => rows[i]!.uuid))
    const firstID = getToolUseID(visible[0]!)!
    expect(getToolUseID(visible[1]!)).toBe(firstID)
    expect(lookups.toolResultByToolUseID.get(firstID)?.uuid).toBe(rows[6]!.uuid)
    expect(lookups.erroredToolUseIDs.has(firstID)).toBe(true)
    expect(lookups.siblingToolUseIDs.get(firstID)).toEqual(new Set([firstID, 'peer']))
    expect(lookups.siblingToolUseIDs.get('shared')).toEqual(new Set(['shared']))
    expect(JSON.stringify(history)).toBe(before)
  })

  test('a prior subagent receipt cannot finish a new call with the same tool id', () => {
    const first = assistant('reply', [toolUse('shared')])
    const next = assistant('reply', [toolUse('shared')])
    const rows = normalizeMessages([first, next, receipt(first, 'old', true)])
    const { lookups, inProgressToolUseIDs } = buildSubagentLookups(rows.map(message => ({ message })))
    expect(inProgressToolUseIDs).toEqual(new Set(['shared']))
    expect(lookups.resolvedToolUseIDs.has('shared')).toBe(false)
    expect(lookups.toolResultByToolUseID.has('shared')).toBe(false)
  })

  test('matches split calls of one streaming response by issuer before grouping them', async () => {
    const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
    const block = { type: 'tool_use', name: AgentTool.name, id: 'shared', input: {} } as const
    const a = assistant('reply', [block])
    const b = assistant('reply', [block])
    a.requestId = b.requestId = 'request'
    const rows = normalizeMessages([a, b, receipt(b, 'B'), receipt(a, 'A')])
    const visible = reorderMessagesInUI(rows, [])
    const [group] = applyGrouping(visible, [AgentTool]).messages
    expect(group?.type).toBe('grouped_tool_use')
    if (group?.type !== 'grouped_tool_use') return
    expect(group.messages.map(msg => msg.uuid)).toEqual([a.uuid, b.uuid])
    expect(group.results.map(msg => msg.sourceToolAssistantUUID)).toEqual([a.uuid, b.uuid])
    expect(group.results.map(getToolUseID)).toEqual(group.messages.map(getToolUseID))
    expect(buildMessageLookups(rows, [a]).toolResultByToolUseID.get('shared')).toBe(rows[3])
    expect(buildMessageLookups(rows, [b]).toolResultByToolUseID.get('shared')).toBe(rows[2])
  })

  test('ambiguous, off-page and wrong-parent receipts cannot replace a matching result', () => {
    const a = assistant('reply', [toolUse('shared')])
    const b = assistant('reply', [toolUse('shared')])
    const ambiguous = { ...toolResult('shared'), parentUuid: b.uuid }
    const unknown = receipt(assistant('off-page', [toolUse('shared')]), 'off-page', true)
    const foreign = { ...receipt(b, 'wrong parent', true), parent_tool_use_id: 'other' }
    const rows = normalizeMessages([a, b, ambiguous, unknown, foreign])
    expect(reorderMessagesInUI(rows, []).map(row => row.uuid)).toEqual([a.uuid, b.uuid])
    expect(buildMessageLookups(rows, [b]).resolvedToolUseIDs.has('shared')).toBe(false)
    const complete = normalizeMessages([a, b, receipt(b, 'matched'), receipt(a, 'A'), ambiguous, unknown, foreign])
    for (const visible of [complete, reorderMessagesInUI(complete, [])]) {
      const lookups = buildMessageLookups(complete, visible)
      expect(lookups.toolResultByToolUseID.get('shared')).toBe(complete[2])
      expect(lookups.erroredToolUseIDs.has('shared')).toBe(false)
    }
  })

  test('legacy receipts require one outstanding call in the original turn and keep hook order', () => {
    const first = assistant('reply', [toolUse('shared')])
    const next = assistant('reply', [toolUse('shared')])
    const prompt = createUserMessage({ content: 'again' })
    const hook = (hookEvent: 'PreToolUse' | 'PostToolUse') => createAttachmentMessage({
      type: 'hook_success', content: '', hookEvent, toolUseID: 'shared', hookName: 'test',
    })
    const rows = normalizeMessages([
      hook('PreToolUse'), first, hook('PostToolUse'), toolResult('shared'),
      prompt, next, toolResult('shared'),
    ]).filter(row => row.type !== 'progress')
    const visible = reorderMessagesInUI(rows, [])
    expect(visible.map(row => row.uuid)).toEqual([1, 0, 3, 2, 4, 5, 6].map(i => rows[i]!.uuid))
    expect(buildMessageLookups(rows, visible).toolResultByToolUseID.get('shared')).toBe(rows[6])
    const ended = normalizeMessages([first, prompt, toolResult('shared')])
    expect(buildMessageLookups(ended, ended).resolvedToolUseIDs.has('shared')).toBe(false)
    expect(reorderMessagesInUI(ended, [])).toEqual(ended.slice(0, 2))
  })

  test('filtering a transcript-only prompt cannot move a legacy result into the previous turn', () => {
    const first = assistant('reply', [toolUse('shared')])
    const prompt = createUserMessage({ content: 'again', isVisibleInTranscriptOnly: true })
    const rows = normalizeMessages([first, prompt, toolResult('shared')])
    const visible = reorderMessagesInUI(rows.filter(row => shouldShowUserMessage(row, false)), [])
    expect(visible).toEqual([rows[0]])
    expect(buildMessageLookups(rows, visible).toolResultByToolUseID.has('shared')).toBe(false)
  })

  test('a legacy call without a row UUID can still receive its only pending result after splitting', () => {
    const old: AssistantMessage = JSON.parse(JSON.stringify({
      ...assistant('reply', [toolUse('shared'), toolUse('peer')]), uuid: undefined,
    }))
    const result: UserMessage = JSON.parse(JSON.stringify({ ...toolResult('shared'), uuid: undefined }))
    const rows = normalizeMessages([old, result])
    const visible = reorderMessagesInUI(rows, [])
    expect(visible.map(row => row.type)).toEqual(['assistant', 'user', 'assistant'])
    expect(visible.map(getToolUseID)).toEqual(['shared', 'shared', 'peer'])
    expect(new Set(visible.map(row => row.uuid)).size).toBe(3)
    expect(rows.every(row => row.uuid === undefined)).toBe(true)
    const lookups = buildMessageLookups(rows, visible)
    expect(lookups.toolResultByToolUseID.get('shared')).toBe(rows[2])
    expect(lookups.siblingToolUseIDs.get('shared')).toEqual(new Set(['shared', 'peer']))
  })

  function hookProgress(id: string) {
    return createProgressMessage({
      toolUseID: id, parentToolUseID: id,
      data: { type: 'hook_progress', hookEvent: 'PostToolUse', hookName: 'check', command: 'check' },
    })
  }

  function legacy(id: string): AssistantMessage {
    return JSON.parse(JSON.stringify({
      ...assistant('reply', [toolUse(id)]), uuid: undefined,
    }))
  }

  test('a late receipt does not change a legacy sibling render key or match a synthetic UUID', () => {
    const rows = normalizeMessages([legacy('a'), legacy('b')])
    const initial = reorderMessagesInUI(rows, [])
    const forged = { ...toolResult('b'), sourceToolAssistantUUID: initial[1]!.uuid }
    const visible = reorderMessagesInUI([...rows, ...normalizeMessages([toolResult('a'), forged])], [])
    expect(visible.map(getToolUseID)).toEqual(['a', 'a', 'b'])
    expect(visible[2]!.uuid).toBe(initial[1]!.uuid)
    expect(rows.every(row => row.uuid === undefined)).toBe(true)
  })

  test('legacy display IDs agree with sparse progress when multiple tool IDs are reused', () => {
    const progress = hookProgress('b')
    const rows = normalizeMessages([
      legacy('a'), legacy('b'), progress, createUserMessage({ content: 'again' }),
      assistant('reply', [toolUse('a'), toolUse('b')]),
    ])
    const visible = reorderMessagesInUI(rows.filter(row => row.type !== 'progress'), [])
    const oldID = getToolUseID(visible[1]!)!
    expect(oldID).not.toBe('b')
    const lookups = buildMessageLookups(rows, visible)
    expect([...lookups.progressMessagesByToolUseID.keys()]).toEqual([oldID])
    expect(lookups.progressMessagesByToolUseID.get(oldID)).toEqual([progress])
    expect(hasUnresolvedHooksFromLookup(oldID, 'PostToolUse', lookups)).toBe(true)
    expect(hasUnresolvedHooksFromLookup('b', 'PostToolUse', lookups)).toBe(false)
    expect(getToolUseID(rows[1]!)).toBe('b')
    expect(rows[1]!.uuid).toBeUndefined()
  })

  test('off-screen progress cannot claim the first visible legacy key after compaction', () => {
    const hidden = hookProgress('shared')
    const shown = hookProgress('shared')
    const rows = normalizeMessages([
      legacy('shared'), hidden, createUserMessage({ content: 'again' }),
      legacy('shared'), shown, assistant('reply', [toolUse('shared')]),
    ])
    const visible = reorderMessagesInUI(rows.slice(3).filter(row => row.type !== 'progress'), [])
    const lookups = buildMessageLookups(rows, visible)
    expect(lookups.progressMessagesByToolUseID.get(getToolUseID(visible[0]!)!)).toEqual([shown])
    expect(lookups.progressMessagesByToolUseID.has('shared')).toBe(false)
  })

  function hookDone() {
    return createAttachmentMessage({
      type: 'hook_success', content: '', hookEvent: 'PostToolUse', toolUseID: 'shared', hookName: 'check',
    })
  }

  test('a PostToolUse attachment follows its late receipt when another call has reused the ID', () => {
    const first = assistant('reply', [toolUse('shared')])
    const next = assistant('reply', [toolUse('shared')])
    const rows = normalizeMessages([
      first, hookProgress('shared'), next, hookProgress('shared'), receipt(first, 'old'), hookDone(),
    ])
    const visible = reorderMessagesInUI(rows.filter(row => row.type !== 'progress'), [])
    const oldID = getToolUseID(visible[0]!)!
    const lookups = buildMessageLookups(rows, visible)
    expect(visible.map(getToolUseID)).toEqual([oldID, oldID, oldID, 'shared'])
    expect(hasUnresolvedHooksFromLookup(oldID, 'PostToolUse', lookups)).toBe(false)
    expect(hasUnresolvedHooksFromLookup('shared', 'PostToolUse', lookups)).toBe(true)
    const firstOnly = buildMessageLookups(rows, [first])
    expect(firstOnly.toolResultByToolUseID.get('shared')).toBe(rows[4])
    expect(hasUnresolvedHooksFromLookup('shared', 'PostToolUse', firstOnly)).toBe(false)
  })

  test('same-name PostToolUse hooks finish independently on reused calls and deduplicate attachments', () => {
    const extra = createAttachmentMessage({
      type: 'hook_additional_context', content: ['ok'], hookEvent: 'PostToolUse', toolUseID: 'shared', hookName: 'check',
    })
    const first = assistant('reply', [toolUse('shared')])
    const next = assistant('reply', [toolUse('shared')])
    const history = [
      first, receipt(first, 'old'), hookProgress('shared'), hookDone(), extra,
      createUserMessage({ content: 'again' }), next, receipt(next, 'new'), hookProgress('shared'),
    ]
    for (const completed of [false, true]) {
      const rows = normalizeMessages(completed ? [...history, hookDone()] : history)
      const visible = reorderMessagesInUI(rows.filter(row => row.type !== 'progress'), [])
      const oldID = getToolUseID(visible[0]!)!
      const lookups = buildMessageLookups(rows, visible)
      expect(lookups.inProgressHookCounts.get('shared')?.get('PostToolUse')).toBe(1)
      expect(lookups.inProgressHookCounts.get(oldID)?.get('PostToolUse')).toBe(1)
      expect(lookups.resolvedHookCounts.get(oldID)?.get('PostToolUse')).toBe(1)
      expect(lookups.resolvedHookCounts.get('shared')?.get('PostToolUse') ?? 0).toBe(completed ? 1 : 0)
      expect(hasUnresolvedHooksFromLookup(oldID, 'PostToolUse', lookups)).toBe(false)
      expect(hasUnresolvedHooksFromLookup('shared', 'PostToolUse', lookups)).toBe(!completed)
      expect(hasUnresolvedHooks(rows, 'shared', 'PostToolUse')).toBe(!completed)
      expect(visible.slice(2, 4).map(getToolUseID)).toEqual([oldID, oldID])
      expect(getToolUseID(extra)).toBe('shared')
    }
  })

  test('scopes child receipts to the parent and agent, including separately normalized fragments', () => {
    const child = assistant('reply', [toolUse('peer'), toolUse('shared')])
    const [peer, shared] = normalizeMessages([child])
    const [good, other] = normalizeMessages([receipt(child, 'ok'), receipt(child, 'foreign', true)])
    const scope = { parentToolUseID: 'parent', agentId: 'child' }
    const { lookups, inProgressToolUseIDs } = buildSubagentLookups([
      { ...scope, message: peer! }, { ...scope, message: shared! },
      { ...scope, message: good! },
      { ...scope, message: other!, parentToolUseID: 'other' },
      { ...scope, message: other!, agentId: 'other' },
    ])
    expect(lookups.toolResultByToolUseID.get('shared')).toBe(good)
    expect(inProgressToolUseIDs).toEqual(new Set(['peer']))
  })

  test.each(['agent_progress', 'skill_progress'] as const)(
    '%s keeps old child errors separate from a pending call and a reused parent',
    type => {
      const a = assistant('reply', [toolUse('shared')])
      const b = assistant('reply', [toolUse('shared')])
      const children = normalizeMessages([a, b, receipt(a, 'old', true)])
      const progress = children.map(message => createProgressMessage({
        parentToolUseID: 'agent', toolUseID: 'step',
        data: { type, message, agentId: asAgentId('worker'), prompt: '' },
      }))
      const parent = assistant('outer', [toolUse('agent')])
      const next = assistant('outer', [toolUse('agent')])
      const rows = normalizeMessages([parent, ...progress, next])
      const visible = reorderMessagesInUI(rows.filter(row => row.type !== 'progress'), [])
      const { progressMessagesByToolUseID } = buildMessageLookups(rows, visible)
      expect(progressMessagesByToolUseID.has('agent')).toBe(false)
      const updates = progressMessagesByToolUseID.get(getToolUseID(visible[0]!)!)!
      const frames = updates.flatMap(pm => pm.data.type === type ? [pm.data] : [])
      const { lookups, inProgressToolUseIDs } = buildSubagentLookups(frames)
      const block = frames[0]!.message.message.content[0]
      expect(block?.type).toBe('tool_use')
      if (block?.type !== 'tool_use') return
      expect(lookups.toolResultByToolUseID.get(block.id)?.uuid).toBe(children[2]!.uuid)
      expect(lookups.erroredToolUseIDs.has(block.id)).toBe(true)
      expect(inProgressToolUseIDs).toEqual(new Set(['shared']))
      expect(children.map(getToolUseID)).toEqual(['shared', 'shared', 'shared'])
    },
  )

  test.each(['legacy', 'reused', 'request-only', 'completed', 'new turn'])(
    'keeps sibling lookups scoped to the original response (%s)',
    identity => {
      const first = assistant('shared', [toolUse('a'), toolUse('b')])
      const next = assistant('shared', [toolUse('c')])
      if (identity === 'legacy' || identity === 'request-only') {
        delete first.message.id
        delete next.message.id
      }
      if (identity === 'reused' || identity === 'request-only') {
        first.requestId = 'request-1'
        next.requestId = 'request-2'
      }
      const history = [first, toolResult('b'), toolResult('a')]
      if (identity === 'new turn') {
        first.requestId = next.requestId = 'shared-request'
        history.push(createUserMessage({ content: 'continue' }))
      }
      history.push(next, toolResult('c'))
      const before = JSON.stringify(history)
      const rows = normalizeMessages(history)
      for (const visible of [history, rows, reorderMessagesInUI(rows, [])]) {
        expect(getSiblingToolUseIDs(rows[0]!, visible)).toEqual(new Set(['a', 'b']))
        const lookup = buildMessageLookups(rows, visible)
        expect(lookup.siblingToolUseIDs.get('b')).toEqual(new Set(['a', 'b']))
        expect(lookup.siblingToolUseIDs.get('c')).toEqual(new Set(['c']))
      }
      expect(JSON.stringify(history)).toBe(before)
    },
  )

  test('groups only the parallel calls and their results after terminal reordering', async () => {
    const { AgentTool } = await import('../tools/AgentTool/AgentTool.js')
    const call = (id: string) => ({
      type: 'tool_use', name: AgentTool.name, id, input: {},
    } satisfies ContentBlockParam)
    const first = assistant('shared', [call('a'), call('b')])
    const second = assistant('shared', [call('c')])
    delete first.message.id
    delete second.message.id
    const rows = normalizeMessages([first, toolResult('b'), toolResult('a'), second, toolResult('c')])
    const visible = reorderMessagesInUI(rows, [])
    expect(applyGrouping(visible, [AgentTool]).messages).toMatchObject([
      { type: 'grouped_tool_use', messages: [rows[0], rows[1]], results: [rows[3], rows[2]] },
      rows[4], rows[5],
    ])
    expect(applyGrouping(visible, [AgentTool], true).messages).toBe(visible)
    expect(JSON.parse(JSON.stringify(rows[0])).message).not.toHaveProperty('id')

    const a = assistant('reused', [call('a')])
    const b = assistant('reused', [call('b')])
    a.message.stop_reason = null
    const prompt = createUserMessage({ content: 'try again' })
    const turns = normalizeMessages([a, toolResult('a'), prompt, b, toolResult('b')])
    expect(applyGrouping(turns, [AgentTool]).messages).toEqual(turns)
    const stream = normalizeMessages([a, toolResult('a'), b, toolResult('b')])
    expect(applyGrouping(stream, [AgentTool]).messages).toMatchObject([
      { type: 'grouped_tool_use', messages: [stream[0], stream[2]], results: [stream[1], stream[3]] },
    ])
  })

  test('old server and MCP calls cannot finish a new turn using the same IDs', () => {
    const server = { type: 'server_tool_use', id: 'search', name: 'web_search', input: {} } as const
    const mcp = { type: 'mcp_tool_use', id: 'mcp', name: 'find', server_name: 'test', input: {} } as const
    const old = assistant('same', [
      server, mcp, { type: 'mcp_tool_result', tool_use_id: 'mcp', content: 'ok', is_error: false },
    ])
    const active = assistant('same', [server, mcp])
    const prompt = createUserMessage({ content: 'again' })
    const history = [old, prompt, active]
    const before = JSON.stringify(history)
    const rows = normalizeMessages(history)
    const visible = reorderMessagesInUI(rows, [])
    const ids = visible.flatMap(row => {
      if (row.type !== 'assistant') return []
      const block = row.message.content[0]
      return block.type === 'server_tool_use' || block.type === 'mcp_tool_use' ? [block.id] : []
    })
    const pending = buildMessageLookups(rows, visible)
    expect(pending.resolvedToolUseIDs.has('search')).toBe(false)
    expect(pending.resolvedToolUseIDs.has('mcp')).toBe(false)
    expect(ids.slice(2)).toEqual(['search', 'mcp'])
    expect(new Set(ids).size).toBe(4)
    expect(pending.resolvedToolUseIDs).toEqual(new Set(ids.slice(0, 2)))
    expect(pending.erroredToolUseIDs).toEqual(new Set([ids[0]!]))
    expect(visible[2]).toMatchObject({ message: { content: [{ tool_use_id: ids[1] }] } })
    const firstOnly = buildMessageLookups(rows, [old])
    expect(firstOnly.resolvedToolUseIDs.has('search')).toBe(false)
    expect(firstOnly.resolvedToolUseIDs.has('mcp')).toBe(true)
    expect(firstOnly.erroredToolUseIDs.has('mcp')).toBe(false)
    const ended = buildMessageLookups(rows, [...visible, prompt])
    expect(ended.erroredToolUseIDs).toEqual(new Set([ids[0]!, 'search', 'mcp']))
    expect(JSON.stringify(history)).toBe(before)
  })

  test('an interleaved advisor error resolves only the issuing request', () => {
    const call = { type: 'server_tool_use', id: 'same', name: 'advisor', input: {} } as const
    const a = assistant('reply', [call])
    const b = assistant('reply', [call])
    const error = assistant('reply', [{
      type: 'advisor_tool_result', tool_use_id: 'same',
      content: { type: 'advisor_tool_result_error', error_code: 'unavailable' },
    }])
    const tail = assistant('reply', [{ type: 'text', text: 'pending', citations: null }])
    a.requestId = error.requestId = 'first'
    b.requestId = tail.requestId = 'second'
    const rows = normalizeMessages([a, b, error, tail])
    const visible = reorderMessagesInUI(rows, [])
    const [first] = visible
    const block = first?.type === 'assistant' && first.message.content[0]
    if (!block || block.type !== 'server_tool_use') throw new Error('missing advisor call')
    expect(block.id).not.toBe('same')
    expect(visible[2]).toMatchObject({ message: { content: [{ tool_use_id: block.id }] } })
    const lookups = buildMessageLookups(rows, visible)
    expect(lookups.resolvedToolUseIDs).toEqual(new Set([block.id]))
    expect(lookups.erroredToolUseIDs).toEqual(new Set([block.id]))
  })

  test('only the current response can have pending server and MCP tools', () => {
    const previous = assistant('shared', [
      { type: 'server_tool_use', id: 'old', name: 'web_search', input: {} },
      { type: 'mcp_tool_use', id: 'done', name: 'find', server_name: 'fixture', input: {} },
      { type: 'mcp_tool_result', tool_use_id: 'done', content: 'ok', is_error: false },
    ])
    const active = assistant('shared', [
      { type: 'text', text: 'Searching', citations: null },
      { type: 'mcp_tool_use', id: 'mcp', name: 'find', server_name: 'fixture', input: {} },
      { type: 'server_tool_use', id: 'current', name: 'web_search', input: {} },
    ])
    const prompt = createUserMessage({ content: 'continue' })
    const turns = [previous, prompt, active]
    const acrossTurns = buildMessageLookups(normalizeMessages(turns), turns)
    expect(acrossTurns.erroredToolUseIDs).toEqual(new Set(['old']))
    delete previous.message.id
    delete active.message.id
    const history = [previous, active]
    const rows = normalizeMessages(history)
    for (const visible of [history, rows]) {
      const pending = buildMessageLookups(rows, visible)
      expect(pending.erroredToolUseIDs).toEqual(new Set(['old']))
      expect(pending.resolvedToolUseIDs).toEqual(new Set(['old', 'done']))
      const ended = buildMessageLookups(rows, [...visible, prompt])
      expect(ended.erroredToolUseIDs).toEqual(new Set(['old', 'mcp', 'current']))
    }
  })
})

describe('normalizeMessagesForAPI assistant fragment indexing', () => {
  test('keeps restored batches and the final answer in order when a gateway reuses an ID', () => {
    const first = assistant('shared', [toolUse('a'), toolUse('b')])
    const second = assistant('shared', [toolUse('c'), toolUse('d')])
    const answer = assistant('shared', [{ type: 'text', text: 'done', citations: null }])
    const prompt = createUserMessage({ content: 'read files' })
    const next = createUserMessage({ content: 'continue' })
    const history = [
      prompt, first, toolResult('b'), toolResult('a'),
      second, toolResult('c'), toolResult('d'), answer, next,
    ]
    const restored: Message[] = JSON.parse(JSON.stringify(history))
    const wire = normalizeMessagesForAPI(restored)
    expect(wire.map(row => row.message.content)).toEqual([
      'read files', first.message.content,
      [expect.objectContaining({ tool_use_id: 'b' }), expect.objectContaining({ tool_use_id: 'a' })],
      second.message.content,
      [expect.objectContaining({ tool_use_id: 'c' }), expect.objectContaining({ tool_use_id: 'd' })],
      answer.message.content, 'continue',
    ])
    expect(ensureToolResultPairing(wire)).toEqual(wire)
    expect(wire.at(-2)?.uuid).toBe(answer.uuid)
    expect(JSON.stringify(restored)).toBe(JSON.stringify(history))
  })

  for (const identity of ['legacy', 'reused', 'request-only']) {
    test(`keeps separate tool rounds in the API (${identity})`, () => {
      const first = assistant('response', [toolUse('a')])
      const next = assistant('response', [toolUse('b')])
      if (identity !== 'reused') {
        delete first.message.id
        delete next.message.id
      }
      if (identity !== 'legacy') {
        first.requestId = 'request-1'
        next.requestId = 'request-2'
      }
      const history = [first, toolResult('a'), next, toolResult('b')]
      expect(normalizeMessagesForAPI(history)).toEqual(history)
    })
  }

  test('request-only fragments retain thinking through recovery and tool results', () => {
    const thinking = assistant('id', [{ type: 'thinking', thinking: 'step', signature: 'valid' }])
    const first = assistant('id', [toolUse('a')])
    const second = assistant('id', [toolUse('b')])
    for (const row of [thinking, first, second]) {
      delete row.message.id
      row.requestId = 'request'
    }
    const history = [thinking, first, toolResult('a'), second, toolResult('b')]
    const wire = normalizeMessagesForAPI(filterOrphanedThinkingOnlyMessages(history))
    expect(wire).toHaveLength(2)
    expect(wire[0]?.message.content).toEqual([...thinking.message.content, toolUse('a'), toolUse('b')])
    expect(wire[0]?.message).not.toHaveProperty('id')
  })

  test('keeps interleaved legacy calls together and their final text after the results', () => {
    const first = assistant('shared', [toolUse('a'), toolUse('c')])
    const second = assistant('shared', [toolUse('b')])
    const answer = assistant('shared', [{ type: 'text', text: 'done', citations: null }])
    const wire = normalizeMessagesForAPI([
      first, toolResult('a'), second, toolResult('b'), toolResult('c'), answer,
    ])
    expect(wire).toHaveLength(3)
    expect(wire[0]?.message.content).toEqual([toolUse('a'), toolUse('c'), toolUse('b')])
    expect(wire[2]).toEqual(answer)
    expect(ensureToolResultPairing(wire)).toEqual(wire)
  })

  test('keeps completed single calls separate when a legacy gateway omits both request and stop metadata', () => {
    const first = assistant('shared', [toolUse('a')])
    const second = assistant('shared', [toolUse('b')])
    delete first.message.stop_reason
    delete second.message.stop_reason
    const answer = assistant('shared', [{ type: 'text', text: 'done', citations: null }])
    const history = [first, toolResult('a'), second, toolResult('b'), answer]
    const wire = normalizeMessagesForAPI(history)
    expect(wire.map(row => row.uuid)).toEqual(history.map(row => row.uuid))
    expect(ensureToolResultPairing(wire)).toEqual(history)
  })

  test('keeps fast results in an open legacy stream until its last tool fragment', () => {
    const first = assistant('shared', [toolUse('a')])
    const second = assistant('shared', [toolUse('b')])
    const third = assistant('shared', [toolUse('c')])
    first.message.stop_reason = null
    second.message.stop_reason = null
    third.message.stop_reason = 'tool_use'
    const next = assistant('shared', [toolUse('d')])
    const answer = assistant('shared', [{ type: 'text', text: 'done', citations: null }])
    const wire = normalizeMessagesForAPI([
      first, toolResult('a'), second, toolResult('b'), third, toolResult('c'),
      next, toolResult('d'), answer,
    ])
    expect(wire[0]?.message.content).toEqual([toolUse('a'), toolUse('b'), toolUse('c')])
    expect(wire[2]).toEqual(next)
    expect(wire[4]).toEqual(answer)
    expect(ensureToolResultPairing(wire)).toEqual(wire)
    expect(normalizeMessagesForAPI(wire)).toEqual(wire)
  })

  test('keeps text inside a pending batch and final text after its last result', () => {
    const first = assistant('shared', [toolUse('a'), toolUse('c')])
    const aside = assistant('shared', [{ type: 'text', text: 'more', citations: null }])
    const second = assistant('shared', [toolUse('b')])
    const answer = assistant('shared', [{ type: 'text', text: 'done', citations: null }])
    const wire = normalizeMessagesForAPI([
      first, toolResult('a'), aside, second, toolResult('b'), toolResult('c'), answer,
    ])
    expect(wire[0]?.message.content).toEqual([
      toolUse('a'), toolUse('c'), toolUse('b'), ...aside.message.content,
    ])
    expect(wire[2]).toEqual(answer)
    expect(ensureToolResultPairing(wire)).toEqual(wire)
  })

  test('a prompt merged into a tool result separates reused response IDs', () => {
    const first = assistant('shared', [toolUse('a')])
    const second = assistant('shared', [toolUse('b')])
    first.requestId = 'same-request'
    second.requestId = 'same-request'
    const prompt = createUserMessage({ content: 'try again' })
    const wire = normalizeMessagesForAPI([first, toolResult('a'), prompt, second, toolResult('b')])
    expect(wire.map(row => row.type)).toEqual(['assistant', 'user', 'assistant', 'user'])
    expect(wire[1]?.message.content).toContainEqual({ type: 'text', text: 'try again' })
    expect(wire[2]).toEqual(second)
  })

  test('orphaned thinking cannot borrow another request or a later prompt', () => {
    const thinking = assistant('shared', [{ type: 'thinking', thinking: 'old', signature: 'old' }])
    const next = assistant('shared', [{ type: 'text', text: 'done', citations: null }])
    const prompt = createUserMessage({ content: 'next' })
    expect(normalizeMessagesForAPI([thinking, prompt, next])).toEqual([prompt, next])
    thinking.requestId = 'old'
    next.requestId = 'new'
    expect(normalizeMessagesForAPI([thinking, next])).toEqual([next])
  })

  test('a completed legacy tool batch cannot validate a later orphaned thinking block', () => {
    const first = assistant('shared', [toolUse('a')])
    const result = toolResult('a')
    const orphan = assistant('shared', [{ type: 'redacted_thinking', data: 'old' }])
    const history = [first, result, orphan]
    expect(filterOrphanedThinkingOnlyMessages(history)).toEqual([first, result])
    expect(normalizeMessagesForAPI(history)).toEqual([first, result])
  })

  test('preserves a 10,000-step tool-result chain', () => {
    const messages: Message[] = [createUserMessage({ content: 'start' })]

    for (let i = 0; i < 10_000; i++) {
      const toolId = `tool-${i}`
      messages.push(
        assistant(`response-${i}`, [toolUse(toolId)]),
        toolResult(toolId),
      )
    }

    const normalized = normalizeMessagesForAPI(messages)
    const assistants = normalized.filter(
      (message): message is AssistantMessage => message.type === 'assistant',
    )
    const toolResults = normalized.filter(message => message.type === 'user')

    expect(normalized).toHaveLength(20_001)
    expect(assistants).toHaveLength(10_000)
    expect(toolResults).toHaveLength(10_001)
    expect(assistants.at(-1)?.message.id).toBe('response-9999')
    expect(toolResults.at(-1)?.message.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'tool-9999',
        content: 'ok',
      },
    ])
  })

  test('merges interleaved response IDs across tool-result messages', () => {
    const normalized = normalizeMessagesForAPI([
      assistant('response-a', [toolUse('tool-a')]),
      toolResult('tool-a'),
      assistant('response-b', [toolUse('tool-b')]),
      toolResult('tool-b'),
      assistant('response-a', [{ type: 'text', text: 'A complete', citations: null }]),
      assistant('response-b', [{ type: 'text', text: 'B complete', citations: null }]),
    ])

    const assistants = normalized.filter(
      (message): message is AssistantMessage => message.type === 'assistant',
    )

    expect(assistants.map(message => message.message.id)).toEqual([
      'response-a',
      'response-b',
    ])
    expect(assistants[0]!.message.content.map(block => block.type)).toEqual([
      'tool_use',
      'text',
    ])
    expect(assistants[1]!.message.content.map(block => block.type)).toEqual([
      'tool_use',
      'text',
    ])
  })

  test('does not merge the same response ID across a normal user turn', () => {
    const normalized = normalizeMessagesForAPI([
      assistant('response-a', [{ type: 'text', text: 'before', citations: null }]),
      createUserMessage({ content: 'next turn' }),
      assistant('response-a', [{ type: 'text', text: 'after', citations: null }]),
    ])

    const assistants = normalized.filter(
      (message): message is AssistantMessage => message.type === 'assistant',
    )

    expect(assistants).toHaveLength(2)
    expect(
      assistants.map(message =>
        message.message.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join(''),
      ),
    ).toEqual(['before', 'after'])
  })
})

describe('normalizeMessagesForAPI tool-result media', () => {
  test('preserves nested images from restored messages at the API boundary', () => {
    const image = {
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: 'image/png' as const,
        data: 'AAECAwQ=',
      },
    }
    const message = createUserMessage({
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'read-1',
          content: [image],
        },
      ],
    })

    const [normalized] = normalizeMessagesForAPI([message])

    expect(normalized?.type).toBe('user')
    if (normalized?.type === 'user') {
      expect(normalized.message.content).toEqual([
        {
          type: 'tool_result',
          tool_use_id: 'read-1',
          content: [image],
        },
      ])
    }
  })

  test('keeps parallel tool results contiguous and preserves their ownership', () => {
    const imageA = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'A' },
    }
    const imageB = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'B' },
    }
    const message = createUserMessage({
      content: [
        { type: 'tool_result', tool_use_id: 'tool-a', content: [imageA] },
        { type: 'tool_result', tool_use_id: 'tool-b', content: [imageB] },
      ],
    })

    const [normalized] = normalizeMessagesForAPI([message])

    expect(normalized?.type).toBe('user')
    if (normalized?.type === 'user') {
      expect(normalized.message.content).toEqual([
        { type: 'tool_result', tool_use_id: 'tool-a', content: [imageA] },
        { type: 'tool_result', tool_use_id: 'tool-b', content: [imageB] },
      ])
    }
  })
})

describe('stripSignatureBlocksAfterModelChange', () => {
  test('removes protected thinking from history produced by another model', () => {
    const previous = assistant('response-a', [
      { type: 'redacted_thinking', data: 'encrypted reasoning' },
      { type: 'thinking', thinking: 'visible reasoning', signature: 'model-bound' },
      { type: 'text', text: 'Keep this answer.', citations: null },
    ])
    previous.message.model = 'gpt-luna'

    const messages = [previous, createUserMessage({ content: 'Continue' })]
    const result = stripSignatureBlocksAfterModelChange(messages, 'deepseek-v4-flash')

    expect(result).not.toBe(messages)
    expect(result[0]?.type).toBe('assistant')
    if (result[0]?.type === 'assistant') {
      expect(result[0].message.content).toEqual([
        { type: 'text', text: 'Keep this answer.', citations: null },
      ])
    }
    expect(previous.message.content.map(block => block.type)).toEqual([
      'redacted_thinking',
      'thinking',
      'text',
    ])
  })

  test('preserves protected thinking when the model has not changed', () => {
    const previous = assistant('response-a', [
      { type: 'redacted_thinking', data: 'encrypted reasoning' },
      { type: 'text', text: 'Keep all blocks.', citations: null },
    ])
    previous.message.model = 'deepseek-v4-flash'
    const messages = [previous, createUserMessage({ content: 'Continue' })]

    expect(
      stripSignatureBlocksAfterModelChange(messages, 'deepseek-v4-flash[1m]'),
    ).toBe(messages)
  })

  test('leaves history without protected thinking untouched', () => {
    const messages = [createUserMessage({ content: 'Continue' })]

    expect(
      stripSignatureBlocksAfterModelChange(messages, 'deepseek-v4-flash'),
    ).toBe(messages)
  })

  test('keeps removing the old model thinking after the new model has thought', () => {
    // Streaming stores each block as its own same-id assistant message.
    const geminiThinking = assistant('gemini-turn', [
      { type: 'thinking', thinking: '', signature: '' },
    ])
    const geminiSignature = assistant('gemini-turn', [
      {
        type: 'redacted_thinking',
        data: 'cc-haha:gemini-thought-signature:v1:abc',
      },
    ])
    const geminiTool = assistant('gemini-turn', [toolUse('tool-gemini')])
    const deepseekThinking = assistant('deepseek-turn', [
      { type: 'thinking', thinking: 'plan', signature: 'deepseek-sig' },
    ])
    const deepseekTool = assistant('deepseek-turn', [toolUse('tool-deepseek')])
    for (const message of [geminiThinking, geminiSignature, geminiTool]) {
      message.message.model = 'gemini-4-argon'
    }
    for (const message of [deepseekThinking, deepseekTool]) {
      message.message.model = 'deepseek-flash'
    }
    const messages = [
      createUserMessage({ content: 'start' }),
      geminiThinking,
      geminiSignature,
      geminiTool,
      toolResult('tool-gemini'),
      createUserMessage({ content: 'continue' }),
      deepseekThinking,
      deepseekTool,
      toolResult('tool-deepseek'),
      createUserMessage({ content: 'next question' }),
    ]

    const forAPI = normalizeMessagesForAPI(
      stripSignatureBlocksAfterModelChange(messages, 'deepseek-flash'),
    )

    const assistantBlocks = forAPI
      .filter(message => message.type === 'assistant')
      .map(message => message.message.content.map(block => block.type))
    expect(assistantBlocks).toEqual([
      ['tool_use'],
      ['thinking', 'tool_use'],
    ])
  })
})

describe('malformed provider tool arguments', () => {
  test('preserves invalid JSON as a bounded marker rather than executable empty input', () => {
    const raw = '{"path":' + 'x'.repeat(3000)
    const [block] = normalizeContentFromAPI([{ type: 'tool_use', id: 'bad-call', name: 'TaskList', input: raw }], [])
    expect(block).toEqual({ type: 'tool_use', id: 'bad-call', name: 'TaskList', input: { __unparsedToolInput: { raw: raw.slice(0, 2048), len: raw.length } } })
  })

  test('retains existing history markers and still accepts genuine empty input', () => {
    const marker = { __unparsedToolInput: { raw: '{broken', len: 7 } }
    const normalized = normalizeContentFromAPI([
      { type: 'tool_use', id: 'historical', name: 'Read', input: marker },
      { type: 'tool_use', id: 'empty', name: 'TaskList', input: '' },
      { type: 'tool_use', id: 'valid', name: 'TaskList', input: '{}' },
      { type: 'tool_use', id: 'null', name: 'TaskList', input: ' null ' },
    ], [])
    expect(normalized.map(block => block.type === 'tool_use' ? block.input : null)).toEqual([marker, {}, {}, {}])
  })
})


test('malformed and restored markers bypass TaskOutput default injection and survive API history normalization', () => {
  const tool = { name: 'TaskOutput' } as Tool
  const raw = '{truncated'
  const marker = { __unparsedToolInput: { raw, len: raw.length } }
  for (const input of [raw, marker]) {
    const blocks = normalizeContentFromAPI([{ type: 'tool_use', id: 'task-output', name: tool.name, input }], [tool])
    expect(blocks[0]).toMatchObject({ input: marker })
    const restored = JSON.parse(JSON.stringify(createAssistantMessage({ content: blocks })))
    const history = normalizeMessagesForAPI([restored, toolResult('task-output')], [tool])
    expect(history[0]!.message.content).toEqual([{ type: 'tool_use', id: 'task-output', name: tool.name, input: marker }])
  }
})

test('legacy ordinary tool-use JSON still round-trips without a migration', () => {
  const tool = { name: 'Read' } as Tool
  const historical = JSON.parse(JSON.stringify(assistant('legacy-response', [toolUse('legacy-read')])))
  const blocks = normalizeContentFromAPI(historical.message.content, [tool])
  expect(blocks).toEqual(historical.message.content)
  historical.message.content = blocks
  const replay = normalizeMessagesForAPI([historical, toolResult('legacy-read')], [tool])
  expect(replay[0]!.message.content).toEqual(historical.message.content)
})

type ApiBlock = { type: string; text?: string; tool_use_id?: string }

function imageBlock(chars: number) {
  return {
    type: 'image' as const,
    source: {
      type: 'base64' as const,
      media_type: 'image/png' as const,
      data: 'A'.repeat(chars),
    },
  }
}

function screenshotResult(id: string, chars: number) {
  return createUserMessage({
    content: [
      { type: 'tool_result', tool_use_id: id, content: [imageBlock(chars)] },
    ] as ContentBlockParam[],
  })
}

// The real classifier, so the anchor is exactly what a relay's 413 produces.
function requestTooLargeAnchor() {
  return getAssistantMessageFromError(
    new APIError(413, undefined, '413 Request Entity Too Large', undefined),
    'claude-sonnet-5-5',
  )
}

function allBlocks(
  messages: ReturnType<typeof normalizeMessagesForAPI>,
): ApiBlock[] {
  const blocks: ApiBlock[] = []
  for (const message of messages) {
    const content = message.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      blocks.push(block)
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        blocks.push(...block.content)
      }
    }
  }
  return blocks
}

const imagesIn = (blocks: ApiBlock[]) => blocks.filter(b => b.type === 'image')
// Attachment text is wrapped in a system reminder, which adds a trailing newline.
const placeholdersIn = (blocks: ApiBlock[]) =>
  blocks.filter(b => b.type === 'text' && String(b.text).trim() === '[image]')
const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

describe('normalizeMessagesForAPI after a request-too-large rejection', () => {
  test('replaces images from every earlier turn, including ones nested in tool results', () => {
    const history: Message[] = [createUserMessage({ content: 'do a long GUI task' })]
    for (let i = 0; i < 3; i++) {
      history.push(assistant(`a${i}`, [toolUse(`s${i}`)]), screenshotResult(`s${i}`, 300_000))
    }
    const fresh = createUserMessage({
      content: [{ type: 'text', text: 'try again' }, imageBlock(1_000)] as ContentBlockParam[],
    })

    const normalized = normalizeMessagesForAPI([...history, requestTooLargeAnchor(), fresh])
    const blocks = allBlocks(normalized)

    // Only the image sent after the rejection is still a real image.
    expect(imagesIn(blocks)).toHaveLength(1)
    expect(placeholdersIn(blocks)).toHaveLength(3)
    // Placeholders replace media in place, so tool_use/tool_result pairing holds.
    expect(
      blocks.filter(b => b.type === 'tool_result').map(b => b.tool_use_id),
    ).toEqual(['s0', 's1', 's2'])
    expect(bytesOf(normalized)).toBeLessThan(20_000)
  })

  test('covers images from @-mentioned files, which are rebuilt on every normalization', () => {
    const mention = createAttachmentMessage({
      type: 'file',
      filename: '/tmp/shot.png',
      displayPath: 'shot.png',
      content: {
        type: 'image',
        file: { base64: 'A'.repeat(300_000), type: 'image/png', originalSize: 225_000 },
      },
    } as never)
    const history = [
      mention,
      createUserMessage({ content: 'what is in @shot.png?' }),
      assistant('a0', [{ type: 'text', text: 'A screenshot.', citations: null }]),
    ]
    const followUp = createUserMessage({ content: 'and now?' })

    // Without a rejection the attachment really does contribute an image.
    expect(imagesIn(allBlocks(normalizeMessagesForAPI([...history, followUp])))).toHaveLength(1)

    const blocks = allBlocks(
      normalizeMessagesForAPI([...history, requestTooLargeAnchor(), followUp]),
    )
    expect(imagesIn(blocks)).toHaveLength(0)
    expect(placeholdersIn(blocks)).toHaveLength(1)
  })

  test('leaves a history without media exactly as it was', () => {
    const history: Message[] = [createUserMessage({ content: 'dump the logs' })]
    for (let i = 0; i < 3; i++) {
      history.push(
        assistant(`a${i}`, [toolUse(`t${i}`)]),
        createUserMessage({
          content: [
            { type: 'tool_result', tool_use_id: `t${i}`, content: 'x'.repeat(50_000) },
          ] as ContentBlockParam[],
        }),
      )
    }
    const followUp = createUserMessage({ content: 'compact it' })

    expect(
      normalizeMessagesForAPI([...history, requestTooLargeAnchor(), followUp]).map(
        m => m.message.content,
      ),
    ).toEqual(normalizeMessagesForAPI([...history, followUp]).map(m => m.message.content))
  })

  test('holds for any model: the byte limit belongs to the provider, not to one model', () => {
    const history = [
      createUserMessage({ content: 'screenshot it' }),
      assistant('a0', [toolUse('s0')]),
      screenshotResult('s0', 300_000),
    ]
    const followUp = createUserMessage({ content: 'continue' })

    const normalized = normalizeMessagesForAPI(
      [...history, requestTooLargeAnchor(), followUp],
      [],
      'a-different-model',
    )

    expect(imagesIn(allBlocks(normalized))).toHaveLength(0)
  })

  test.each([
    'Request too large (max 20MB). Try with a smaller file.',
    'Request too large (max 20MB). Double press esc to go back and try with a smaller file.',
  ])('still recognizes transcripts saved with the old wording: %s', legacyText => {
    const legacyAnchor = createAssistantAPIErrorMessage({ content: legacyText })
    expect(legacyAnchor.businessErrorCode).toBeUndefined()
    const history = [
      createUserMessage({ content: 'screenshot it' }),
      assistant('a0', [toolUse('s0')]),
      screenshotResult('s0', 300_000),
      assistant('a1', [toolUse('s1')]),
      screenshotResult('s1', 300_000),
    ]

    const blocks = allBlocks(
      normalizeMessagesForAPI([...history, legacyAnchor, createUserMessage({ content: 'go on' })]),
    )

    expect(imagesIn(blocks)).toHaveLength(0)
    expect(placeholdersIn(blocks)).toHaveLength(2)
  })

  test('other media rejections stay scoped to the turn they followed', () => {
    const earlier = createUserMessage({
      content: [{ type: 'text', text: 'first' }, imageBlock(1_000)] as ContentBlockParam[],
    })
    const oversized = createUserMessage({
      content: [{ type: 'text', text: 'second' }, imageBlock(1_000)] as ContentBlockParam[],
    })
    const anchor = createAssistantAPIErrorMessage({
      content: getImageTooLargeErrorMessage(),
      businessErrorCode: BUSINESS_ERROR_CODES.IMAGE_TOO_LARGE,
    })

    const blocks = allBlocks(
      normalizeMessagesForAPI([
        earlier,
        assistant('a0', [{ type: 'text', text: 'ok', citations: null }]),
        oversized,
        anchor,
        createUserMessage({ content: 'retry' }),
      ]),
    )

    // Only the rejected turn loses its image; earlier turns are not touched.
    expect(imagesIn(blocks)).toHaveLength(1)
  })
})

describe('replaceMediaWithPlaceholders', () => {
  test('replaces top-level and tool-result media without touching the input', () => {
    const message = createUserMessage({
      content: [
        { type: 'text', text: 'see attached' },
        imageBlock(10),
        {
          type: 'document',
          source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' },
        },
        {
          type: 'tool_result',
          tool_use_id: 't1',
          content: [imageBlock(10), { type: 'text', text: 'caption' }],
        },
      ] as ContentBlockParam[],
    })
    const before = JSON.stringify(message)

    const replaced = replaceMediaWithPlaceholders(message)

    expect(replaced.message.content).toEqual([
      { type: 'text', text: 'see attached' },
      { type: 'text', text: '[image]' },
      { type: 'text', text: '[document]' },
      {
        type: 'tool_result',
        tool_use_id: 't1',
        content: [
          { type: 'text', text: '[image]' },
          { type: 'text', text: 'caption' },
        ],
      },
    ])
    expect(JSON.stringify(message)).toBe(before)
  })

  test('returns the same message when it has no media', () => {
    const text = createUserMessage({ content: 'plain text' })
    const blocks = createUserMessage({
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
      ] as ContentBlockParam[],
    })

    expect(replaceMediaWithPlaceholders(text)).toBe(text)
    expect(replaceMediaWithPlaceholders(blocks)).toBe(blocks)
  })
})

describe('stream retry display', () => {
  test("a mid-stream re-send clears the failed attempt's streaming tool calls", async () => {
    const { createSystemStreamingFallbackMessage, handleMessageFromStream } = await import('./messages.js')
    let toolUses: StreamingToolUse[] = []
    const delivered: Message[] = []
    function receive(message: StreamEvent | Message) {
      handleMessageFromStream(
        message,
        value => delivered.push(value),
        () => {},
        () => {},
        update => { toolUses = update(toolUses) },
      )
    }
    const start: StreamEvent = {
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'stale', name: 'Write', input: {} },
      },
    }
    receive(start)
    receive({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"file_path":' },
      },
    })
    expect(toolUses).toMatchObject([
      { index: 0, contentBlock: { id: 'stale' }, unparsedToolInput: '{"file_path":' },
    ])
    const retry = createSystemStreamingFallbackMessage('stream_retry')
    receive(retry)
    expect(toolUses).toEqual([])
    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toBe(retry)

    receive(start)
    receive(createUserMessage({ content: 'unrelated' }))
    expect(toolUses).toHaveLength(1)
  })
})

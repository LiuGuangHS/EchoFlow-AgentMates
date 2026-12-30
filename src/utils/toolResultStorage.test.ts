import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as growthbook from '../services/analytics/growthbook.js'
import { createAssistantMessage, createUserMessage } from './messages.js'
import * as sessionStorage from './sessionStorage.js'
import { createContentReplacementState, enforceToolResultBudget } from './toolResultStorage.js'

test('only parallel results of the same response share a per-message budget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tool-result-budget-'))
  try {
    using project = spyOn(sessionStorage, 'getProjectDir').mockReturnValue(directory)
    using limit = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValue(3)
    const call = (id: string) => createAssistantMessage({
      content: [{ type: 'tool_use', id, name: 'Bash', input: {} }],
    })
    const result = (id: string) => createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
    })
    const first = call('a')
    const second = call('b')
    first.message.id = second.message.id = 'reused'
    first.requestId = 'request-1'
    second.requestId = 'request-2'
    const history = [first, result('a'), second, result('b')]
    const state = createContentReplacementState()
    const independent = await enforceToolResultBudget(history, state)
    expect(independent.newlyReplaced).toEqual([])
    expect(independent.messages).toBe(history)
    expect(state.seenIds).toEqual(new Set(['a', 'b']))

    delete first.requestId
    delete second.requestId
    const nextTurn = [first, result('a'), createUserMessage({ content: 'continue' }), second, result('b')]
    const separate = await enforceToolResultBudget(nextTurn, createContentReplacementState())
    expect(separate.messages).toBe(nextTurn)

    first.message.stop_reason = null
    const parallel = await enforceToolResultBudget(history, createContentReplacementState())
    expect(parallel.newlyReplaced).toHaveLength(1)
    expect(parallel.newlyReplaced[0]?.replacement).toContain(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as growthbook from '../services/analytics/growthbook.js'
import { createAssistantMessage, createUserMessage, normalizeMessagesForAPI } from './messages.js'
import * as sessionStorage from './sessionStorage.js'
import {
  applyToolResultBudget,
  createContentReplacementState,
  enforceToolResultBudget,
  reconstructContentReplacementState,
} from './toolResultStorage.js'

test.each(['tool_use', 'missing'] as const)(
  'completed legacy batches keep independent result budgets with stop metadata %s',
  async stop => {
    const directory = await mkdtemp(join(tmpdir(), 'tool-result-budget-'))
    try {
      using project = spyOn(sessionStorage, 'getProjectDir').mockReturnValue(directory)
      using limit = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValue(3)
      const history = ['a', 'b'].flatMap(id => {
        const call = createAssistantMessage({
          content: [{ type: 'tool_use', id, name: 'Bash', input: {} }],
        })
        call.message.id = 'shared'
        if (stop === 'missing') delete call.message.stop_reason
        else call.message.stop_reason = stop
        return [call, createUserMessage({
          content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
        })]
      })
      expect(normalizeMessagesForAPI(history)).toEqual(history)
      const state = createContentReplacementState()
      const result = await enforceToolResultBudget(history, state)
      expect(result.newlyReplaced).toEqual([])
      expect(result.messages).toBe(history)
      expect(state.seenIds).toEqual(new Set(['a', 'b']))
      const resumed = reconstructContentReplacementState(history.slice(0, 2), [])
      expect(await applyToolResultBudget(history, resumed)).toBe(history)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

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
    expect(await applyToolResultBudget(nextTurn, createContentReplacementState())).toBe(nextTurn)
    expect(normalizeMessagesForAPI(history)).toHaveLength(2)
    const parallel = await enforceToolResultBudget(history, createContentReplacementState())
    expect(parallel.newlyReplaced).toHaveLength(1)
    expect(parallel.newlyReplaced[0]?.replacement).toContain(directory)
    const frozen = reconstructContentReplacementState(history, [])
    expect(await applyToolResultBudget(history, frozen)).toBe(history)
    const frozenFirst = reconstructContentReplacementState(history.slice(0, 2), [])
    const continued = await enforceToolResultBudget(history, frozenFirst)
    expect(continued.newlyReplaced.map(record => record.toolUseId)).toEqual(['b'])
    expect(continued.messages[1]).toBe(history[1])
    const resumed = reconstructContentReplacementState(history, parallel.newlyReplaced)
    const writes: unknown[] = []
    expect(await applyToolResultBudget(history, resumed, records => writes.push(records)))
      .toEqual(parallel.messages)
    expect(writes).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

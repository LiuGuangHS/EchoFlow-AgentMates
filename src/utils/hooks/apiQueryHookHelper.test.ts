import { expect, expectTypeOf, spyOn, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import * as api from '../../services/api/claude.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { AssistantMessage, SystemCompactBoundaryMessage } from '../../types/message.js'
import { createAssistantMessage, createCompactBoundaryMessage } from '../messages.js'
import { asSystemPrompt } from '../systemPromptType.js'
import { createApiQueryHook, type ApiQueryResult } from './apiQueryHookHelper.js'

test.each([{ id: undefined }, { id: 'message-id' }])('query hooks keep message and request IDs separate (%j)', async ({ id }) => {
  const reply = createAssistantMessage({ content: '  done  ' })
  reply.requestId = 'request-id'
  if (id === undefined) delete reply.message.id
  else reply.message.id = id
  using query = spyOn(api, 'queryModelWithoutStreaming').mockResolvedValue(reply)
  const boundary: SystemCompactBoundaryMessage = {
    ...createCompactBoundaryMessage('manual', 12),
    logicalParentUuid: null,
  }
  const results: ApiQueryResult<string>[] = []
  const hook = createApiQueryHook<string>({
    name: 'skill_improvement',
    shouldRun: async () => true,
    buildMessages: context => context.messages,
    getModel: () => 'fixture',
    parseResponse: content => content,
    logResult: result => results.push(result),
  })
  await hook({
    messages: [boundary],
    systemPrompt: asSystemPrompt([]),
    userContext: {},
    systemContext: {},
    toolUseContext: createToolUseContext(getDefaultAppState()),
  })

  expect(query).toHaveBeenCalledTimes(1)
  expect(query.mock.calls[0]?.[0].messages).toEqual([boundary])
  expect(results).toHaveLength(1)
  const [result] = results
  if (result?.type !== 'success') throw new Error('Expected a successful query')
  expectTypeOf(result.messageId).toEqualTypeOf<AssistantMessage['message']['id']>()
  expect(result.result).toBe('done')
  expect(result.messageId).toBe(id)
  expect(reply.requestId).toBe('request-id')
})

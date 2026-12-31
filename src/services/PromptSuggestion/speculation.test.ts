import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import type { Message } from '../../types/message.js'

test('accepted speculation appends one ordered feedback message only for internal, nonempty results', async () => {
  const original = { ...process.env }
  const home = await mkdtemp(join(tmpdir(), 'speculation-feedback-'))
  try {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, createSandboxedTestEnvironment(home, {
      PATH: original.PATH ?? '',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
    }, original))
    const { createToolUseContext } = await import('../../../tests/fixtures/toolUseContext.js')
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')
    const { createAssistantMessage } = await import('../../utils/messages.js')
    const { asSystemPrompt } = await import('../../utils/systemPromptType.js')
    const { handleSpeculationAccept } = await import('./speculation.js')

    async function accept(messages: Message[]) {
      const toolUseContext = createToolUseContext(getDefaultAppState())
      let emitted: Message[] = []
      const result = await handleSpeculationAccept(
        {
          status: 'active',
          id: 'fixture',
          abort: () => {},
          startTime: 1000,
          messagesRef: { current: messages },
          writtenPathsRef: { current: new Set<string>() },
          boundary: { type: 'complete', completedAt: 3000, outputTokens: 42 },
          suggestionLength: 4,
          toolUseCount: 0,
          isPipelined: false,
          contextRef: {
            current: {
              messages: [],
              systemPrompt: asSystemPrompt([]),
              userContext: {},
              systemContext: {},
              toolUseContext,
            },
          },
        },
        3000,
        toolUseContext.setAppState,
        'next',
        {
          cwd: home,
          readFileState: { current: toolUseContext.readFileState },
          setMessages: update => { emitted = update(emitted) },
        },
      )
      expect(result.queryRequired).toBe(false)
      return emitted
    }

    const reply = createAssistantMessage({ content: 'done' })
    expect((await accept([reply])).map(message => message.type)).toEqual(['user', 'assistant'])
    process.env.USER_TYPE = 'ant'
    expect((await accept([])).map(message => message.type)).toEqual(['user'])
    const emitted = await accept([reply])
    expect(emitted.map(message => message.type)).toEqual(['user', 'assistant', 'system'])
    expect(emitted[2]).toMatchObject({
      level: 'warning', content: '[ANT-ONLY] Speculated 1 turn · 42 tokens · +2s saved (5s this session)',
    })
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(home, { recursive: true, force: true })
  }
})

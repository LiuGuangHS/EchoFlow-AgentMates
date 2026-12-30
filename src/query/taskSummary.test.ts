import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { Message } from '../types/message.js'
import type { CacheSafeParams } from '../utils/forkedAgent.js'

if (!process.env.QUERY_TASK_SUMMARY_TEST) {
  // Feature flags and the optional module replacement are process-wide.
  test('background summaries cannot interrupt a completed tool call', () => {
    const home = mkdtempSync(join(tmpdir(), 'query-summary-'))
    try {
      writeFileSync(join(home, 'fixture.txt'), 'READ_RESULT_MARKER')
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--feature=BG_SESSIONS', 'test', '--isolate', '--max-concurrency=1',
        '--preload', join(import.meta.dir, '../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          QUERY_TASK_SUMMARY_TEST: '1',
          ANTHROPIC_API_KEY: 'offline-summary-fixture',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'query-summary')
    }
  }, 20_000)
} else {
  if (!feature('BG_SESSIONS')) throw new Error('Expected background sessions')
  const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
  const { createAssistantMessage, createUserMessage } = await import('../utils/messages.js')
  const { asSystemPrompt } = await import('../utils/systemPromptType.js')
  const { createAgentId } = await import('../utils/uuid.js')
  const log = await import('../utils/log.js')
  const { query } = await import('../query.js')

  function hasReadResult(messages: Message[]) {
    return messages.some(message =>
      message.type === 'user' && Array.isArray(message.message.content) &&
      message.message.content.some(block =>
        block.type === 'tool_result' && block.tool_use_id === 'read-1' && !block.is_error &&
        typeof block.content === 'string' && block.content.includes('READ_RESULT_MARKER'),
      ),
    )
  }

  test.each([
    { mode: 'placeholder', summarySteps: [], failures: 0 },
    { mode: 'incomplete', summarySteps: [], failures: 0 },
    { mode: 'subagent', summarySteps: [], failures: 0 },
    { mode: 'declined', summarySteps: ['check'], failures: 0 },
    { mode: 'predicate throws', summarySteps: ['check'], failures: 1 },
    { mode: 'generator throws', summarySteps: ['check', 'summary'], failures: 1 },
    { mode: 'generator rejects', summarySteps: ['check', 'summary'], failures: 1 },
    { mode: 'success', summarySteps: ['check', 'summary'], failures: 0 },
  ])(
    'task summary ($mode) preserves one read and one follow-up',
    async ({ mode, summarySteps, failures }) => {
      using read = spyOn(FileReadTool, 'call')
      using errors = spyOn(log, 'logError')
      const steps: string[] = []
      const failure = new Error(mode)
      // The next model call must start while an async summary is still pending.
      const pending = Promise.withResolvers<void>()
      mock.module('../utils/taskSummary.js', () => ({
        ...(mode === 'placeholder' ? { __stubMissing: true } : {}),
        shouldGenerateTaskSummary() {
          steps.push('check')
          if (mode === 'predicate throws') throw failure
          return mode !== 'declined'
        },
        maybeGenerateTaskSummary: mode === 'incomplete' ? undefined : ({ forkContextMessages }: CacheSafeParams) => {
          steps.push(hasReadResult(forkContextMessages) ? 'summary' : 'missing result')
          if (mode === 'generator throws') throw failure
          return pending.promise
        },
      }))

      const toolUseContext = createToolUseContext(getDefaultAppState(), { tools: [FileReadTool] })
      if (mode === 'subagent') toolUseContext.agentId = createAgentId()
      const turn = query({
        messages: [createUserMessage({ content: 'Read the fixture' })],
        systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
        querySource: 'sdk', maxTurns: 2,
        toolUseContext,
        canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
        deps: {
          uuid: randomUUID,
          microcompact: async messages => ({ messages }),
          autocompact: async () => ({ wasCompacted: false }),
          callModel: async function* ({ messages }) {
            if (steps.length === 0) {
              steps.push('model')
              yield createAssistantMessage({ content: [{
                type: 'tool_use', id: 'read-1', name: FileReadTool.name,
                input: { file_path: join(process.cwd(), 'fixture.txt') },
              }] })
              return
            }
            steps.push(hasReadResult(messages) ? 'follow-up' : 'missing result')
            if (mode === 'generator rejects') pending.reject(failure)
            else pending.resolve()
            yield createAssistantMessage({ content: 'done' })
          },
        },
      })
      let step = await turn.next()
      while (step.done !== true) {
        if (step.value.type === 'user' && hasReadResult([step.value])) steps.push('read')
        if (step.value.type === 'stream_request_start' && steps.length > 0) steps.push('next request')
        step = await turn.next()
      }
      expect(step.value).toEqual({ reason: 'completed' })
      expect(read).toHaveBeenCalledTimes(1)
      expect(steps).toEqual(['model', 'read', ...summarySteps, 'next request', 'follow-up'])
      expect(errors.mock.calls.filter(([error]) => error === failure)).toHaveLength(failures)
    },
  )
}

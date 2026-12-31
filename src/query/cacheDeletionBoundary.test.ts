import { feature } from 'bun:bundle'
import { expect, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { MicrocompactResult } from '../services/compact/microCompact.js'
import type { AssistantMessage, SystemMicrocompactBoundaryMessage } from '../types/message.js'

const mode = process.env.QUERY_CACHE_DELETION_FIXTURE
if (!mode) {
  test.each(['enabled', 'disabled'])('query cache deletion boundaries (%s)', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'query-cache-deletion-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...(scenario === 'enabled' ? ['--feature=CACHED_MICROCOMPACT'] : []),
        '--no-env-file', 'test', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '', QUERY_CACHE_DELETION_FIXTURE: scenario,
          ANTHROPIC_API_KEY: 'offline-query-fixture', CLAUDE_CODE_SIMPLE: '1',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'query-cache-deletion')
    }
  }, 20_000)
} else {
  const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { createAssistantMessage, createUserMessage } = await import('../utils/messages.js')
  const { asSystemPrompt } = await import('../utils/systemPromptType.js')
  const { query } = await import('../query.js')

  function runTurn(replies: AssistantMessage[]) {
    return query({
      messages: [createUserMessage({ content: 'Read the fixture' })],
      systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
      toolUseContext: createToolUseContext(getDefaultAppState()), querySource: 'sdk',
      canUseTool: async () => { throw new Error('Unexpected tool call') },
      deps: {
        uuid: randomUUID,
        microcompact: async (messages): Promise<MicrocompactResult> => ({
          messages,
          compactionInfo: {
            pendingCacheEdits: {
              trigger: 'auto', deletedToolIds: ['read-1'], baselineCacheDeletedTokens: 10,
            },
          },
        }),
        autocompact: async () => ({ wasCompacted: false }),
        callModel: async function* () { yield* replies },
      },
    })
  }

  test('a stream ending without an assistant frame produces no cache boundary', async () => {
    const turn = runTurn([])
    let step = await turn.next()
    expect(step).toMatchObject({ done: false, value: { type: 'stream_request_start' } })
    while (step.done === false) {
      expect(step.value.type).not.toBe('assistant')
      if (step.value.type === 'system') expect(step.value.subtype).not.toBe('microcompact_boundary')
      step = await turn.next()
    }
    expect(step.value).toEqual({ reason: 'completed' })
  })

  test('only positive numeric increases produce a boundary for the edited tool', async () => {
    expect(feature('CACHED_MICROCOMPACT') ? 'enabled' : 'disabled').toBe(mode)
    const counts = [22, 10, 7, 0, undefined, '22', Infinity, 15.5, Number.MAX_SAFE_INTEGER + 1]
    const boundaries: Array<
      Pick<SystemMicrocompactBoundaryMessage['microcompactMetadata'], 'tokensSaved' | 'compactedToolIds'> &
      { count: typeof counts[number] }
    > = []
    for (const count of counts) {
      const reply = createAssistantMessage({ content: 'Done' })
      if (count === undefined) {
        delete reply.message.usage
      } else {
        if (!reply.message.usage) throw new Error('Expected usage on the assistant fixture')
        Object.assign(reply.message.usage, { cache_deleted_input_tokens: count })
      }
      const replies: UUID[] = []
      for await (const message of runTurn([reply])) {
        if (message.type === 'assistant') replies.push(message.uuid)
        if (message.type === 'system' && message.subtype === 'microcompact_boundary') {
          const { tokensSaved, compactedToolIds } = message.microcompactMetadata
          boundaries.push({ count, tokensSaved, compactedToolIds })
        }
      }
      expect(replies).toEqual([reply.uuid])
    }
    expect(boundaries).toEqual(mode === 'enabled'
      ? [{ count: 22, tokensSaved: 12, compactedToolIds: ['read-1'] }]
      : [])
  })
}

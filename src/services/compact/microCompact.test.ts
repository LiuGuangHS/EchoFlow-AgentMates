import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { TOOL_RESULT_CLEARED_MESSAGE } from '../../utils/toolResultStorage.js'
import { compactWarningStore } from './compactWarningState.js'
import { microcompactMessages } from './microCompact.js'
import * as timeBased from './timeBasedMCConfig.js'

test('the cached MC flag alone cannot activate a missing implementation', () => {
  // Bun folds feature() at load time. Exercise the shipped placeholder in a fresh process.
  const home = mkdtempSync(join(tmpdir(), 'cached-microcompact-'))
  try {
    const source = `
      import assert from 'node:assert/strict'
      import { feature } from 'bun:bundle'
      import { createUserMessage } from './src/utils/messages.ts'
      import { microcompactMessages, consumePendingCacheEdits, getPinnedCacheEdits }
        from './src/services/compact/microCompact.ts'
      if (!feature('CACHED_MICROCOMPACT')) throw Error('expected cached MC flag')
      for (const content of ['resume', [{ type: 'text', text: 'resume' }]]) {
        const messages = [createUserMessage({ content })]
        const result = await microcompactMessages(messages, undefined, 'repl_main_thread')
        assert.equal(result.messages, messages)
        assert.equal(result.compactionInfo, undefined)
        assert.equal(consumePendingCacheEdits(), null)
        assert.deepEqual(getPinnedCacheEdits(), [])
      }
    `
    const child = Bun.spawnSync(
      [process.execPath, '--no-env-file', '--feature=CACHED_MICROCOMPACT', '-e', source],
      {
        cwd: join(import.meta.dir, '../../..'),
        env: createSandboxedTestEnvironment(home),
        timeout: 10_000,
      },
    )
    expect(child.exitCode, child.stderr.toString()).toBe(0)
  } finally {
    removeTestSandbox(home, 'cached-microcompact')
  }
}, 15_000)

test('time-based compaction clears only older eligible results on the main thread', async () => {
  using config = spyOn(timeBased, 'getTimeBasedMCConfig').mockReturnValue({
    enabled: true,
    gapThresholdMinutes: 60,
    keepRecent: 1,
  })
  const assistant = createAssistantMessage({
    content: [
      { type: 'tool_use', id: 'old', name: 'Read', input: { file_path: 'a' } },
      { type: 'tool_use', id: 'other', name: 'Task', input: {} },
      { type: 'tool_use', id: 'recent', name: 'Read', input: { file_path: 'b' } },
    ],
  })
  assistant.timestamp = new Date(Date.now() - 120 * 60_000).toISOString()
  const user = createUserMessage({
    content: [
      { type: 'tool_result', tool_use_id: 'old', content: 'old file contents' },
      { type: 'tool_result', tool_use_id: 'other', content: 'task output' },
      { type: 'tool_result', tool_use_id: 'recent', content: 'current file contents' },
    ],
  })
  const messages = [assistant, user]
  const source = 'repl_main_thread:outputStyle:custom'
  const suppressed = compactWarningStore.getState()
  try {
    const analysis = await microcompactMessages(messages)
    const agent = await microcompactMessages(messages, undefined, 'agent:custom')
    expect(analysis.messages).toBe(messages)
    expect(agent.messages).toBe(messages)
    const result = await microcompactMessages(messages, undefined, source)
    expect(result.messages[1]).toHaveProperty('message.content', [
      { type: 'tool_result', tool_use_id: 'old', content: TOOL_RESULT_CLEARED_MESSAGE },
      { type: 'tool_result', tool_use_id: 'other', content: 'task output' },
      { type: 'tool_result', tool_use_id: 'recent', content: 'current file contents' },
    ])
    expect(user).toHaveProperty('message.content.0.content', 'old file contents')
    expect(result.compactionInfo).toBeUndefined()
    expect(compactWarningStore.getState()).toBe(true)
    const replay = await microcompactMessages(result.messages, undefined, source)
    expect(replay.messages).toBe(result.messages)
    expect(compactWarningStore.getState()).toBe(false)
  } finally {
    compactWarningStore.setState(() => suppressed)
  }
})

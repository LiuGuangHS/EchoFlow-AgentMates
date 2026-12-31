import { feature } from 'bun:bundle'
import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../../scripts/pr/test-environment.js'
import type { PollRemoteSessionResponse } from '../../teleport.js'
import { ULTRAPLAN_TELEPORT_SENTINEL } from '../ccrSession.js'

// Exercise the bundled-in entry points even when the default build omits them.
export function testUltraplanBuild(file: string) {
  if (feature('ULTRAPLAN')) return
  test('Ultraplan interactions with the feature compiled in', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'ultraplan-test-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--feature=ULTRAPLAN', 'test', '--max-concurrency=1', '--timeout=20000',
        '--isolate', '--preload', './preload.ts', '-t', 'Ultraplan', file,
      ], {
        cwd: join(import.meta.dir, '../../../..'),
        env: createSandboxedTestEnvironment(sandbox, {
          PATH: process.env.PATH ?? '', ANTHROPIC_API_KEY: 'test-key', FORCE_COLOR: '3',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString()).toBe(0)
    } finally {
      removeTestSandbox(sandbox, 'ultraplan-test')
    }
  }, 18_000)
}

export const sessionId = 'session_plan'
export const privatePlan = 'private fixture plan'

export function approval(target: 'local' | 'remote', resultText?: string): PollRemoteSessionResponse {
  const local = target === 'local'
  const marker = local ? ULTRAPLAN_TELEPORT_SENTINEL : '## Approved Plan:'
  return {
    lastEventId: 'approved',
    newEvents: [
      {
        type: 'assistant', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(),
        message: { role: 'assistant', content: [
          { type: 'text', text: privatePlan, citations: null },
          { type: 'tool_use', id: 'exit', name: 'ExitPlanMode', input: { plan: privatePlan } },
        ] },
      },
      {
        type: 'user', session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(),
        message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'exit', is_error: local, content: resultText ?? marker + '\n' + privatePlan },
        ] },
      },
    ],
  }
}

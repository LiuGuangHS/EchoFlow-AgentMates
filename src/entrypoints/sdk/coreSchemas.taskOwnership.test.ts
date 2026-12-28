import { describe, expect, test } from 'bun:test'
import { StdoutMessageSchema } from './controlSchemas.js'
import {
  SDKMessageSchema,
  SDKTaskNotificationMessageSchema,
  SDKTaskProgressMessageSchema,
  SDKTaskStartedMessageSchema,
} from './coreSchemas.js'

const identity = {
  owner_agent_id: 'parent-agent',
  uuid: 'event-uuid',
  session_id: 'root-session',
}

describe('SDK task ownership schemas', () => {
  test('scheduled replays keep delivery identity and task provenance through both output schemas', () => {
    const input = {
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content: 'Check docs' },
    } as const
    const original = { ...input, isReplay: false } as const
    const replay = { ...input, isReplay: true, uuid: 'event', session_id: 'session' } as const
    const scheduledTask = {
      taskId: 'docs',
      runId: 'run-1',
      taskName: 'Review',
      scheduledFor: '2026-01-01T00:00:00Z',
    }
    const scheduledReplay = { ...replay, scheduledTask }
    for (const schema of [SDKMessageSchema(), StdoutMessageSchema()]) {
      expect(schema.parse(input)).toStrictEqual(input)
      expect(schema.parse(original)).toStrictEqual(original)
      expect(schema.parse(replay)).toStrictEqual(replay)
      expect(schema.parse(scheduledReplay)).toStrictEqual(scheduledReplay)
      expect(schema.safeParse({ ...replay, uuid: undefined }).success).toBe(false)
      expect(schema.safeParse({ ...replay, session_id: undefined }).success).toBe(false)
      expect(schema.safeParse({ ...replay, scheduledTask: { taskId: 1 } }).success).toBe(false)
    }
  })

  test('preserves an owning agent across start, progress, and terminal events', () => {
    const started = SDKTaskStartedMessageSchema().parse({
      type: 'system',
      subtype: 'task_started',
      task_id: 'nested-agent',
      tool_use_id: 'nested-agent-tool',
      description: 'Nested work',
      task_type: 'local_agent',
      ...identity,
    })
    const progress = SDKTaskProgressMessageSchema().parse({
      type: 'system',
      subtype: 'task_progress',
      task_id: 'nested-agent',
      tool_use_id: 'nested-agent-tool',
      description: 'Nested work',
      usage: { total_tokens: 12, tool_uses: 2, duration_ms: 50 },
      ...identity,
    })
    const terminal = SDKTaskNotificationMessageSchema().parse({
      type: 'system',
      subtype: 'task_notification',
      task_id: 'nested-agent',
      tool_use_id: 'nested-agent-tool',
      status: 'completed',
      output_file: '/tmp/nested-agent.output',
      summary: 'Nested work complete',
      ...identity,
    })

    expect(started.owner_agent_id).toBe('parent-agent')
    expect(progress.owner_agent_id).toBe('parent-agent')
    expect(terminal.owner_agent_id).toBe('parent-agent')
  })
})

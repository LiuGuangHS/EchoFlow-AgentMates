import { afterEach, describe, expect, it } from 'bun:test'
import {
  __markActiveTurnForTests,
  __resetWebSocketHandlerStateForTests,
  createCurrentTurnLocalCommandForwarder,
  shouldFallbackToPermissionRestart,
  translateCliMessage,
} from '../ws/handler.js'
import { parseSlashCommand } from '../../utils/slashCommandParsing.js'
import { StdoutMessageSchema } from '../../entrypoints/sdk/controlSchemas.js'
import type { StdoutMessage } from '../../entrypoints/sdk/controlTypes.js'

afterEach(() => {
  __resetWebSocketHandlerStateForTests()
})

describe('WebSocket memory events', () => {
  it('keeps the background memory receipt identity across the SDK and socket and rejects a different session', () => {
    const event = {
      type: 'system', subtype: 'memory_saved', uuid: crypto.randomUUID(), session_id: 'session-1',
      timestamp: '2026-01-01T00:00:01.000Z',
      writtenPaths: ['/fixture/memory/preferences.md'], verb: 'Improved', teamCount: 0,
    } satisfies StdoutMessage
    expect(StdoutMessageSchema().parse(event)).toEqual(event)
    expect(translateCliMessage(event, 'session-1')).toMatchObject([{
      type: 'system_notification', subtype: 'memory_saved',
      data: { uuid: event.uuid, timestamp: event.timestamp, writtenPaths: event.writtenPaths, teamCount: 0, verb: 'Improved' },
    }])
    expect(translateCliMessage(event, 'session-2')).toEqual([])
    expect(translateCliMessage({ ...event, writtenPaths: ['', false] }, 'session-1')).toEqual([])
  })

  it('forwards nested task ownership without marking the main turn as tool executing', () => {
    const sessionId = 'nested-task-owner-session'
    __markActiveTurnForTests(sessionId)
    const rootMessages = translateCliMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'root-agent',
      task_type: 'local_agent',
      description: 'Root work',
    }, sessionId)
    const messages = translateCliMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'nested-agent',
      task_type: 'local_agent',
      owner_agent_id: 'parent-agent',
      description: 'Nested work',
    }, sessionId)

    expect(rootMessages).toContainEqual({
      type: 'status',
      state: 'tool_executing',
      verb: 'Root work',
    })
    expect(messages).toEqual([{
      type: 'system_notification',
      subtype: 'task_started',
      message: 'Nested work',
      data: expect.objectContaining({
        task_id: 'nested-agent',
        owner_agent_id: 'parent-agent',
      }),
    }])
  })

  it('forwards assistant business error codes to the desktop client', () => {
    expect(translateCliMessage({
      type: 'assistant',
      error: 'invalid_request',
      isApiErrorMessage: true,
      businessErrorCode: 'image_unsupported',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'This model does not support images.' }],
      },
    }, 'session-1')).toEqual([
      {
        type: 'error',
        message: 'This model does not support images.',
        code: 'invalid_request',
        businessErrorCode: 'image_unsupported',
      },
    ])
  })

  it('maps watchdog API errors to stable desktop error codes', () => {
    expect(translateCliMessage({
      type: 'assistant',
      error: 'server_error',
      isApiErrorMessage: true,
      message: {
        role: 'assistant',
        content: [{
          type: 'text',
          text: 'API Error: Provider stream stalled after partial response - no new chunks for 240s (last event: text_delta, content deltas: 1)',
        }],
      },
    }, 'session-1')).toEqual([
      {
        type: 'error',
        message: 'API Error: Provider stream stalled after partial response - no new chunks for 240s (last event: text_delta, content deltas: 1)',
        code: 'STREAM_IDLE_TIMEOUT',
      },
    ])

    expect(translateCliMessage({
      type: 'assistant',
      error: 'server_error',
      isApiErrorMessage: true,
      message: {
        role: 'assistant',
        content: [{
          type: 'text',
          text: 'API Error: Stream max duration exceeded - no completion received after 600s (last event: text_delta)',
        }],
      },
    }, 'session-1')).toEqual([
      {
        type: 'error',
        message: 'API Error: Stream max duration exceeded - no completion received after 600s (last event: text_delta)',
        code: 'STREAM_MAX_DURATION',
      },
    ])

    expect(translateCliMessage({
      type: 'assistant',
      error: 'server_error',
      isApiErrorMessage: true,
      message: {
        role: 'assistant',
        content: [{
          type: 'text',
          text: 'API Error: Tool input generation exceeded 120s - aborting incomplete tool call (last event: input_json_delta)',
        }],
      },
    }, 'session-1')).toEqual([
      {
        type: 'error',
        message: 'API Error: Tool input generation exceeded 120s - aborting incomplete tool call (last event: input_json_delta)',
        code: 'STREAM_TOOL_INPUT_DURATION',
      },
    ])
  })

  it('replays slash-command breadcrumbs as readable user messages', () => {
    expect(translateCliMessage({
      type: 'user',
      isReplay: true,
      message: {
        role: 'user',
        content: [
          '<command-message>agent</command-message>',
          '<command-name>/agent</command-name>',
          '<command-args>Plan 222</command-args>',
        ].join('\n'),
      },
    }, 'session-1')).toEqual([
      { type: 'user_message_replay', content: '/agent Plan 222' },
    ])

    expect(translateCliMessage({
      type: 'user',
      isReplay: true,
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: [
              '<command-message>agent</command-message>',
              '<command-name>/agent</command-name>',
              '<command-args>Plan 222</command-args>',
            ].join('\n'),
          },
        ],
      },
    }, 'session-1')).toEqual([
      { type: 'user_message_replay', content: '/agent Plan 222' },
    ])

    expect(translateCliMessage({
      type: 'user',
      isReplay: true,
      message: {
        role: 'user',
        content: '<command-name>/agent</command-name> malformed breadcrumb',
      },
    }, 'session-1')).toEqual([])
  })

  it('replays selected command materials with their original XML, including a no-argument workflow', () => {
    const xml = '<command-message>audit</command-message>\n<command-name>/audit</command-name>\n' +
      '<command-args>\n\n<session_references>\nReferences\n[{"sessionId":"earlier"}]\n</session_references></command-args>'
    const selectedCommand = { kind: 'workflow', name: 'audit' } as const
    const commandMaterials = { attachments: [{ type: 'file' as const, path: '/repo/files', isDirectory: true }] }
    const event = {
      type: 'user', uuid: 'owner', isReplay: true, parent_tool_use_id: null,
      message: { role: 'user', content: xml }, selectedCommand, commandMaterials,
    }
    const replay = {
      type: 'user_message_replay' as const, messageUuid: 'owner', content: '/audit',
      sessionReferences: [{ sessionId: 'earlier' }],
    }
    expect(translateCliMessage(event, 'session-1')).toEqual([{
      ...replay, promptCommand: { xml, selectedCommand, commandMaterials },
    }])
    for (const stale of [
      { selectedCommand: undefined }, { selectedCommand: { ...selectedCommand, name: 'another' } },
      { origin: { kind: 'channel' } }, { isVirtual: true }, { isSidechain: true },
      { commandMaterials: { ...commandMaterials, data: 'hidden' } },
    ]) {
      expect(translateCliMessage({ ...event, ...stale }, 'session-1')).toEqual([replay])
    }
    expect(translateCliMessage({ ...event, isMeta: true }, 'session-1')).toEqual([])
  })

  it('forwards CLI memory_saved system messages to the desktop client', () => {
    const messages = translateCliMessage(
      {
        type: 'system',
        subtype: 'memory_saved',
        writtenPaths: [
          '/Users/test/.claude/projects/example/memory/preferences.md',
          '/Users/test/.claude/projects/example/memory/team/MEMORY.md',
        ],
        teamCount: 1,
        verb: 'Saved',
      },
      'session-1',
    )

    expect(messages).toEqual([
      {
        type: 'system_notification',
        subtype: 'memory_saved',
        message: undefined,
        data: {
          writtenPaths: [
            '/Users/test/.claude/projects/example/memory/preferences.md',
            '/Users/test/.claude/projects/example/memory/team/MEMORY.md',
          ],
          teamCount: 1,
          verb: 'Saved',
        },
      },
    ])
  })
})

describe('WebSocket AskUserQuestion events', () => {
  it('forwards structured AskUserQuestion answers from CLI toolUseResult metadata', () => {
    expect(translateCliMessage({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'ask-1',
            content: 'User has answered your questions: "Pick one?"="A". You can now continue with the user\'s answers in mind.',
          },
        ],
      },
      toolUseResult: {
        questions: [{ question: 'Pick one?', options: [{ label: 'A' }] }],
        answers: { 'Pick one?': 'A' },
      },
    }, 'session-1')).toEqual([
      {
        type: 'tool_result',
        toolUseId: 'ask-1',
        content: {
          questions: [{ question: 'Pick one?', options: [{ label: 'A' }] }],
          answers: { 'Pick one?': 'A' },
        },
        isError: false,
        parentToolUseId: undefined,
      },
    ])
  })
})

describe('WebSocket queued user replay events', () => {
  it('forwards ordinary queued user replays to the desktop client', () => {
    expect(translateCliMessage({
      type: 'user',
      isReplay: true,
      message: {
        role: 'user',
        content: 'please adjust the current direction',
      },
    }, 'session-1')).toEqual([
      {
        type: 'user_message_replay',
        content: 'please adjust the current direction',
      },
    ])
  })

  it('does not turn replayed tool results into user text messages', () => {
    expect(translateCliMessage({
      type: 'user',
      isReplay: true,
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' },
        ],
      },
    }, 'session-1')).toEqual([
      {
        type: 'tool_result',
        toolUseId: 'tool-1',
        content: 'ok',
        isError: false,
        parentToolUseId: undefined,
      },
    ])
  })
})

describe('WebSocket compact events', () => {
  it('forwards CLI compacting status to the desktop client', () => {
    expect(translateCliMessage({
      type: 'system',
      subtype: 'status',
      status: 'compacting',
    }, 'session-1')).toEqual([
      {
        type: 'status',
        state: 'compacting',
        verb: 'Compacting conversation',
      },
    ])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'status',
      status: 'compacting',
      compact_progress: { output_chars: 3214 },
    }, 'session-1')).toEqual([
      {
        type: 'status',
        state: 'compacting',
        verb: 'Compacting conversation',
        compactProgress: { outputChars: 3214 },
      },
    ])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'status',
      status: null,
    }, 'session-1')).toEqual([
      {
        type: 'status',
        state: 'thinking',
        verb: 'Thinking',
      },
    ])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'status',
      status: 'warming',
    }, 'session-1')).toEqual([])
  })

  it('forwards CLI permission-mode broadcasts instead of dropping them as thinking', () => {
    // CLI 在退出 plan 模式后恢复权限时会广播一条 status:null + permissionMode
    // 的事件。它必须被翻译成 permission_mode_changed，而不是被 null→thinking
    // 兜底吞掉 —— 这正是桌面端选择器卡在"计划模式"的根因。
    expect(translateCliMessage({
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode: 'bypassPermissions',
    }, 'session-1')).toEqual([
      { type: 'permission_mode_changed', mode: 'bypassPermissions' },
    ])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'status',
      status: null,
      permissionMode: 'auto',
    }, 'session-1')).toEqual([
      { type: 'permission_mode_changed', mode: 'auto' },
    ])

    // 普通 thinking（无 permissionMode）仍走原路径，不受影响。
    expect(translateCliMessage({
      type: 'system',
      subtype: 'status',
      status: null,
    }, 'session-1')).toEqual([
      { type: 'status', state: 'thinking', verb: 'Thinking' },
    ])
  })

  it('forwards compact summaries as system notifications instead of user chat bubbles', () => {
    const summary = [
      'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
      '',
      'Built the compact UI and verified the WebSocket event path.',
    ].join('\n')

    expect(translateCliMessage({
      type: 'user',
      message: {
        role: 'user',
        content: summary,
      },
      isSynthetic: true,
    }, 'session-1')).toEqual([
      {
        type: 'system_notification',
        subtype: 'compact_summary',
        message: summary,
        data: { isSynthetic: true },
      },
    ])
  })

  it('suppresses compact local command output after the compact summary', () => {
    expect(translateCliMessage({
      type: 'user',
      message: {
        role: 'user',
        content: '<local-command-stdout>Compacted </local-command-stdout>',
      },
    }, 'session-1')).toEqual([])
  })
})

describe('WebSocket permission mode compatibility fallback', () => {
  it('restarts only when an old CLI session lacks the bypass launch capability', () => {
    expect(shouldFallbackToPermissionRestart(
      'bypassPermissions',
      new Error(
        'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions',
      ),
    )).toBe(true)
  })

  it('does not restart when bypass is disabled by user settings', () => {
    expect(shouldFallbackToPermissionRestart(
      'bypassPermissions',
      new Error(
        'Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration',
      ),
    )).toBe(false)
  })

  it('does not restart other permission failures', () => {
    expect(shouldFallbackToPermissionRestart('auto', new Error('classifier unavailable'))).toBe(false)
    expect(shouldFallbackToPermissionRestart('default', new Error('mock rejection'))).toBe(false)
    expect(shouldFallbackToPermissionRestart('bypassPermissions', new Error('mock rejection'))).toBe(false)
  })
})

describe('WebSocket API retry events', () => {
  it('forwards CLI api_retry messages as structured retry status', () => {
    expect(translateCliMessage({
      type: 'system',
      subtype: 'api_retry',
      attempt: 2,
      max_retries: 10,
      retry_delay_ms: 1500,
      error_status: 503,
      error: 'server_error',
    }, 'session-1')).toEqual([
      {
        type: 'api_retry',
        attempt: 2,
        maxRetries: 10,
        retryDelayMs: 1500,
        errorStatus: 503,
        errorType: 'server_error',
      },
    ])
  })

  it('forwards CLI streaming_fallback messages with a recognized cause', () => {
    // 形状对齐 QueryEngine 的 SDK 输出：{type:'system', subtype:'streaming_fallback', cause, ...}
    expect(translateCliMessage({
      type: 'system',
      subtype: 'streaming_fallback',
      cause: 'watchdog',
      session_id: 'session-1',
      uuid: 'uuid-1',
    }, 'session-1')).toEqual([
      { type: 'streaming_fallback', cause: 'watchdog' },
    ])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'streaming_fallback',
      cause: '404_stream_creation',
    }, 'session-1')).toEqual([
      { type: 'streaming_fallback', cause: '404_stream_creation' },
    ])
  })

  it('normalizes unrecognized streaming_fallback causes to unknown instead of dropping the event', () => {
    // 新 CLI + 旧枚举：提示本身比成因重要，不能丢消息。
    expect(translateCliMessage({
      type: 'system',
      subtype: 'streaming_fallback',
      cause: 'some_future_cause',
    }, 'session-1')).toEqual([
      { type: 'streaming_fallback', cause: 'unknown' },
    ])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'streaming_fallback',
    }, 'session-1')).toEqual([
      { type: 'streaming_fallback', cause: 'unknown' },
    ])
  })
})

describe('WebSocket background task events', () => {
  it('forwards task start and progress without reviving an idle foreground turn', () => {
    const started = {
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      description: 'Verify the todo app',
      task_type: 'local_agent',
      prompt: 'Run E2E checks',
    }

    expect(translateCliMessage(started, 'session-1')).toEqual([
      {
        type: 'system_notification',
        subtype: 'task_started',
        message: 'Verify the todo app',
        data: started,
      },
    ])

    const progress = {
      type: 'system',
      subtype: 'task_progress',
      task_id: 'agent-task-1',
      tool_use_id: 'agent-tool-1',
      description: 'Verify the todo app',
      summary: 'Running Playwright checks',
      last_tool_name: 'Bash',
      usage: {
        total_tokens: 1200,
        tool_uses: 4,
        duration_ms: 45000,
      },
    }

    expect(translateCliMessage(progress, 'session-1')).toEqual([
      {
        type: 'system_notification',
        subtype: 'task_progress',
        message: 'Running Playwright checks',
        data: progress,
      },
    ])
  })

  it('keeps AutoDream lifecycle visible without reviving foreground activity', () => {
    const started = {
      type: 'system',
      subtype: 'task_started',
      task_id: 'dream-task-1',
      description: 'dreaming',
      task_type: 'dream',
    }

    expect(translateCliMessage(started, 'session-1')).toEqual([{
      type: 'system_notification',
      subtype: 'task_started',
      message: 'dreaming',
      data: started,
    }])
  })
})

describe('WebSocket goal command events', () => {
  const goalStatusOutput = 'Goal set: ship the smoke test'

  const runGoalCommand = (sessionId: string, args: string, output: string, type: 'system' | 'user' = 'system') => {
    expect(translateCliMessage({
      type: 'system',
      subtype: 'local_command',
      content: [
        { text: '<command-name>/goal</command-name>' },
        { text: `<command-args>${args}</command-args>` },
      ],
    }, sessionId)).toEqual([])

    if (type === 'user') {
      return translateCliMessage({
        type: 'user',
        message: {
          content: [{
            type: 'text',
            text: `<local-command-stdout>${output}</local-command-stdout>`,
          }],
        },
      }, sessionId)
    }

    return translateCliMessage({
      type: 'system',
      subtype: 'local_command_output',
      content: `<local-command-stdout>${output}</local-command-stdout>`,
    }, sessionId)
  }

  it('turns confirmed /goal local command output into a desktop goal event', () => {
    const sessionId = `goal-event-${crypto.randomUUID()}`

    expect(translateCliMessage({
      type: 'system',
      subtype: 'local_command',
      content: '<command-name>/goal</command-name>\n<command-args>ship the smoke test</command-args>',
    }, sessionId)).toEqual([])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'local_command',
      content: [
        '<local-command-stdout>',
        goalStatusOutput,
        '</local-command-stdout>',
      ].join('\n'),
    }, sessionId)).toEqual([
      {
        type: 'system_notification',
        subtype: 'goal_event',
        message: goalStatusOutput,
        data: {
          action: 'created',
          status: 'active',
          objective: 'ship the smoke test',
          message: goalStatusOutput,
        },
      },
    ])
  })

  it('classifies /goal clear and completion output for the desktop client', () => {
    expect(runGoalCommand(`goal-complete-${crypto.randomUUID()}`, 'complete', 'Goal marked complete.')).toEqual([
      expect.objectContaining({
        type: 'system_notification',
        subtype: 'goal_event',
        data: { action: 'completed', message: 'Goal marked complete.' },
      }),
    ])

    expect(runGoalCommand(`goal-clear-${crypto.randomUUID()}`, 'clear', 'Goal cleared: ship docs')).toEqual([
      expect.objectContaining({
        type: 'system_notification',
        subtype: 'goal_event',
        data: { action: 'cleared', message: 'Goal cleared: ship docs' },
      }),
    ])
  })

  it('classifies /goal continuation output as a visible goal status event', () => {
    const output = 'Goal continuing: finish release validation'

    expect(runGoalCommand(`goal-continue-${crypto.randomUUID()}`, 'ship docs', output)).toEqual([
      expect.objectContaining({
        type: 'system_notification',
        subtype: 'goal_event',
        message: output,
        data: {
          action: 'status',
          status: 'continuing',
          message: output,
        },
      }),
    ])
  })

  it('forwards the standalone team wait from the /goal pre-turn gate through the socket', () => {
    const message = 'Goal waiting for teammates: reviewers are still writing'
    const frame = {
      type: 'system',
      subtype: 'local_command_output',
      content: `<local-command-stdout>${message}</local-command-stdout>`,
    }
    const shouldForward = createCurrentTurnLocalCommandForwarder(parseSlashCommand('/goal ship docs'))
    expect(shouldForward(frame)).toBe(true)
    expect(shouldForward({ ...frame, content: 'unrelated' })).toBe(false)
    expect(createCurrentTurnLocalCommandForwarder(parseSlashCommand('/cost'))(frame)).toBe(false)
    const event = {
      type: 'system_notification',
      subtype: 'goal_event',
      message,
      data: { action: 'status', status: 'waiting_team', message },
    } as const
    expect(translateCliMessage(frame, 'team-wait')).toEqual([event])
    expect(runGoalCommand('team-wait-user', 'ship docs', message, 'user')).toEqual([event])

    translateCliMessage({
      type: 'system', subtype: 'local_command', content: '<command-name>/cost</command-name>',
    }, 'other-command')
    expect(translateCliMessage(frame, 'other-command')).toEqual([
      { type: 'content_start', blockType: 'text' },
      { type: 'content_delta', text: message },
    ])
  })

  it('allows direct /goal local command output through the pre-turn mute gate', () => {
    const shouldForward = createCurrentTurnLocalCommandForwarder(
      parseSlashCommand('/goal ship the smoke test'),
    )

    expect(shouldForward({
      type: 'system',
      subtype: 'local_command_output',
      content: '<local-command-stdout>Goal set: ship the smoke test</local-command-stdout>',
    })).toBe(true)
  })

  it('keeps negative /goal command output visible as a goal message event', () => {
    expect(runGoalCommand(`goal-empty-${crypto.randomUUID()}`, '', 'No active goal.', 'user')).toEqual([
      {
        type: 'system_notification',
        subtype: 'goal_event',
        message: 'No active goal.',
        data: { action: 'message', message: 'No active goal.' },
      },
    ])
  })

  it('does not turn unrelated local command output into a goal event', () => {
    const sessionId = `goal-unrelated-${crypto.randomUUID()}`

    expect(translateCliMessage({
      type: 'system',
      subtype: 'local_command',
      content: '<command-name>/status</command-name>',
    }, sessionId)).toEqual([])

    expect(translateCliMessage({
      type: 'system',
      subtype: 'local_command_output',
      content: '<local-command-stdout>Goal: active</local-command-stdout>',
    }, sessionId)).toEqual([
      { type: 'content_start', blockType: 'text' },
      { type: 'content_delta', text: 'Goal: active' },
    ])
  })

  it('allows the current slash command lifecycle through the pre-turn mute gate', () => {
    const shouldForward = createCurrentTurnLocalCommandForwarder(
      parseSlashCommand('/goal ship the smoke test'),
    )

    expect(shouldForward({
      type: 'system',
      subtype: 'init',
    })).toBe(false)
    expect(shouldForward({
      type: 'system',
      subtype: 'local_command',
      content: '<command-name>/cost</command-name>\n<command-args></command-args>',
    })).toBe(false)
    expect(shouldForward({
      type: 'system',
      subtype: 'local_command',
      content: '<command-name>/goal</command-name>\n<command-args>ship the smoke test</command-args>',
    })).toBe(true)
    expect(shouldForward({
      type: 'system',
      subtype: 'local_command',
      content: '<local-command-stdout>Goal set: ship the smoke test</local-command-stdout>',
    })).toBe(true)
    expect(shouldForward({
      type: 'system',
      subtype: 'local_command_output',
      content: 'late unrelated output',
    })).toBe(false)
  })

})

describe('WebSocket stream event translation', () => {
  it('keeps the issuing assistant UUID for whole and deferred tools and the explicit source on receipts', () => {
    const sessionId = 'tool-issuer'
    const block = { type: 'tool_use', id: 'Read:0', name: 'Read' }
    const assistant = (uuid: string, id: string) => translateCliMessage({
      type: 'assistant', uuid, message: { id, content: [{ ...block, input: { file_path: uuid } }] },
    }, sessionId)
    expect(assistant('first', 'api-1')).toMatchObject([
      { type: 'tool_use_complete', toolUseId: 'Read:0', messageUuid: 'first', input: { file_path: 'first' } },
    ])
    const stream = (event: object) => translateCliMessage({ type: 'stream_event', uuid: 'event-only', event }, sessionId)
    stream({ type: 'message_start', message: { id: 'api-2' } })
    const start = stream({ type: 'content_block_start', index: 0, content_block: block })
    expect(start[0]).not.toHaveProperty('messageUuid')
    expect(stream({ type: 'content_block_stop', index: 0 })).toEqual([])
    expect(assistant('second', 'api-2')).toMatchObject([
      { type: 'tool_use_complete', toolUseId: 'Read:0', messageUuid: 'second', input: { file_path: 'second' } },
    ])
    const receipt = (sourceToolAssistantUUID?: string) => translateCliMessage({
      type: 'user', uuid: 'receipt-only', parentUuid: 'sequential', sourceToolAssistantUUID,
      message: { content: [{ type: 'tool_result', tool_use_id: block.id, content: 'done' }] },
    }, sessionId)
    for (const sourceToolAssistantUUID of ['second', 'first']) {
      expect(receipt(sourceToolAssistantUUID)).toMatchObject([{ type: 'tool_result', sourceToolAssistantUUID }])
    }
    expect(receipt()[0]).not.toHaveProperty('sourceToolAssistantUUID')
  })

  it('links split SDK tool calls to their transcript issuer, preserving the old single-row fallback', () => {
    const frame = {
      type: 'assistant', uuid: 'derived-block-id',
      message: { content: [{ type: 'tool_use', id: 'Read:0', name: 'Read', input: {} }] },
    }
    expect(translateCliMessage({ ...frame, sourceToolAssistantUUID: 'original' }, 'split-row')).toMatchObject([
      { type: 'tool_use_complete', messageUuid: 'original' },
    ])
    expect(translateCliMessage({ ...frame, sourceToolAssistantUUID: '  ' }, 'legacy-row')).toMatchObject([
      { type: 'tool_use_complete', messageUuid: 'derived-block-id' },
    ])
  })

  it('does not consume a different API message’s deferred tool when the same tool id streams again', () => {
    const sessionId = 'interleaved-tool-issuers'
    const stream = (event: object) => translateCliMessage({ type: 'stream_event', event }, sessionId)
    const tool = { type: 'tool_use', id: 'shared', name: 'Read' }
    for (const id of ['deferred', 'parsed']) {
      stream({ type: 'message_start', message: { id } })
      stream({ type: 'content_block_start', index: 0, content_block: tool })
      if (id === 'parsed') {
        stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } })
      }
      stream({ type: 'content_block_stop', index: 0 })
    }
    const assistant = (id: string, uuid: string) => translateCliMessage({
      type: 'assistant', uuid, message: { id, content: [{ ...tool, input: { file_path: uuid } }] },
    }, sessionId)
    expect(assistant('parsed', 'second')).toEqual([{ type: 'content_delta', toolUseId: 'shared', messageUuid: 'second' }])
    expect(assistant('deferred', 'first')).toMatchObject([
      { type: 'tool_use_complete', toolUseId: 'shared', messageUuid: 'first', input: { file_path: 'first' } },
    ])
  })

  it('fills the streamed tool issuer without replaying a completed input or using the stream event UUID', () => {
    const sessionId = 'late-tool-issuer'
    const block = { type: 'tool_use', id: 'Read:0', name: 'Read' }
    const stream = (event: object) => translateCliMessage({ type: 'stream_event', uuid: 'event-only', event }, sessionId)
    stream({ type: 'message_start', message: { id: 'api-id' } })
    stream({ type: 'content_block_start', index: 0, content_block: block })
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } })
    const completed = stream({ type: 'content_block_stop', index: 0 })
    expect(completed).toMatchObject([{ type: 'tool_use_complete', toolUseId: 'Read:0', input: {} }])
    expect(completed[0]).not.toHaveProperty('messageUuid')
    expect(translateCliMessage({
      type: 'assistant', uuid: 'issued', message: { id: 'api-id', content: [{ ...block, input: {} }] },
    }, sessionId)).toEqual([{ type: 'content_delta', toolUseId: 'Read:0', messageUuid: 'issued' }])
  })

  it('does not replay buffered assistant blocks after their raw stream events', () => {
    const sessionId = `buffered-assistant-${crypto.randomUUID()}`

    translateCliMessage({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-root' } },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'reasoning' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'hello' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 1 },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: { type: 'message_stop' },
    }, sessionId)

    expect(translateCliMessage({
      type: 'assistant',
      message: {
        id: 'msg-root',
        content: [
          { type: 'thinking', thinking: 'reasoning' },
          { type: 'text', text: 'hello' },
        ],
      },
    }, sessionId)).toEqual([])
  })

  it('keeps synchronous subagent tools outside the root stream dedupe scope', () => {
    const sessionId = `sync-subagent-${crypto.randomUUID()}`

    translateCliMessage({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-root' } },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    }, sessionId)

    for (const [parentToolUseId, toolUseId] of [
      ['agent-1', 'grep-1'],
      ['agent-2', 'read-1'],
    ]) {
      expect(translateCliMessage({
        type: 'assistant',
        parent_tool_use_id: parentToolUseId,
        message: {
          id: `msg-${toolUseId}`,
          content: [{
            type: 'tool_use',
            id: toolUseId,
            name: toolUseId.startsWith('grep') ? 'Grep' : 'Read',
            input: { path: 'src' },
          }],
        },
      }, sessionId)).toEqual([{
        type: 'tool_use_complete',
        toolName: toolUseId.startsWith('grep') ? 'Grep' : 'Read',
        toolUseId: `${parentToolUseId}/${toolUseId}`,
        originalToolUseId: toolUseId,
        input: { path: 'src' },
        parentToolUseId,
      }])
    }
  })

  it('deduplicates only the subagent API message that streamed raw events', () => {
    const sessionId = `streamed-subagent-${crypto.randomUUID()}`

    translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-1',
      event: { type: 'message_start', message: { id: 'msg-child-streamed' } },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-1',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'read-1', name: 'Read' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"file_path":"src/App.tsx"}' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)

    expect(translateCliMessage({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      message: {
        id: 'msg-child-streamed',
        content: [{
          type: 'tool_use',
          id: 'read-1',
          name: 'Read',
          input: { file_path: 'src/App.tsx' },
        }],
      },
    }, sessionId)).toEqual([])

    expect(translateCliMessage({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      message: {
        id: 'msg-child-buffered',
        content: [{
          type: 'tool_use',
          id: 'grep-1',
          name: 'Grep',
          input: { pattern: 'needle' },
        }],
      },
    }, sessionId)).toEqual([{
      type: 'tool_use_complete',
      toolName: 'Grep',
      toolUseId: 'agent-1/grep-1',
      originalToolUseId: 'grep-1',
      input: { pattern: 'needle' },
      parentToolUseId: 'agent-1',
    }])
  })

  it('keeps interleaved raw tool blocks isolated by parent scope', () => {
    const sessionId = `parallel-streams-${crypto.randomUUID()}`

    for (const [parentToolUseId, messageId, toolUseId, toolName] of [
      ['agent-1', 'msg-agent-1', 'grep-1', 'Grep'],
      ['agent-2', 'msg-agent-2', 'read-1', 'Read'],
    ]) {
      translateCliMessage({
        type: 'stream_event',
        parent_tool_use_id: parentToolUseId,
        event: { type: 'message_start', message: { id: messageId } },
      }, sessionId)
      translateCliMessage({
        type: 'stream_event',
        parent_tool_use_id: parentToolUseId,
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: toolUseId, name: toolName },
        },
      }, sessionId)
    }

    translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-1',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"pattern":"needle"}' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-2',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"file_path":"src/App.tsx"}' },
      },
    }, sessionId)

    expect(translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-1',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)).toEqual([{
      type: 'tool_use_complete',
      toolName: 'Grep',
      toolUseId: 'agent-1/grep-1',
      originalToolUseId: 'grep-1',
      input: { pattern: 'needle' },
      parentToolUseId: 'agent-1',
    }])
    expect(translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-2',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)).toEqual([{
      type: 'tool_use_complete',
      toolName: 'Read',
      toolUseId: 'agent-2/read-1',
      originalToolUseId: 'read-1',
      input: { file_path: 'src/App.tsx' },
      parentToolUseId: 'agent-2',
    }])
  })

  it('clears an idless stream fallback when an identified message arrives', () => {
    const sessionId = `idless-stream-${crypto.randomUUID()}`

    translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-1',
      event: { type: 'message_start' },
    }, sessionId)

    expect(translateCliMessage({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      message: {
        id: 'msg-identified',
        content: [{
          type: 'tool_use',
          id: 'read-1',
          name: 'Read',
          input: { file_path: 'src/App.tsx' },
        }],
      },
    }, sessionId)).toEqual([{
      type: 'tool_use_complete',
      toolName: 'Read',
      toolUseId: 'agent-1/read-1',
      originalToolUseId: 'read-1',
      input: { file_path: 'src/App.tsx' },
      parentToolUseId: 'agent-1',
    }])

    expect(translateCliMessage({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      message: {
        content: [{
          type: 'tool_use',
          id: 'grep-1',
          name: 'Grep',
          input: { pattern: 'needle' },
        }],
      },
    }, sessionId)).toEqual([{
      type: 'tool_use_complete',
      toolName: 'Grep',
      toolUseId: 'agent-1/grep-1',
      originalToolUseId: 'grep-1',
      input: { pattern: 'needle' },
      parentToolUseId: 'agent-1',
    }])
  })

  it('does not cross-wire parentless deltas while parallel scopes share an index', () => {
    const sessionId = `ambiguous-stream-${crypto.randomUUID()}`

    for (const [parentToolUseId, messageId, toolUseId, toolName] of [
      ['agent-1', 'msg-agent-1', 'read-1', 'Read'],
      ['agent-2', 'msg-agent-2', 'grep-1', 'Grep'],
    ]) {
      translateCliMessage({
        type: 'stream_event',
        parent_tool_use_id: parentToolUseId,
        event: { type: 'message_start', message: { id: messageId } },
      }, sessionId)
      translateCliMessage({
        type: 'stream_event',
        parent_tool_use_id: parentToolUseId,
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: toolUseId, name: toolName },
        },
      }, sessionId)
    }

    expect(translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"wrong":"scope"}' },
      },
    }, sessionId)).toEqual([])
    expect(translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-1',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)).toEqual([])
    expect(translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-2',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)).toEqual([])

    expect(translateCliMessage({
      type: 'assistant',
      parent_tool_use_id: 'agent-1',
      message: {
        id: 'msg-agent-1',
        content: [{
          type: 'tool_use',
          id: 'read-1',
          name: 'Read',
          input: { file_path: 'src/App.tsx' },
        }],
      },
    }, sessionId)).toEqual([{
      type: 'tool_use_complete',
      toolName: 'Read',
      toolUseId: 'agent-1/read-1',
      originalToolUseId: 'read-1',
      input: { file_path: 'src/App.tsx' },
      parentToolUseId: 'agent-1',
    }])
    expect(translateCliMessage({
      type: 'assistant',
      parent_tool_use_id: 'agent-2',
      message: {
        id: 'msg-agent-2',
        content: [{
          type: 'tool_use',
          id: 'grep-1',
          name: 'Grep',
          input: { pattern: 'needle' },
        }],
      },
    }, sessionId)).toEqual([{
      type: 'tool_use_complete',
      toolName: 'Grep',
      toolUseId: 'agent-2/grep-1',
      originalToolUseId: 'grep-1',
      input: { pattern: 'needle' },
      parentToolUseId: 'agent-2',
    }])
  })

  it('namespaces duplicate child ids and leaves ambiguous results unparented', () => {
    const sessionId = `duplicate-child-id-${crypto.randomUUID()}`

    for (const parentToolUseId of ['agent-1', 'agent-2']) {
      expect(translateCliMessage({
        type: 'assistant',
        parent_tool_use_id: parentToolUseId,
        message: {
          id: `msg-${parentToolUseId}`,
          content: [{
            type: 'tool_use',
            id: 'Read:0',
            name: 'Read',
            input: { file_path: 'src/App.tsx' },
          }],
        },
      }, sessionId)).toEqual([{
        type: 'tool_use_complete',
        toolName: 'Read',
        toolUseId: `${parentToolUseId}/Read:0`,
        originalToolUseId: 'Read:0',
        input: { file_path: 'src/App.tsx' },
        parentToolUseId,
      }])
    }

    expect(translateCliMessage({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'Read:0', content: 'ok' }],
      },
    }, sessionId)).toEqual([{
      type: 'tool_result',
      toolUseId: 'Read:0',
      content: 'ok',
      isError: false,
      parentToolUseId: undefined,
    }])
  })

  it('accepts the complete assistant response after a non-streaming fallback', () => {
    const sessionId = `non-stream-fallback-${crypto.randomUUID()}`

    translateCliMessage({
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'msg-fallback' } },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
    }, sessionId)

    translateCliMessage({
      type: 'system',
      subtype: 'streaming_fallback',
      cause: 'watchdog',
    }, sessionId)

    expect(translateCliMessage({
      type: 'assistant',
      message: {
        id: 'msg-fallback',
        content: [{ type: 'text', text: 'fallback answer' }],
      },
    }, sessionId)).toEqual([
      { type: 'content_start', blockType: 'text' },
      { type: 'content_delta', text: 'fallback answer' },
    ])
  })

  it('routes interleaved tool input fragments to the same calls as their starts and completions', () => {
    const sessionId = crypto.randomUUID()
    const send = (parent: string | undefined, event: object) =>
      translateCliMessage({ type: 'stream_event', parent_tool_use_id: parent, event: { index: 0, ...event } }, sessionId)
    const delta = (parent: string | undefined, partial_json: string) =>
      send(parent, { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } })
    for (const parent of ['left', 'right']) {
      expect(send(parent, {
        type: 'content_block_start',
        content_block: { type: 'tool_use', id: 'same', name: 'Write' },
      })).toMatchObject([{ type: 'content_start', toolUseId: parent + '/same' }])
    }
    expect(delta(undefined, 'ambiguous')).toEqual([])
    expect(delta('right', '{"n":')).toEqual([{ type: 'content_delta', toolUseId: 'right/same', toolInput: '{"n":' }])
    expect(delta('left', '{"n":1}')).toEqual([{ type: 'content_delta', toolUseId: 'left/same', toolInput: '{"n":1}' }])
    expect(send('left', { type: 'content_block_stop' })).toMatchObject([
      { type: 'tool_use_complete', toolUseId: 'left/same', input: { n: 1 } },
    ])
    expect(delta('left', 'late')).toEqual([])
    expect(delta(undefined, '2}')).toEqual([{ type: 'content_delta', toolUseId: 'right/same', toolInput: '2}' }])
    expect(send(undefined, { type: 'content_block_stop' })).toMatchObject([
      { type: 'tool_use_complete', toolUseId: 'right/same', input: { n: 2 } },
    ])
  })

  it('keeps subagent parent linkage when later stream events omit the parent id', () => {
    const sessionId = `subagent-parent-${crypto.randomUUID()}`

    expect(translateCliMessage({
      type: 'stream_event',
      parent_tool_use_id: 'agent-1',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'read-1', name: 'Read' },
      },
    }, sessionId)).toEqual([
      {
        type: 'content_start',
        blockType: 'tool_use',
        toolName: 'Read',
        toolUseId: 'agent-1/read-1',
        originalToolUseId: 'read-1',
        parentToolUseId: 'agent-1',
      },
    ])

    expect(translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"file_path":"src/App.tsx"}' },
      },
    }, sessionId)).toEqual([
      { type: 'content_delta', toolUseId: 'agent-1/read-1', toolInput: '{"file_path":"src/App.tsx"}' },
    ])

    expect(translateCliMessage({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)).toEqual([
      {
        type: 'tool_use_complete',
        toolName: 'Read',
        toolUseId: 'agent-1/read-1',
        originalToolUseId: 'read-1',
        input: { file_path: 'src/App.tsx' },
        parentToolUseId: 'agent-1',
      },
    ])

    expect(translateCliMessage({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'read-1', content: 'ok' },
        ],
      },
    }, sessionId)).toEqual([
      {
        type: 'tool_result',
        toolUseId: 'agent-1/read-1',
        originalToolUseId: 'read-1',
        content: 'ok',
        isError: false,
        parentToolUseId: 'agent-1',
      },
    ])
  })

  it('keeps DeepSeek-style thinking blocks in thinking state until text starts', () => {
    const sessionId = `deepseek-thinking-${crypto.randomUUID()}`

    expect(translateCliMessage({
      type: 'stream_event',
      event: { type: 'message_start' },
    }, sessionId)).toEqual([
      { type: 'status', state: 'thinking', attemptStart: true },
    ])

    expect(translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '' },
      },
    }, sessionId)).toEqual([
      { type: 'status', state: 'thinking', verb: 'Thinking' },
    ])

    expect(translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Let me think' },
      },
    }, sessionId)).toEqual([
      { type: 'thinking', text: 'Let me think' },
    ])

    expect(translateCliMessage({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)).toEqual([])

    expect(translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      },
    }, sessionId)).toEqual([
      { type: 'content_start', blockType: 'text' },
    ])
  })

  it('resets partial block accumulation before a safe stream retry', () => {
    const sessionId = `stream-retry-${crypto.randomUUID()}`

    translateCliMessage({
      type: 'stream_event',
      event: { type: 'message_start' },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'stale-tool', name: 'Write' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"stale":' },
      },
    }, sessionId)

    expect(translateCliMessage({
      type: 'system',
      subtype: 'streaming_fallback',
      cause: 'stream_retry',
    }, sessionId)).toEqual([
      { type: 'streaming_fallback', cause: 'stream_retry' },
    ])

    translateCliMessage({
      type: 'stream_event',
      event: { type: 'message_start' },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'fresh-tool', name: 'Write' },
      },
    }, sessionId)
    translateCliMessage({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"fresh":true}' },
      },
    }, sessionId)

    expect(translateCliMessage({
      type: 'stream_event',
      event: { type: 'content_block_stop', index: 0 },
    }, sessionId)).toEqual([
      {
        type: 'tool_use_complete',
        toolName: 'Write',
        toolUseId: 'fresh-tool',
        input: { fresh: true },
        parentToolUseId: undefined,
      },
    ])
  })
})


it('forwards retry diagnostic detail and provider request id', () => {
  expect(translateCliMessage({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10,
    retry_delay_ms: 500, error_status: null, error: 'connection_error',
    error_message: 'ECONNRESET: socket hang up', request_id: 'req-fixture',
  }, 'retry-diagnostics')).toEqual([{ type: 'api_retry', attempt: 2, maxRetries: 10,
    retryDelayMs: 500, errorStatus: null, errorType: 'connection_error',
    errorMessage: 'ECONNRESET: socket hang up', requestId: 'req-fixture',
  }])
})

it('keeps quoted credential suffixes redacted when forwarding retry diagnostics', () => {
  const [message] = translateCliMessage({
    type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10,
    retry_delay_ms: 500, error_status: null, error: 'connection_error',
    error_message: 'Proxy rejected password="correct horse battery staple"; {"api_key":"fixture,key,with,commas"}',
  }, 'retry-quoted-credentials')
  expect(message).toMatchObject({
    type: 'api_retry',
    errorMessage: 'Proxy rejected password="[REDACTED]"; {"api_key":"[REDACTED]"}',
  })
})

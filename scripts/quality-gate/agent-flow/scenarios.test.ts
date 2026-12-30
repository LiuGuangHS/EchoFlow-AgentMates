import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_FLOW_RUNNERS, SessionSocket } from './execute'
import {
  AGENT_FLOW_COVERAGE,
  AGENT_FLOW_SCENARIOS,
  buildMockToolPrompt,
  coveredSteps,
  findOrderedTypes,
  firstOfType,
  selectScenarios,
  uncoveredSteps,
  type ProtocolMessage,
} from './scenarios'

describe('agent-flow catalog', () => {
  test('covers every step of the desktop chat user flow', () => {
    expect(uncoveredSteps(AGENT_FLOW_SCENARIOS)).toEqual([])
    expect(coveredSteps(AGENT_FLOW_SCENARIOS)).toEqual([...AGENT_FLOW_COVERAGE])
  })

  test('has a runner for every catalogued scenario', () => {
    for (const scenario of AGENT_FLOW_SCENARIOS) {
      expect(typeof AGENT_FLOW_RUNNERS[scenario.id], `missing runner for ${scenario.id}`).toBe('function')
    }
  })

  test('runs without any provider, credential, or network dependency', () => {
    const execute = readFileSync('scripts/quality-gate/agent-flow/execute.ts', 'utf8')
    expect(execute).toContain('src/server/__tests__/fixtures/mock-sdk-cli.ts')
    expect(execute).toContain('CLAUDE_CLI_PATH')
    expect(execute).toContain('seedProviders: false')
    expect(execute).toContain("'127.0.0.1'")
    expect(execute).toContain('createQualityGateSandbox')
    expect(execute).toContain('detectUserStateMutations')
  })

  test('reports uncovered steps when only part of the catalog is selected', () => {
    const selected = selectScenarios(['tool-permission-allow'])
    expect(selected).toHaveLength(1)
    expect(uncoveredSteps(selected)).toContain('reconnect')
    expect(uncoveredSteps(selected)).not.toContain('permission-allow')
  })

  test('rejects unknown scenario ids instead of silently running nothing', () => {
    expect(() => selectScenarios(['nope'])).toThrow(/Unknown agent-flow scenario "nope"/)
    expect(selectScenarios([])).toEqual(AGENT_FLOW_SCENARIOS)
  })
})

describe('mock tool prompt', () => {
  test('round-trips through the marker the mock CLI parses', () => {
    const prompt = buildMockToolPrompt({
      tool: 'Write',
      input: { file_path: '/tmp/x', content: 'hi' },
      write: { path: '/tmp/x', content: 'hi' },
    })

    expect(prompt.startsWith('MOCK_TOOL ')).toBe(true)
    expect(JSON.parse(prompt.slice('MOCK_TOOL '.length))).toEqual({
      tool: 'Write',
      input: { file_path: '/tmp/x', content: 'hi' },
      write: { path: '/tmp/x', content: 'hi' },
    })
  })

  test('uses the same marker the fixture checks for', () => {
    const fixture = readFileSync('src/server/__tests__/fixtures/mock-sdk-cli.ts', 'utf8')
    expect(fixture).toContain("const MOCK_TOOL_PREFIX = 'MOCK_TOOL '")
    // The fixture must keep answering permission decisions, or every tool scenario
    // would hang instead of failing with a useful message.
    expect(fixture).toContain("subtype: 'can_use_tool'")
    expect(fixture).toContain("parsed.type === 'control_response'")
    expect(fixture).toContain("type: 'tool_result'")
  })

  test('refuses an empty tool name rather than emitting an unusable request', () => {
    expect(() => buildMockToolPrompt({ tool: '  ', input: {} })).toThrow(/tool name/)
  })
})

describe('protocol ordering assertions', () => {
  const turn = [
    { type: 'content_start' },
    { type: 'content_delta' },
    { type: 'permission_request', requestId: 'r1' },
    { type: 'tool_result', isError: false },
    { type: 'message_complete' },
  ]

  test('accepts the expected order with unrelated frames in between', () => {
    expect(findOrderedTypes(turn, ['content_start', 'permission_request', 'tool_result', 'message_complete']))
      .toEqual({ ok: true })
  })

  test('rejects a reversed order instead of just checking membership', () => {
    const result = findOrderedTypes(turn, ['tool_result', 'permission_request'])
    expect(result.ok).toBe(false)
    if (result.ok === false) {
      expect(result.missing).toBe('permission_request')
      expect(result.seen).toContain('permission_request')
    }
  })

  test('names the first missing type so a failure is actionable', () => {
    const result = findOrderedTypes(turn, ['content_start', 'thinking'])
    expect(result.ok).toBe(false)
    if (result.ok === false) expect(result.missing).toBe('thinking')
  })

  test('finds the first frame of a type', () => {
    expect(firstOfType(turn, 'permission_request')).toEqual({ type: 'permission_request', requestId: 'r1' })
    expect(firstOfType(turn, 'nope')).toBeUndefined()
  })
})

describe('interrupt while Write is waiting for permission', () => {
  const request = { type: 'permission_request', requestId: 'write', toolName: 'Write', toolUseId: 'tool-write' }
  const cancelled = { type: 'permission_resolved', requestId: request.requestId, permissionType: 'tool' }
  const cleared = { type: 'permission_requests_snapshot', toolRequestIds: [], computerUseRequestIds: [], turnActive: false }
  const idle = { type: 'session_state', turnState: 'idle' }
  const running = { type: 'session_state', turnState: 'running' }

  async function replay(options: {
    previous?: ProtocolMessage[]
    stopped?: ProtocolMessage[]
    synced?: ProtocolMessage[]
    executeWrite?: boolean
  } = {}) {
    const workRoot = mkdtempSync(join(tmpdir(), 'agent-flow-interrupt-'))
    const socket = new SessionSocket('http://127.0.0.1', 'fixture')
    socket.messages.push(...(options.previous ?? []))
    let syncs = 0
    socket.send = message => {
      if (message.type === 'user_message') {
        const step = JSON.parse(String(message.content).slice('MOCK_TOOL '.length))
        socket.messages.push({ ...request, input: step.input })
        if (options.executeWrite && step.write) {
          expect(step.write.path).toBe(join(workRoot, 'interrupted.txt'))
          writeFileSync(step.write.path, step.write.content)
        }
      }
      if (message.type === 'stop_generation') socket.messages.push(...(options.stopped ?? [cancelled]))
      if (message.type === 'sync_state') {
        // The first sync can race the SDK cancellation.
        syncs += 1
        if (syncs === 1) {
          socket.messages.push({ ...cleared, turnActive: true, toolRequestIds: ['write'] }, running)
        } else {
          socket.messages.push(...(options.synced ?? [cleared, idle]))
        }
      }
    }
    try {
      await AGENT_FLOW_RUNNERS.interrupt({
        baseUrl: '', workRoot, sandboxConfigDir: workRoot, artifactDir: workRoot,
        createSession: async () => 'fixture', openSocket: async () => socket,
      })
    } finally {
      rmSync(workRoot, { recursive: true, force: true })
    }
  }

  test('allows transient running and unrelated approvals and tool results', async () => {
    await replay({
      stopped: [cancelled, { type: 'tool_result', toolUseId: 'other', isError: false }],
      synced: [{ ...cleared, toolRequestIds: ['other'] }, idle],
    })
  })

  test('checks the new Write even if an older permission was replayed on open', async () => {
    await expect(replay({
      previous: [{ ...request, requestId: 'old', toolUseId: 'previous' }],
      stopped: [{ ...cancelled, requestId: 'old' }, cancelled],
      synced: [{ ...cleared, toolRequestIds: ['write'] }, idle],
    })).rejects.toThrow(/still awaiting approval/)
  })

  for (const decision of [{ allowed: true }, { allowed: false }, { permissionType: 'computer_use' }]) {
    test(`rejects a different resolution: ${JSON.stringify(decision)}`, async () => {
      await expect(replay({ stopped: [{ ...cancelled, ...decision }] })).rejects.toThrow(/cancellation/)
    })
  }

  test('rejects a duplicate resolution arriving during the final sync', async () => {
    await expect(replay({ synced: [cleared, cancelled, idle] })).rejects.toThrow(/exactly once/)
  })

  test('rejects a result from the interrupted tool even without a visible edit', async () => {
    const result = { type: 'tool_result', toolUseId: request.toolUseId, isError: false }
    await expect(replay({ stopped: [cancelled, result] })).rejects.toThrow(/tool_result/)
    await expect(replay({ synced: [cleared, idle, result] })).rejects.toThrow(/tool_result/)
  })

  test('detects an actual mock write even when Stop suppresses the tool result', async () => {
    await expect(replay({ executeWrite: true })).rejects.toThrow(/wrote/)
  })

  test('requires idle and an inactive turn in the fresh sync', async () => {
    await expect(replay({ synced: [cleared, running] })).rejects.toThrow(/idle/)
    await expect(replay({ synced: [{ ...cleared, turnActive: true }, idle] })).rejects.toThrow(/idle/)
  })
})

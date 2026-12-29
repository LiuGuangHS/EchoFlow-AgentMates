import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { startMockLlmServer, type MockLlmServer } from '../../scripts/quality-gate/mock-llm/server.js'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'

const planning = 'claude-sonnet-4-5'
const execution = 'claude-sonnet-5'
const childModel = 'claude-haiku-4-5'

test.each([
  ['approve', [planning, execution, execution]],
  ['deny', [planning, planning, execution]],
  ['interrupt', [planning, execution]],
  ['nested', [planning, childModel, childModel, planning, execution]],
] as const)(
  'CLI set_model affects the current tool continuation only on root plan approval (%s)', async (action, models) => {
    const home = await mkdtemp(join(tmpdir(), 'cli-plan-model-'))
    const nested = action === 'nested'
    const planRequest = nested ? 2 : 1
    let server: MockLlmServer | undefined
    try {
      server = startMockLlmServer(() => {
        if (nested && server?.requests.length === 1) {
          return {
            kind: 'message', stopReason: 'tool_use',
            content: [{ type: 'tool_use', id: 'child1', name: 'Agent', input: {
              subagent_type: 'planner', description: 'Plan the fixture', prompt: 'Present the plan.',
            } }],
          }
        }
        if (server?.requests.length === planRequest) {
          return {
            kind: 'message', stopReason: 'tool_use',
            content: [{ type: 'tool_use', id: 'plan1', name: 'ExitPlanMode', input: { plan: 'Fixture plan' } }],
          }
        }
        return { kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
      })
      const env = createSandboxedTestEnvironment(home, {
        CALLER_DIR: home, ECHOFLOW_SESSION_ID: crypto.randomUUID(), ECHOFLOW_SKIP_DOTENV: '1',
        NODE_ENV: 'production', CI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '0',
        DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
        ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: server.url, ENABLE_TOOL_SEARCH: 'false',
      })
      const cli = Bun.spawn([
        resolve('bin/agentmates'), '--print', '--verbose', '--strict-mcp-config', '--setting-sources', '',
        '--input-format', 'stream-json', '--output-format', 'stream-json', '--replay-user-messages',
        '--permission-prompt-tool', 'stdio', '--permission-mode', 'plan', '--model', planning,
        '--tools', nested ? 'Agent,ExitPlanMode' : 'ExitPlanMode',
        ...(nested ? ['--allowedTools', 'Agent', '--agents', JSON.stringify({
          planner: { description: 'Fixture planner', prompt: 'Plan the task.', model: childModel,
            permissionMode: 'plan', tools: ['ExitPlanMode'] },
        })] : []),
      ], { cwd: home, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
      const timeout = setTimeout(() => cli.kill(), 20_000)
      const stderr = new Response(cli.stderr).text()
      const lines = createInterface({ input: Readable.from(cli.stdout) })[Symbol.asyncIterator]()
      const events: StdoutMessage[] = []
      async function send(frame: object) {
        cli.stdin.write(JSON.stringify(frame) + '\n')
        await cli.stdin.flush()
      }
      async function receive(type: 'control_request' | 'control_response' | 'result') {
        for (;;) {
          const line = await lines.next()
          if (line.done) throw new Error('CLI closed before ' + type + ': ' + (await stderr).slice(-500))
          const event: StdoutMessage = JSON.parse(line.value)
          events.push(event)
          if (event.type === type || event.type === 'result') return event
        }
      }
      const user = (content: string) => send({
        type: 'user', uuid: crypto.randomUUID(), session_id: '', parent_tool_use_id: null,
        message: { role: 'user', content },
      })
      try {
        await user('Plan the fixture.')
        const prompt = await receive('control_request')
        expect(prompt).toMatchObject({ type: 'control_request', request: { tool_name: 'ExitPlanMode', tool_use_id: 'plan1' } })
        if (prompt.type !== 'control_request') throw new Error('Missing plan prompt')
        if (nested) expect(prompt.request).toMatchObject({ agent_id: expect.any(String) })
        await send({ type: 'control_request', request_id: 'model', request: { subtype: 'set_model', model: execution } })
        expect(await receive('control_response')).toMatchObject({ response: { request_id: 'model', subtype: 'success' } })
        expect(server.requests).toHaveLength(planRequest)
        const response = {
          type: 'control_response', response: {
            subtype: 'success', request_id: prompt.request_id,
            response: action === 'deny'
              ? { behavior: 'deny', message: 'Revise the plan.', toolUseID: 'plan1' }
              : { behavior: 'allow', updatedInput: {}, toolUseID: 'plan1',
                  updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] },
          },
        }
        if (action === 'interrupt') {
          await send({ type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } })
          expect(await receive('control_response')).toMatchObject({ response: { request_id: 'stop', subtype: 'success' } })
        } else {
          await send(response)
        }
        expect(await receive('result')).toMatchObject({ type: 'result', is_error: false })
        // A duplicate decision (or a late approval after Stop) cannot start another turn.
        await send(response)
        await user('Follow up on the fixture.')
        expect(await receive('result')).toMatchObject({ type: 'result', is_error: false, result: 'done' })
        expect(events.filter(event => event.type === 'system' && event.subtype === 'input_turn_start')).toHaveLength(2)
        expect(events.filter(event => event.type === 'control_request')).toHaveLength(1)
        expect(server.requests.map(request => request.body.model)).toEqual([...models])
        if (action !== 'interrupt') {
          const content = server.requests[planRequest]!.body.messages?.at(-1)?.content
          expect(Array.isArray(content) && content.filter(block => block.tool_use_id === 'plan1')).toHaveLength(1)
        }
      } finally {
        cli.stdin.end()
        if (cli.exitCode === null) cli.kill()
        await cli.exited
        clearTimeout(timeout)
        await stderr
      }
    } finally {
      await server?.stop()
      await rm(home, { recursive: true, force: true })
    }
  }, 30_000,
)

import { expect, mock, test } from 'bun:test'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import { buildTool, type ValidationResult } from '../../Tool.js'
import { readLegacyProductEnv } from '../../shared/brandCompatibility.js'
import { asAgentId, type AgentId } from '../../types/ids.js'
import type { MessageUpdateLazy } from './toolExecution.js'

const childScenario = readLegacyProductEnv('TOOL_INPUT_GUARD_SCENARIO')
const globals = globalThis as typeof globalThis & { MACRO?: { BUILD_TIME: string } }
const offlineEnvironment = {
  CLAUDE_CODE_SIMPLE: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  ANTHROPIC_API_KEY: 'offline-fixture-key',
}

// Child process coverage is separate. Run tool failures in the test runner
// with a temporary home and project, then restore the caller's paths.
async function withToolSandbox(run: () => Promise<void>) {
  const originalEnv = { ...process.env }
  const processCwd = process.cwd()
  const needsMacro = globals.MACRO === undefined
  const bootstrap = await import('../../bootstrap/state.js')
  const previousPaths = {
    cwd: bootstrap.getCwdState(),
    originalCwd: bootstrap.getOriginalCwd(),
    projectRoot: bootstrap.getProjectRoot(),
  }
  const root = await mkdtemp(join(tmpdir(), 'tool-failure-'))
  try {
    const env = createSandboxedTestEnvironment(root, offlineEnvironment)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)
    globals.MACRO ??= { BUILD_TIME: '' }
    bootstrap.setCwdState(root)
    bootstrap.setOriginalCwd(root)
    bootstrap.setProjectRoot(root)
    process.chdir(root)
    await run()
  } finally {
    process.chdir(processCwd)
    bootstrap.setCwdState(previousPaths.cwd)
    bootstrap.setOriginalCwd(previousPaths.originalCwd)
    bootstrap.setProjectRoot(previousPaths.projectRoot)
    if (needsMacro) delete globals.MACRO
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, originalEnv)
    await rm(root, { recursive: true, force: true })
  }
}

async function runFailedTool(error: Error, agentId?: AgentId) {
  const { createAssistantMessage } = await import('../../utils/messages.js')
  const { runToolUse } = await import('./toolExecution.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const tool = {
    ...permissionTool({ name: 'mcp__fixture__echo', permissionDecision: { behavior: 'allow', updatedInput: {} } }),
    isMcp: true,
    async call() { throw error },
  }
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  const block: ToolUseBlock = {
    type: 'tool_use', name: tool.name, id: 'failed-call', input: {}, caller: { type: 'direct' },
  }
  const assistant = createAssistantMessage({ content: [block] })
  const updates = runToolUse(block, assistant, async () => ({ behavior: 'allow', updatedInput: {} }), {
    ...context, agentId,
  })
  const results = []
  for await (const { message } of updates) {
    if (message.type === 'user') results.push(message)
  }
  return { results, block, assistant }
}

if (!childScenario) {
  test('MCP failures retain bounded diagnostics and expose metadata only to the main caller', () => withToolSandbox(async () => {
    const { McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS: McpError } = await import('../mcp/client.js')
    const meta = { _meta: { traceId: 'private-trace' } }
    const head = 'Invalid field\n'.padEnd(5000, 'a')
    const tail = '{"code":"LIMIT"}'.padStart(5000, 'b')
    const diagnostic = head + 'omitted' + tail
    const expected = head + '\n\n... [7 characters truncated] ...\n\n' + tail
    for (const agentId of [undefined, asAgentId('fixture')]) {
      const error = new McpError('Invalid field', 'MCP tool returned error', meta, diagnostic)
      const { results, block, assistant } = await runFailedTool(error, agentId)
      expect(results).toHaveLength(1)
      expect(results[0]!.toolUseResult).toContain('Invalid field')
      expect(results[0]!.mcpMeta).toEqual(agentId ? undefined : meta)
      expect(results[0]!.toolUseResult).toContain('[7 characters truncated]')
      expect(results[0]!.message.content).toEqual([{
        type: 'tool_result', tool_use_id: block.id, is_error: true, content: expected,
      }])
      expect(results[0]!.toolUseResult).toBe(`Error: ${expected}`)
      expect(results[0]!.sourceToolAssistantUUID).toBe(assistant.uuid)
    }
  }), 20_000)

  test('plain errors from an MCP tool use the ordinary error text and omit metadata', () => withToolSandbox(async () => {
    const error = Object.assign(new Error('Transport failed'), {
      stderr: 'Connection closed',
      mcpMeta: { _meta: { traceId: 'private-trace' } },
      toolResultText: 'untrusted diagnostic',
    })
    const { results, block, assistant } = await runFailedTool(error)
    expect(results).toHaveLength(1)
    expect(results[0]!.message.content).toEqual([{
      type: 'tool_result', tool_use_id: block.id, is_error: true, content: 'Transport failed\nConnection closed',
    }])
    expect(results[0]!.toolUseResult).toBe('Error: Transport failed\nConnection closed')
    expect(results[0]!.mcpMeta).toBeUndefined()
    expect(results[0]!.sourceToolAssistantUUID).toBe(assistant.uuid)
  }), 20_000)
}

async function runScenario(root: string, source: string) {
  globals.MACRO = { BUILD_TIME: '' }
  const { z } = await import('zod/v4')
  const bootstrap = await import('../../bootstrap/state.js')
  bootstrap.setCwdState(root)
  bootstrap.setOriginalCwd(root)
  bootstrap.setProjectRoot(root)
  process.chdir(root)
  const { createAssistantMessage, normalizeContentFromAPI } = await import('../../utils/messages.js')
  const { createUnparsedToolInput } = await import('../../utils/unparsedToolInput.js')
  const { runToolUse } = await import('./toolExecution.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const raw = '{"path":' + 'x'.repeat(3000)
  const marker = createUnparsedToolInput(raw)
  const normalized = normalizeContentFromAPI([{ type: 'tool_use', id: 'bad-call', name: 'OptionalTool', input: raw }], [])[0]!
  if (normalized.type !== 'tool_use') throw new Error('Expected tool use')
  const input = source === 'provider' ? normalized.input : JSON.parse(JSON.stringify(marker))
  const inputSchema = z.object({ optional: z.string().optional() })
  expect(inputSchema.safeParse({}).success).toBe(true)
  const safeParse = mock(inputSchema.safeParse.bind(inputSchema))
  inputSchema.safeParse = safeParse
  const call = mock(async () => ({ data: 'must not run' }))
  const validateInput = mock(async (): Promise<ValidationResult> => ({ result: true }))
  const tool = buildTool({
    name: 'OptionalTool',
    inputSchema,
    call,
    validateInput,
    maxResultSizeChars: 1000,
    prompt: async () => 'Submit the optional input',
    description: async () => 'Check malformed optional arguments',
    renderToolUseMessage: () => null,
    mapToolResultToToolResultBlockParam: (data: string, id: string) => ({
      type: 'tool_result', tool_use_id: id, content: data,
    }),
  })
  const canUseTool = mock(async () => ({ behavior: 'allow' as const, updatedInput: {} }))
  const toolUse: ToolUseBlock = {
    type: 'tool_use', id: 'bad-call', name: tool.name, input, caller: { type: 'direct' },
  }
  const assistant = createAssistantMessage({ content: [toolUse] })
  if (source === 'legacy history') delete assistant.message.id
  const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
  const updates: MessageUpdateLazy[] = []
  for await (const update of runToolUse(toolUse, assistant, canUseTool, context)) updates.push(update)
  expect(updates).toHaveLength(1)
  const message = updates[0]!.message
  expect(message.type).toBe('user')
  if (message.type !== 'user') throw new Error('Expected tool error result')
  expect(message.sourceToolAssistantUUID).toBe(assistant.uuid)
  expect(message.message.content).toEqual([{
    type: 'tool_result', tool_use_id: 'bad-call', is_error: true,
    content: expect.stringContaining('InputValidationError: OptionalTool was called with input that could not be parsed as JSON.'),
  }])
  const content = JSON.stringify(message.message.content)
  expect(content).toContain('Retry with valid JSON')
  expect(content).toContain(`first 200 of ${raw.length} bytes`)
  expect(content).not.toContain('x'.repeat(201))
  expect(message.toolUseResult).toBe(`InputValidationError: JSON parse failed (${raw.length} bytes)`)
  expect(safeParse).not.toHaveBeenCalled()
  expect(validateInput).not.toHaveBeenCalled()
  expect(canUseTool).not.toHaveBeenCalled()
  expect(call).not.toHaveBeenCalled()

}

for (const scenario of ['provider', 'history', 'legacy history']) {
  if (childScenario && childScenario !== scenario) continue
  const title = `rejects ${scenario} markers before permissive schema, permission checks or tool side effects`
  test(title, async () => {
    if (childScenario) {
      await runScenario(process.env.HOME!, scenario)
      return
    }
    const root = await mkdtemp(join(tmpdir(), 'tool-input-guard-'))
    const child = Bun.spawn([process.execPath, '--no-env-file', 'test', fileURLToPath(import.meta.url)], {
      cwd: root,
      env: createSandboxedTestEnvironment(root, {
        ...offlineEnvironment,
        ECHOFLOW_TOOL_INPUT_GUARD_SCENARIO: scenario,
        NODE_ENV: 'production',
      }),
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000)
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect(exitCode, stdout + stderr).toBe(0)
    } finally {
      clearTimeout(timeout)
      child.kill()
      await child.exited
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
}

import { expect, mock, spyOn, test } from 'bun:test'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { buildTool, type Tool, type ValidationResult } from '../../Tool.js'
import { readLegacyProductEnv } from '../../shared/brandCompatibility.js'
import { asAgentId, type AgentId } from '../../types/ids.js'
import type { UserMessage } from '../../types/message.js'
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
  const results: UserMessage[] = []
  for await (const { message } of updates) {
    if (message.type === 'user') results.push(message)
  }
  return { results, block, assistant }
}

if (!childScenario) {
  test.each(['hook rule check', 'permission prompt', 'prompt cancellation'])(
    'cancellation during %s returns one receipt without running the tool',
    phase => withToolSandbox(async () => {
      const { CANCEL_MESSAGE, createAssistantMessage, REJECT_MESSAGE, withMemoryCorrectionHint } =
        await import('../../utils/messages.js')
      const { createPermissionContext } = await import('../../hooks/toolPermission/PermissionContext.js')
      const { getDefaultAppState } = await import('../../state/AppStateStore.js')
      const { runToolUse } = await import('./toolExecution.js')
      const waiting = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const ruleCheck = phase === 'hook rule check'
      const rejected = phase === 'prompt cancellation'
      using pre = spyOn(await import('../../utils/hooks.js'), 'executePreToolHooks')
        .mockImplementation(async function* () {
          if (ruleCheck) yield { permissionBehavior: 'allow' as const }
        })
      using post = spyOn(await import('./toolHooks.js'), 'runPostToolUseHooks')
      const call = mock<Tool['call']>(async () => ({ data: 'late' }))
      const tool: Tool = {
        ...permissionTool({ permissionDecision: { behavior: 'passthrough', message: 'ask' } }),
        async checkPermissions() {
          waiting.resolve()
          await resume.promise
          return { behavior: 'passthrough', message: 'ask' }
        },
        call,
        mapToolResultToToolResultBlockParam: (data, id) => ({
          type: 'tool_result', tool_use_id: id, content: String(data),
        }),
      }
      const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
      const block: ToolUseBlock = {
        type: 'tool_use', name: tool.name, id: 'pending', input: {}, caller: { type: 'direct' },
      }
      const assistant = createAssistantMessage({ content: [block] })
      const check = mock<CanUseToolFn>(async (tool, input, ctx, owner, id) => {
        waiting.resolve()
        await resume.promise
        if (rejected) {
          return createPermissionContext(tool, input, ctx, owner, id, () => {}).cancelAndAbort()
        }
        return { behavior: 'allow' as const, updatedInput: input }
      })
      const pending = Array.fromAsync(runToolUse(block, assistant, check, context))
      await waiting.promise
      if (!rejected) context.abortController.abort()
      resume.resolve()
      const updates = await pending
      expect(context.abortController.signal.aborted).toBe(true)
      expect(pre).toHaveBeenCalledTimes(1)
      expect(check).toHaveBeenCalledTimes(ruleCheck ? 0 : 1)
      expect(call).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
      expect(updates).toHaveLength(1)
      const content = withMemoryCorrectionHint(rejected ? REJECT_MESSAGE : CANCEL_MESSAGE)
      expect(updates[0]?.message).toMatchObject({
        type: 'user',
        sourceToolAssistantUUID: assistant.uuid,
        toolUseResult: rejected ? `Error: ${content}` : CANCEL_MESSAGE,
        message: { content: [{ type: 'tool_result', tool_use_id: block.id, is_error: true, content }] },
      })
    }),
    20_000,
  )

  test('a tool that ends the turn after dispatch keeps its own single exit receipt', () => withToolSandbox(async () => {
    const { createAssistantMessage } = await import('../../utils/messages.js')
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')
    const { runToolUse } = await import('./toolExecution.js')
    const call = mock<Tool['call']>(async (_input, ctx) => {
      ctx.abortController.abort()
      return { data: 'exited' }
    })
    const tool: Tool = {
      ...permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } }),
      call,
      mapToolResultToToolResultBlockParam: (data, id) => ({
        type: 'tool_result', tool_use_id: id, content: String(data),
      }),
    }
    const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
    const block: ToolUseBlock = {
      type: 'tool_use', name: tool.name, id: 'exit-call', input: {}, caller: { type: 'direct' },
    }
    const assistant = createAssistantMessage({ content: [block] })
    const updates = await Array.fromAsync(runToolUse(block, assistant, async () => ({
      behavior: 'allow', updatedInput: {},
    }), context))
    expect(context.abortController.signal.aborted).toBe(true)
    expect(call).toHaveBeenCalledTimes(1)
    expect(updates).toHaveLength(1)
    expect(updates[0]?.message).toMatchObject({
      sourceToolAssistantUUID: assistant.uuid,
      toolUseResult: 'exited',
      message: { content: [{ type: 'tool_result', tool_use_id: block.id, content: 'exited' }] },
    })
  }), 20_000)

  test.each(['legacy', 'identified'])('%s messages with a reused tool ID keep separate permission decisions and receipts', kind => withToolSandbox(async () => {
    const { createAssistantMessage } = await import('../../utils/messages.js')
    const { createPermissionContext } = await import('../../hooks/toolPermission/PermissionContext.js')
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')
    const { runToolUse } = await import('./toolExecution.js')
    const hooks = await import('./toolHooks.js')
    using pre = spyOn(hooks, 'runPreToolUseHooks')
    using post = spyOn(hooks, 'runPostToolUseHooks')
    using events = spyOn(await import('../analytics/index.js'), 'logEvent').mockImplementation(() => {})
    using telemetry = spyOn(await import('../../utils/telemetry/events.js'), 'logOTelEvent').mockResolvedValue(undefined)
    const call = mock<Tool['call']>(async () => ({ data: 'ok' }))
    const tool: Tool = {
      ...permissionTool({ permissionDecision: { behavior: 'passthrough', message: 'ask' } }),
      call,
      mapToolResultToToolResultBlockParam: (data, id) => ({
        type: 'tool_result', tool_use_id: id, content: String(data),
      }),
    }
    const context = createToolUseContext(getDefaultAppState(), { tools: [tool] })
    const block: ToolUseBlock = {
      type: 'tool_use', name: tool.name, id: 'reused-call', input: {}, caller: { type: 'direct' },
    }
    const denied = createAssistantMessage({ content: [block] })
    const allowed = createAssistantMessage({ content: [block] })
    if (kind === 'legacy') {
      delete denied.message.id
      delete allowed.message.id
    }
    const deniedId = denied.message.id
    const allowedId = allowed.message.id
    denied.requestId = 'request-denied'
    allowed.requestId = 'request-allowed'
    const check = mock<CanUseToolFn>(async (tool, input, ctx, owner, id) => {
      if (owner === allowed) return { behavior: 'allow' as const, updatedInput: input }
      const permission = createPermissionContext(tool, input, ctx, owner, id, () => {})
      permission.logDecision({
        decision: 'reject', source: { type: 'user_reject', hasFeedback: false },
      })
      return permission.buildDeny('blocked', { type: 'other', reason: 'user rejected' })
    })

    const first = await Array.fromAsync(runToolUse(block, denied, check, context))
    expect(call).not.toHaveBeenCalled()
    expect(first).toHaveLength(1)
    expect(first[0]?.message).toMatchObject({
      sourceToolAssistantUUID: denied.uuid,
      message: { content: [{ tool_use_id: block.id, is_error: true, content: 'blocked' }] },
    })
    const second = await Array.fromAsync(runToolUse(block, allowed, check, context))
    expect(second).toHaveLength(1)
    expect(second[0]?.message).toMatchObject({
      sourceToolAssistantUUID: allowed.uuid,
      message: { content: [{ tool_use_id: block.id, content: 'ok' }] },
    })
    expect(check).toHaveBeenCalledTimes(2)
    expect(check.mock.calls[0]?.[3]).toBe(denied)
    expect(check.mock.calls[1]?.[3]).toBe(allowed)
    expect(check.mock.calls.map(args => args[4])).toEqual([block.id, block.id])
    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0]?.[3]).toBe(allowed)
    expect(denied.message.id).toBe(deniedId)
    expect(allowed.message.id).toBe(allowedId)
    expect(pre.mock.calls.map(args => args.slice(3, 6))).toEqual([
      [block.id, deniedId, denied.requestId],
      [block.id, allowedId, allowed.requestId],
    ])
    expect(post.mock.calls.map(args => [args[2], args[3], args[6]])).toEqual([
      [block.id, allowedId, allowed.requestId],
    ])
    expect(events.mock.calls.filter(([name]) => name.startsWith('tengu_tool_use_'))
      .map(([name, data]) => [name, data.messageID, data.requestId])).toEqual([
      ['tengu_tool_use_rejected_in_prompt', deniedId, undefined],
      ['tengu_tool_use_can_use_tool_rejected', deniedId, denied.requestId],
      ['tengu_tool_use_can_use_tool_allowed', allowedId, allowed.requestId],
      ['tengu_tool_use_success', allowedId, allowed.requestId],
    ])
    expect(telemetry.mock.calls.map(([name, data]) => name === 'tool_result'
      ? [name, data?.success, data?.decision_type, data?.decision_source]
      : [name, data?.decision, data?.source])).toEqual([
      ['tool_decision', 'reject', 'user_reject'],
      ['tool_decision', 'accept', 'config'],
      ['tool_result', 'true', undefined, undefined],
    ])
  }), 20_000)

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

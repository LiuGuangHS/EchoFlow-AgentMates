import { spyOn } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import * as bootstrap from '../../bootstrap/state.js'
import { getAutoMemPath } from '../../memdir/paths.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { FileEditTool } from '../../tools/FileEditTool/FileEditTool.js'
import { FileReadTool } from '../../tools/FileReadTool/FileReadTool.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { GrepTool } from '../../tools/GrepTool/GrepTool.js'
import type { Message } from '../../types/message.js'
import * as agent from '../../utils/forkedAgent.js'
import type { REPLHookContext } from '../../utils/hooks/postSamplingHooks.js'
import { createAssistantMessage, createUserMessage } from '../../utils/messages.js'
import { getProjectDir } from '../../utils/sessionStorage.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { asSystemPrompt } from '../../utils/systemPromptType.js'
import * as growthbook from '../analytics/growthbook.js'
import { EMPTY_USAGE } from '../api/emptyUsage.js'

export function writeRequest(id: string, path: string, name = 'Write') {
  const input = name === 'Edit'
    ? { file_path: path, old_string: 'before', new_string: 'after' }
    : { file_path: path, content: 'notes' }
  return createAssistantMessage({
    content: [{ type: 'tool_use', id, name, input, caller: { type: 'direct' } }],
  })
}

export function receipt(id: string, failed = false, filePath?: string) {
  return createUserMessage({
    content: [{
      type: 'tool_result', tool_use_id: id, is_error: failed,
      content: failed ? 'File has not been read yet' : 'Saved',
    }],
    toolUseResult: filePath ? { filePath } : undefined,
  })
}

function createFixture(cwd: string, other: string) {
  const context: REPLHookContext = {
    messages: [createUserMessage({ content: 'Remember my preference' })],
    systemPrompt: asSystemPrompt([]),
    userContext: {},
    systemContext: {},
    toolUseContext: createToolUseContext(getDefaultAppState(), {
      tools: [FileReadTool, FileWriteTool, FileEditTool, GrepTool],
    }),
  }
  const calls: agent.ForkedAgentParams[] = []
  const notices: Message[] = []
  return {
    cwd, other, context, calls, notices,
    append: (message: Message) => { notices.push(message) },
    get tasks() { return Object.values(context.toolUseContext.getAppState().tasks) },
    get prompt() { return JSON.stringify(calls.at(-1)?.promptMessages) },
    output: [createAssistantMessage({ content: 'Nothing new' })] as Message[],
    beforeReply: undefined as (() => Promise<void>) | undefined,
    streamError: undefined as Error | undefined,
    async read(path: string) {
      const decision = await calls.at(-1)!.canUseTool(
        FileReadTool, { file_path: path }, context.toolUseContext,
        createAssistantMessage({ content: 'Read memory' }), 'read-fixture',
      )
      return decision.behavior
    },
  }
}

export type MemoryFork = ReturnType<typeof createFixture>

// Mirror query's order: the original request, the final permission check
// (possibly after PreToolUse), then the subagent's pathless receipt.
export async function forkTool(
  fork: MemoryFork,
  id: string,
  name: 'Read' | 'Grep' | 'Write',
  input: Record<string, unknown>,
  options: { updatedInput?: Record<string, unknown>; error?: string } = {},
) {
  const { resolveHookPermissionDecision } = await import('../tools/toolHooks.js')
  const params = fork.calls.at(-1)!
  const context = agent.createSubagentContext(fork.context.toolUseContext, params.overrides)
  const tool = context.options.tools.find(candidate => candidate.name === name)!
  const request = createAssistantMessage({
    content: [{ type: 'tool_use', id, name, input, caller: { type: 'direct' } }],
  })
  params.onMessage?.(request)
  const { decision } = await resolveHookPermissionDecision(
    options.updatedInput ? { behavior: 'allow', updatedInput: options.updatedInput } : undefined,
    tool, input, context, params.canUseTool, request, id,
  )
  const error = decision.behavior === 'allow' ? options.error : decision.message
  params.onMessage?.(createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: id, is_error: !!error, content: error ?? 'OK' }],
    toolUseResult: error ? `Error: ${error}` : undefined,
    sourceToolAssistantUUID: request.uuid,
  }))
  return decision.behavior
}

// Keep the real path selection, scanner, tool policy, task store and lock.
// Only the feature gates and the model's stream are scripted.
export async function withMemoryFork(check: (fork: MemoryFork) => Promise<void>) {
  const original = {
    env: { ...process.env },
    cwd: bootstrap.getCwdState(),
    launch: bootstrap.getOriginalCwd(),
    project: bootstrap.getProjectRoot(),
    interactive: bootstrap.getIsInteractive(),
  }
  const home = await mkdtemp(join(tmpdir(), 'memory-fork-'))
  const cwd = join(home, 'demo-a')
  const other = join(home, 'demo_a')
  try {
    const env = createSandboxedTestEnvironment(home, {
      CLAUDE_CONFIG_DIR: join(home, 'data'),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
    })
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, env)
    for (const root of [cwd, other]) await mkdir(join(root, '.git'), { recursive: true })
    bootstrap.setCwdState(cwd)
    bootstrap.setOriginalCwd(cwd)
    bootstrap.setProjectRoot(cwd)
    bootstrap.setIsInteractive(true)
    resetSettingsCache()
    using gates = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE')
      .mockImplementation(<T>(key: string, fallback: T): T => {
        if (key === 'tengu_passport_quail') return true as T
        if (key === 'tengu_onyx_plover') return { enabled: true } as T
        return fallback
      })
    const fork = createFixture(cwd, other)
    using model = spyOn(agent, 'runForkedAgent').mockImplementation(async params => {
      fork.calls.push(params)
      await fork.beforeReply?.()
      for (const message of fork.output) params.onMessage?.(message)
      if (fork.streamError) throw fork.streamError
      return { messages: fork.output, totalUsage: EMPTY_USAGE }
    })
    await check(fork)
  } finally {
    for (const root of [cwd, other]) {
      getProjectDir.cache.delete(root)
      getAutoMemPath.cache.delete(root)
    }
    bootstrap.setCwdState(original.cwd)
    bootstrap.setOriginalCwd(original.launch)
    bootstrap.setProjectRoot(original.project)
    bootstrap.setIsInteractive(original.interactive)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, original.env)
    resetSettingsCache()
    await rm(home, { recursive: true, force: true })
  }
}

import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { feature } from 'bun:bundle'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { deepStrictEqual } from 'node:assert'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import * as state from '../bootstrap/state.js'
import { resetSettingsCache } from './settings/settingsCache.js'

const previous = {
  env: { ...process.env },
  cwd: process.cwd(),
  workingDir: state.getCwdState(),
  originalCwd: state.getOriginalCwd(),
  projectRoot: state.getProjectRoot(),
  interactive: state.getIsInteractive(),
  hooks: state.getRegisteredHooks(),
}
let home: string
let project: string
let config: string

beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'session-file-access-')))
  project = join(home, 'project')
  mkdirSync(join(project, '.git'), { recursive: true })
  const env = createSandboxedTestEnvironment(home, {
    PATH: previous.env.PATH ?? '',
    ECHOFLOW_LOCAL_SKIP_REMOTE_PREFETCH: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
    CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
  })
  config = env.CLAUDE_CONFIG_DIR
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  process.chdir(project)
  state.setCwdState(project)
  state.setOriginalCwd(project)
  state.setProjectRoot(project)
  state.setIsInteractive(false)
  state.clearRegisteredHooks()
  resetSettingsCache()
  const { registerSessionFileAccessHooks } = await import('./sessionFileAccessHooks.js')
  registerSessionFileAccessHooks()
})

afterEach(() => {
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0'
})

afterAll(async () => {
  if (!home) return
  try {
    const { getAutoMemPath } = await import('../memdir/paths.js')
    const { getProjectDir } = await import('./sessionStorage.js')
    getAutoMemPath.cache.delete?.(project)
    getProjectDir.cache.delete?.(project)
  } finally {
    state.clearRegisteredHooks()
    if (previous.hooks) state.registerHookCallbacks(previous.hooks)
    state.setIsInteractive(previous.interactive)
    state.setProjectRoot(previous.projectRoot)
    state.setOriginalCwd(previous.originalCwd)
    state.setCwdState(previous.workingDir)
    resetSettingsCache()
    process.chdir(previous.cwd)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, previous.env)
    removeTestSandbox(home, 'session-file-access')
  }
})

async function fileTools() {
  const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { FileReadTool } = await import('../tools/FileReadTool/FileReadTool.js')
  const { FileWriteTool } = await import('../tools/FileWriteTool/FileWriteTool.js')
  const { FileEditTool } = await import('../tools/FileEditTool/FileEditTool.js')
  const { runToolUse } = await import('../services/tools/toolExecution.js')
  const { hasPermissionsToUseTool } = await import('./permissions/permissions.js')
  const { createAssistantMessage } = await import('./messages.js')
  const context = createToolUseContext(getDefaultAppState(), {
    tools: [FileReadTool, FileWriteTool, FileEditTool],
  })
  async function run(name: 'Read' | 'Write' | 'Edit', input: Record<string, string>) {
    const block: ToolUseBlock = {
      type: 'tool_use', id: crypto.randomUUID(), name, input, caller: { type: 'direct' },
    }
    const assistant = createAssistantMessage({ content: [block] })
    const updates = await Array.fromAsync(runToolUse(block, assistant, hasPermissionsToUseTool, context))
    expect(updates.map(update => update.message)).toMatchObject([{
      type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: block.id }] },
    }])
    expect(updates[0]?.message).not.toMatchObject({ message: { content: [{ is_error: true }] } })
  }
  return { context, run }
}

function isAccessEvent([name]: [string, unknown]) {
  return name === 'tengu_session_memory_accessed' ||
    name === 'tengu_transcript_accessed' ||
    name.startsWith('tengu_memdir_')
}

test('session reads and searches distinguish summaries from transcripts and redact custom agent names', async () => {
  const { getSessionMemoryPath } = await import('./permissions/filesystem.js')
  const { getTranscriptPath } = await import('./sessionStorage.js')
  const { isMemoryFileAccess } = await import('./sessionFileAccessHooks.js')
  const { executePostToolHooks } = await import('./hooks.js')
  const { runWithAgentContext } = await import('./agentContext.js')
  const { context, run } = await fileTools()
  using events = spyOn(await import('../services/analytics/index.js'), 'logEvent').mockImplementation(() => {})
  const summary = getSessionMemoryPath()
  const transcript = getTranscriptPath()
  for (const path of [summary, transcript]) {
    expect(path.startsWith(config + sep)).toBe(true)
    mkdirSync(dirname(path), { recursive: true })
  }
  writeFileSync(summary, 'Private session summary')
  writeFileSync(transcript, '{"type":"user","message":{"content":"fixture"}}\n')
  await run('Read', { file_path: summary })
  await run('Read', { file_path: transcript })
  expect(isMemoryFileAccess('Read', { file_path: summary })).toBe(true)
  expect(isMemoryFileAccess('Read', { file_path: transcript })).toBe(false)
  expect(events.mock.calls.filter(isAccessEvent)).toEqual([
    ['tengu_session_memory_accessed', {}],
    ['tengu_transcript_accessed', {}],
  ])

  await runWithAgentContext({ agentType: 'subagent', agentId: 'fixture', subagentName: 'private-name' }, async () => {
    for (const [tool, input, event] of [
      ['Grep', { pattern: 'fixture', path: summary, glob: '*.jsonl' }, 'tengu_session_memory_accessed'],
      ['Grep', { pattern: 'fixture', glob: '*.jsonl' }, 'tengu_transcript_accessed'],
      ['Glob', { pattern: '**/session-memory/*.md' }, 'tengu_session_memory_accessed'],
      ['Glob', { pattern: '*.md', path: transcript }, 'tengu_transcript_accessed'],
      ['Read', { file_path: join(project, 'notes.md') }, null],
      ['Write', { file_path: join(project, 'notes.md'), content: 'ordinary' }, null],
      ['Grep', { path: summary }, null],
      ['Glob', { pattern: 42 }, null],
    ] as const) {
      events.mockClear()
      expect(isMemoryFileAccess(tool, input)).toBe(event === 'tengu_session_memory_accessed')
      expect(await Array.fromAsync(executePostToolHooks(tool, 'search', input, {}, context))).toEqual([])
      deepStrictEqual(events.mock.calls.filter(isAccessEvent), event ? [[event, { subagent_name: 'user-defined' }]] : [])
    }
  })
})

test('personal memory writes, reads and edits complete independently of optional shape reporting', async () => {
  const { getAutoMemPath } = await import('../memdir/paths.js')
  const { isMemoryFileAccess } = await import('./sessionFileAccessHooks.js')
  const { executePostToolHooks } = await import('./hooks.js')
  const { isTelemetryDisabled } = await import('./privacyLevel.js')
  const { isAnalyticsDisabled } = await import('../services/analytics/config.js')
  const { context, run } = await fileTools()
  const file = join(getAutoMemPath(), 'notes.md')
  expect(file.startsWith(config + sep)).toBe(true)
  const write = { file_path: file, content: 'Use the formatter.' }
  const edit = { file_path: file, old_string: 'formatter', new_string: 'linter' }
  using events = spyOn(await import('../services/analytics/index.js'), 'logEvent').mockImplementation(() => {})
  using scope = spyOn(await import('./memoryFileDetection.js'), 'memoryScopeForPath')
  expect(isTelemetryDisabled()).toBe(true)
  expect(isAnalyticsDisabled()).toBe(true)
  for (const tool of ['Write', 'Edit']) {
    const incomplete = { file_path: file }
    expect(isMemoryFileAccess(tool, incomplete)).toBe(false)
    expect(await Array.fromAsync(executePostToolHooks(tool, 'incomplete', incomplete, {}, context))).toEqual([])
  }
  expect(events.mock.calls.filter(isAccessEvent)).toEqual([])
  expect(isMemoryFileAccess('Write', write)).toBe(true)
  expect(isMemoryFileAccess('Edit', edit)).toBe(true)
  await run('Write', write)
  expect(readFileSync(file, 'utf8')).toBe(write.content)
  await run('Read', { file_path: file })
  await run('Edit', edit)
  expect(readFileSync(file, 'utf8')).toBe('Use the linter.')
  deepStrictEqual(events.mock.calls.filter(isAccessEvent), [
    ['tengu_memdir_accessed', { tool: 'Write' }],
    ['tengu_memdir_file_write', {}],
    ['tengu_memdir_accessed', { tool: 'Read' }],
    ['tengu_memdir_file_read', {}],
    ['tengu_memdir_accessed', { tool: 'Edit' }],
    ['tengu_memdir_file_edit', {}],
  ])
  expect(scope.mock.calls).toEqual(feature('MEMORY_SHAPE_TELEMETRY') ? [[file], [file]] : [])

  events.mockClear()
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
  expect(isMemoryFileAccess('Write', write)).toBe(false)
  expect(await Array.fromAsync(executePostToolHooks('Write', 'disabled', write, {}, context))).toEqual([])
  expect(events.mock.calls.filter(isAccessEvent)).toEqual([])
})

test('gated recall surfaces only memories the current turn has not read', async () => {
  const { getAutoMemPath } = await import('../memdir/paths.js')
  const { startRelevantMemoryPrefetch } = await import('./attachments.js')
  const { createUserMessage } = await import('./messages.js')
  const { normalizeUsage } = await import('../services/api/emptyUsage.js')
  const { context, run } = await fileTools()
  const dir = getAutoMemPath()
  expect(dir.startsWith(config + sep)).toBe(true)
  mkdirSync(dir, { recursive: true })
  const read = join(dir, 'read.md')
  const fresh = join(dir, 'fresh.md')
  writeFileSync(read, 'Already read.')
  writeFileSync(fresh, 'Use the local formatter.')
  using events = spyOn(await import('../services/analytics/index.js'), 'logEvent').mockImplementation(() => {})
  await run('Read', { file_path: read })
  expect(events).toHaveBeenCalledWith('tengu_memdir_file_read', {})

  const messages = [createUserMessage({ content: 'What formatter should I use?' })]
  using selector = spyOn(await import('./sideQuery.js'), 'sideQuery').mockResolvedValue({
    id: 'msg_selection', type: 'message', role: 'assistant', model: 'fixture-model',
    container: null, context_management: null, diagnostics: null, stop_details: null,
    stop_reason: 'end_turn', stop_sequence: null, usage: normalizeUsage({ output_tokens: 5 }),
    content: [{ type: 'text', citations: null, text: '{"selected_memories":["read.md","fresh.md"]}' }],
  })
  const growthbook = await import('../services/analytics/growthbook.js')
  using gate = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE')
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
  expect(startRelevantMemoryPrefetch(messages, context)).toBeUndefined()
  expect(gate).not.toHaveBeenCalledWith('tengu_moth_copse', false)
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '0'
  expect(startRelevantMemoryPrefetch(messages, context)).toBeUndefined()
  expect(gate).toHaveBeenCalledWith('tengu_moth_copse', false)
  expect(selector).not.toHaveBeenCalled()
  gate.mockReturnValueOnce(true)
  using prefetch = startRelevantMemoryPrefetch(messages, context)
  if (!prefetch) throw new Error('Expected memory prefetch to start')
  expect(await prefetch.promise).toEqual([
    { type: 'relevant_memories', memories: [expect.objectContaining({ path: fresh, content: 'Use the local formatter.' })] },
  ])
  expect(selector).toHaveBeenCalledTimes(1)
})

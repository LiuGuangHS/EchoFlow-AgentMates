import { feature } from 'bun:bundle'
import { afterAll, expect, type Mock, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../scripts/pr/test-environment.js'

const mode = process.env.SESSION_MEMORY_TELEMETRY_TEST
if (!mode) {
  test.each(['off', 'on'])('shape telemetry references in a build with the flag %s', async flag => {
    const enabled = flag === 'on'
    const entrypoints = ['../memdir/findRelevantMemories.ts', 'sessionFileAccessHooks.ts']
      .map(file => join(import.meta.dir, file))
    const build = await Bun.build({
      entrypoints, target: 'bun', external: ['*'], minify: true,
      features: enabled ? ['MEMORY_SHAPE_TELEMETRY'] : [],
    })
    expect(build.outputs).toHaveLength(entrypoints.length)
    for (const output of build.outputs) {
      const code = await output.text()
      expect(code.includes('memoryShapeTelemetry.js')).toBe(enabled)
      expect(/logMemory(Recall|Write)Shape/.test(code)).toBe(enabled)
    }
  })

  // Bun folds feature() at load time and caches module replacements across tests.
  test.each(['off', 'stub', 'marked', 'incomplete', 'missing-recall', 'missing-hook', 'available', 'failure'])(
    'memory recall and access hooks with %s shape telemetry',
    scenario => {
      const home = mkdtempSync(join(tmpdir(), 'memory-telemetry-'))
      try {
        const project = join(home, 'project')
        mkdirSync(join(project, '.git'), { recursive: true })
        const child = Bun.spawnSync([
          process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
          ...(scenario === 'off' ? [] : ['--feature=MEMORY_SHAPE_TELEMETRY']),
          'test', '--isolate', '--max-concurrency=1', '--timeout=20000',
          '--preload', join(import.meta.dir, '../../preload.ts'), import.meta.path,
        ], {
          cwd: project,
          env: createSandboxedTestEnvironment(home, {
            PATH: process.env.PATH ?? '',
            SESSION_MEMORY_TELEMETRY_TEST: scenario,
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1',
          }),
          timeout: 15_000,
        })
        expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
      } finally {
        removeTestSandbox(home, 'memory-telemetry')
      }
    },
    20_000,
  )
} else {
  const project = process.cwd()
  const home = process.env.HOME
  const configDir = process.env.CLAUDE_CONFIG_DIR
  if (!home || !configDir || configDir !== join(home, '.claude') || project !== realpathSync(join(home, 'project'))) {
    throw new Error('Expected an isolated session memory project')
  }
  const sessionFile = join(configDir, 'session-memory', 'context.md')
  const enabled = feature('MEMORY_SHAPE_TELEMETRY') ? true : false
  expect(enabled).toBe(mode !== 'off')

  const missing = Object.assign(new Error('Missing shape telemetry'), { code: 'MODULE_NOT_FOUND' })
  const thrown = new Error('Shape observer threw')
  const rejected = new Error('Shape observer rejected')
  // A working observer may still be pending when the turn and hooks finish.
  const pending = Promise.withResolvers<void>()
  afterAll(() => pending.resolve())
  function observer() {
    const report = mock(() => pending.promise)
    if (mode === 'failure') {
      report.mockImplementationOnce(() => { throw thrown })
      report.mockRejectedValueOnce(rejected)
    }
    return report
  }
  const recallShape = observer()
  const writeShape = observer()
  const missingModule = mode === 'missing-recall' || mode === 'missing-hook'
  const load = mock(() => {
    if (missingModule) throw missing
    if (mode === 'incomplete') return {}
    return {
      ...(mode === 'marked' && { __stubMissing: true }),
      logMemoryRecallShape: recallShape,
      logMemoryWriteShape: writeShape,
    }
  })
  if (mode !== 'stub') mock.module('../memdir/memoryShapeTelemetry.js', load)
  const available = mode === 'available' || mode === 'failure'
  const state = await import('../bootstrap/state.js')
  const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { createUserMessage } = await import('./messages.js')
  const { normalizeUsage } = await import('../services/api/emptyUsage.js')
  const { startRelevantMemoryPrefetch } = await import('./attachments.js')
  const { executePostToolHooks } = await import('./hooks.js')
  const log = await import('./log.js')
  const { getAutoMemPath } = await import('../memdir/paths.js')
  state.setIsInteractive(false)
  const memoryDir = getAutoMemPath()
  const file = join(memoryDir, 'project.md')
  const text = '---\ndescription: local project conventions\n---\nUse the project formatter.'
  mkdirSync(memoryDir, { recursive: true })
  writeFileSync(file, text)
  writeFileSync(join(memoryDir, 'MEMORY.md'), 'Already in the prompt')

  function checkOutcome(errors: Mock<typeof log.logError>) {
    if (mode === 'off') expect(load).not.toHaveBeenCalled()
    if (missingModule) {
      expect(errors).toHaveBeenCalledWith(missing)
    } else if (mode === 'failure') {
      expect(errors).toHaveBeenCalledWith(thrown)
      expect(errors).toHaveBeenCalledWith(rejected)
    } else {
      expect(errors).not.toHaveBeenCalled()
    }
    expect(readFileSync(file, 'utf8')).toBe(text)
  }

  // A failed mock factory is cached. Exercise each entry as the first loader.
  if (mode !== 'missing-hook') test('the turn receives only selected memories', checkRecall)
  if (mode !== 'missing-recall') test('registered PostToolUse hooks retain access events', checkHooks)

  async function checkRecall() {
    using errors = spyOn(log, 'logError')
    const side = await import('./sideQuery.js')
    const growthbook = await import('../services/analytics/growthbook.js')
    const selection = ['project.md', 'MEMORY.md', '../outside.md']
    using selector = spyOn(side, 'sideQuery').mockImplementation(async (): ReturnType<typeof side.sideQuery> => ({
      id: 'msg_memory', type: 'message', role: 'assistant', model: 'fixture-model',
      container: null, context_management: null, diagnostics: null, stop_details: null,
      stop_reason: 'end_turn', stop_sequence: null, usage: normalizeUsage({ output_tokens: 5 }),
      content: [{ type: 'text', citations: null, text: JSON.stringify({ selected_memories: selection }) }],
    }))
    const context = createToolUseContext(getDefaultAppState())
    const messages = [createUserMessage({ content: 'What formatter should I use?' })]
    expect(startRelevantMemoryPrefetch(messages, context)).toBeUndefined()
    using recall = spyOn(growthbook, 'getFeatureValue_CACHED_MAY_BE_STALE').mockReturnValueOnce(true)
    using prefetch = startRelevantMemoryPrefetch(messages, context)
    expect(recall).toHaveBeenCalledWith('tengu_moth_copse', false)
    if (!prefetch) throw new Error('Memory prefetch did not start')
    expect(await prefetch.promise).toMatchObject([
      { type: 'relevant_memories', memories: [{ path: file, content: text }] },
    ])
    expect(selector).toHaveBeenCalledTimes(1)
    const { findRelevantMemories } = await import('../memdir/findRelevantMemories.js')
    selection.length = 0
    expect(await findRelevantMemories('No matches', memoryDir, context.abortController.signal)).toEqual([])
    await setImmediate()
    expect(selector).toHaveBeenCalledTimes(2)
    expect(recallShape).toHaveBeenCalledTimes(available ? 2 : 0)
    if (available) {
      const header = expect.objectContaining({ filename: 'project.md', filePath: file })
      expect(recallShape).toHaveBeenCalledWith([header], [header])
      expect(recallShape).toHaveBeenCalledWith([header], [])
    }
    checkOutcome(errors)
  }

  async function checkHooks() {
    using errors = spyOn(log, 'logError')
    const { registerSessionFileAccessHooks } = await import('./sessionFileAccessHooks.js')
    using events = spyOn(await import('../services/analytics/index.js'), 'logEvent')
    const context = createToolUseContext(getDefaultAppState())
    registerSessionFileAccessHooks()
    try {
      const session = { file_path: sessionFile }
      const read = executePostToolHooks('Read', 'session-tool', session, {}, context)
      expect((await read.next()).done).toBe(true)
      expect(events).toHaveBeenCalledWith('tengu_session_memory_accessed', {})
      const ordinary = { file_path: join(project, 'notes.md'), content: 'outside memory' }
      const result = executePostToolHooks('Write', 'ordinary-tool', ordinary, {}, context)
      expect((await result.next()).done).toBe(true)
      if (mode === 'missing-hook') expect(load).not.toHaveBeenCalled()

      for (const tool of ['Write', 'Edit']) {
        const input = tool === 'Write'
          ? { file_path: file, content: text }
          : { file_path: file, old_string: 'formatter', new_string: 'linter' }
        const result = executePostToolHooks(tool, 'memory-tool', input, {}, context)
        expect((await result.next()).done).toBe(true)
        if (available) expect(writeShape).toHaveBeenCalledWith(tool, input, file, 'personal')
      }
      await setImmediate()
      expect(writeShape).toHaveBeenCalledTimes(available ? 2 : 0)
      const names = events.mock.calls.map(([event]) => event)
      expect(names.filter(name => name === 'tengu_memdir_accessed')).toHaveLength(2)
      expect(names).toContain('tengu_memdir_file_write')
      expect(names).toContain('tengu_memdir_file_edit')
      checkOutcome(errors)
    } finally {
      state.clearRegisteredHooks()
    }
  }
}

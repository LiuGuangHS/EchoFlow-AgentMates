import { feature } from 'bun:bundle'
import { afterAll, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { LocalJSXCommandContext } from '../types/command.js'
import type { AttributionSnapshotMessage } from '../types/logs.js'

const mode = process.env.ATTRIBUTION_TEST_MODE
if (!mode) {
  // Both the build flag and the hooks installed by setup are process-wide.
  const scenarios = ['off', 'placeholder', 'marked', 'incomplete', 'implemented', 'throw', 'reject', 'load-error']
  test.each(scenarios)('commit attribution %s', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'attribution-lifecycle-'))
    try {
      const project = join(home, 'project')
      mkdirSync(project)
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...(scenario === 'off' ? [] : ['--feature=COMMIT_ATTRIBUTION']),
        'test', '--isolate', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../preload.ts'), import.meta.path,
      ], {
        cwd: project,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          ATTRIBUTION_TEST_MODE: scenario,
          ANTHROPIC_API_KEY: 'offline-attribution-fixture',
          CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_AUTOUPDATER: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'attribution-lifecycle')
    }
  }, 20_000)
} else {
  const project = process.cwd()
  if (!process.env.HOME || project !== realpathSync(join(process.env.HOME, 'project'))) {
    throw new Error('Expected an isolated attribution project')
  }
  if (feature('COMMIT_ATTRIBUTION') !== (mode !== 'off')) throw new Error('Unexpected attribution flag')
  const failure = new Error('attribution fixture failed')
  const fails = mode === 'throw' || mode === 'reject'
  const available = mode === 'implemented' || fails
  const hookErrors: [Error][] = fails || mode === 'load-error' ? [[failure]] : []
  function invoke() {
    if (mode === 'throw') throw failure
    if (mode === 'reject') return Promise.reject(failure)
  }
  const install = mock((_path: string, _hooksDir?: string) => invoke())
  const register = mock(() => invoke())
  const sweep = mock(() => invoke())
  const clear = mock(() => invoke())
  if (mode === 'load-error') {
    mock.module('./postCommitAttribution.js', () => { throw failure })
    mock.module('./attributionHooks.js', async () => { throw failure })
  } else if (mode !== 'placeholder') {
    const marker = mode === 'marked' ? { __stubMissing: true } : {}
    mock.module('./postCommitAttribution.js', () => ({
      ...marker,
      installPrepareCommitMsgHook: mode === 'incomplete' ? null : install,
    }))
    mock.module('./attributionHooks.js', () => ({
      ...marker,
      registerAttributionHooks: mode === 'incomplete' ? undefined : register,
      sweepFileContentCache: sweep,
      clearAttributionCaches: mode === 'incomplete' ? false : clear,
    }))
  }

  const state = await import('../bootstrap/state.js')
  const log = await import('./log.js')
  const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  state.setIsInteractive(false)
  afterAll(async () => {
    state.clearRegisteredHooks()
    const { runCleanupFunctions } = await import('./cleanupRegistry.js')
    await runCleanupFunctions()
  })

  function commandContext(): LocalJSXCommandContext {
    const tools = createToolUseContext(getDefaultAppState(), { isNonInteractiveSession: false })
    const context: LocalJSXCommandContext = {
      ...tools,
      options: { ...tools.options, ideInstallationStatus: null, theme: 'dark' },
      setMessages: update => { context.messages = update(context.messages) },
      onChangeAPIKey: () => { throw new Error('Unexpected API key change') },
    }
    return context
  }

  test('worktree setup copies local settings and only installs available hooks', async () => {
    const { performPostCreationSetup } = await import('./worktree.js')
    using debug = spyOn(await import('./debug.js'), 'logForDebugging')
    using git = spyOn(await import('./execFileNoThrow.js'), 'execFileNoThrowWithCwd')
      .mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    const target = join(project, 'worktree')
    const settings = join('.claude', 'settings.local.json')
    mkdirSync(join(project, '.claude'), { recursive: true })
    writeFileSync(join(project, settings), '{"model":"fixture"}')
    await performPostCreationSetup(project, target)
    if (feature('COMMIT_ATTRIBUTION') && mode !== 'load-error') await import('./postCommitAttribution.js')
    await setImmediate()
    expect(readFileSync(join(target, settings), 'utf8')).toBe('{"model":"fixture"}')
    expect(readdirSync(target)).toEqual(['.claude'])
    expect(git).not.toHaveBeenCalled()
    expect(install).toHaveBeenCalledTimes(available ? 1 : 0)
    if (available) expect(install).toHaveBeenCalledWith(target, undefined)
    const diagnostics = debug.mock.calls.map(([line]) => line)
      .filter(line => /postCommitAttribution|attribution hook/i.test(line))
    if (mode === 'load-error') {
      expect(diagnostics).toEqual([`Failed to load postCommitAttribution module: ${failure}`])
    } else {
      expect(diagnostics).toEqual(fails ? [`Failed to install attribution hook in worktree: ${failure}`] : [])
    }

    if (mode === 'implemented') {
      mkdirSync(join(project, '.husky'))
      await performPostCreationSetup(project, target)
      await setImmediate()
      expect(git).toHaveBeenCalledWith(expect.any(String), ['config', 'core.hooksPath', join(project, '.husky')], { cwd: target })
      expect(install).toHaveBeenLastCalledWith(target, join(target, '.husky'))
    }
  })

  test('ordinary setup still registers the session file access hooks', async () => {
    const { setup } = await import('../setup.js')
    using notes = spyOn(await import('./releaseNotes.js'), 'checkForReleaseNotes')
      .mockResolvedValue({ hasReleaseNotes: false, releaseNotes: [] })
    using errors = spyOn(log, 'logError')
    // setup launches the session hooks import in the background. Wait for the
    // real registration, which can finish after a separate import in this test.
    const registered = Promise.withResolvers<void>()
    const registerHooks = state.registerHookCallbacks
    using registrations = spyOn(state, 'registerHookCallbacks').mockImplementation(hooks => {
      registerHooks(hooks)
      if (hooks.PostToolUse) registered.resolve()
    })
    await setup(project, 'default', false, false, undefined, false)
    await registered.promise
    if (feature('COMMIT_ATTRIBUTION')) {
      // Attribution runs separately on setup's setImmediate.
      await setImmediate()
      if (mode !== 'load-error') await import('./attributionHooks.js')
      await setImmediate()
    }
    expect(notes).toHaveBeenCalled()
    expect(registrations).toHaveBeenCalled()
    expect(state.getRegisteredHooks()?.PostToolUse?.map(hook => hook.matcher))
      .toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob', 'Edit', 'Write']))
    expect(register).toHaveBeenCalledTimes(available ? 1 : 0)
    expect(errors.mock.calls).toEqual(hookErrors)
  })

  test('resume restores the latest snapshot without summing historical contributions', async () => {
    const attribution = await import('./commitAttribution.js')
    const { computeRestoredAttributionState, restoreSessionStateFromLog } = await import('./sessionRestore.js')
    const tracked = attribution.trackFileCreation(attribution.createEmptyAttributionState(), 'fixture.ts', 'abc', 42)
    const attributionSnapshots: AttributionSnapshotMessage[] = []
    const first = attribution.incrementPromptCount(tracked, snapshot => attributionSnapshots.push(snapshot))
    attribution.incrementPromptCount(first, snapshot => attributionSnapshots.push(snapshot))
    const restored = attribution.restoreAttributionStateFromSnapshots(attributionSnapshots)
    expect(restored.promptCount).toBe(2)
    expect(restored.fileStates.get('fixture.ts')?.claudeContribution).toBe(3)
    const context = createToolUseContext(getDefaultAppState())
    const initial = context.getAppState().attribution
    restoreSessionStateFromLog({ attributionSnapshots }, context.setAppState)
    expect(context.getAppState().attribution).toEqual(mode === 'off' ? initial : restored)
    expect(computeRestoredAttributionState({ attributionSnapshots })).toEqual(mode === 'off' ? undefined : restored)
  })

  test.each(['auto', 'manual'] as const)('%s compaction sweeps the cache and resets foreground state', async trigger => {
    const { autoCompactIfNeeded, getAutoCompactThreshold } = await import('../services/compact/autoCompact.js')
    const { createUserMessage, createAssistantMessage, createCompactBoundaryMessage } = await import('./messages.js')
    const { asSystemPrompt } = await import('./systemPromptType.js')
    const { normalizeUsage } = await import('../services/api/emptyUsage.js')
    const context = commandContext()
    const tokens = getAutoCompactThreshold(context.options.mainLoopModel)
    const reply = createAssistantMessage({ content: 'Earlier reply', usage: normalizeUsage({ input_tokens: tokens }) })
    reply.message.model = context.options.mainLoopModel
    context.messages = [createUserMessage({ content: 'Earlier question' }), reply]
    const summary = {
      boundaryMarker: createCompactBoundaryMessage(trigger, tokens),
      summaryMessages: [createUserMessage({ content: 'Retained history', isCompactSummary: true })],
      attachments: [], hookResults: [],
    }
    using memory = spyOn(await import('../services/compact/sessionMemoryCompact.js'), 'trySessionMemoryCompaction')
      .mockResolvedValue(summary)
    using errors = spyOn(log, 'logError')
    sweep.mockClear()
    state.setThinkingClearLatched(true)
    if (trigger === 'auto') {
      const result = await autoCompactIfNeeded(context.messages, context, {
        systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
        toolUseContext: context, forkContextMessages: context.messages,
      }, 'sdk')
      expect(result.wasCompacted).toBe(true)
      expect(result.compactionResult).toBe(summary)
    } else {
      const { call } = await (await import('../commands/compact/index.js')).default.load()
      const result = await call('', context)
      expect(result).toMatchObject({ type: 'compact', compactionResult: summary })
    }
    await setImmediate()
    expect(memory).toHaveBeenCalledTimes(1)
    expect(state.getThinkingClearLatched()).toBeNull()
    expect(sweep).toHaveBeenCalledTimes(available || mode === 'incomplete' ? 1 : 0)
    expect(clear).not.toHaveBeenCalled()
    expect(errors.mock.calls).toEqual(hookErrors)
  })

  test('/clear runs both cleanups and clears session variables', async () => {
    const { call } = await (await import('../commands/clear/index.js')).default.load()
    const { createUserMessage } = await import('./messages.js')
    const { getSessionEnvVars, setSessionEnvVar } = await import('./sessionEnvVars.js')
    const context = commandContext()
    context.messages = [createUserMessage({ content: 'Previous turn' })]
    const previousSession = state.getSessionId()
    using end = spyOn(await import('./hooks.js'), 'executeSessionEndHooks')
    using start = spyOn(await import('./sessionStart.js'), 'processSessionStartHooks')
    using errors = spyOn(log, 'logError')
    sweep.mockClear()
    state.setThinkingClearLatched(true)
    setSessionEnvVar('ATTRIBUTION_FIXTURE', 'session')
    expect(await call('', context)).toEqual({ type: 'text', value: '' })
    expect(end).toHaveBeenCalledWith('clear', expect.anything())
    expect(start).toHaveBeenCalledWith('clear')
    expect(context.messages).toEqual([])
    expect(state.getSessionId()).not.toBe(previousSession)
    expect(state.getThinkingClearLatched()).toBeNull()
    expect(getSessionEnvVars().has('ATTRIBUTION_FIXTURE')).toBe(false)
    await setImmediate()
    expect(sweep).toHaveBeenCalledTimes(available || mode === 'incomplete' ? 1 : 0)
    expect(clear).toHaveBeenCalledTimes(available ? 1 : 0)
    expect(errors.mock.calls).toEqual([...hookErrors, ...hookErrors])
  })
}

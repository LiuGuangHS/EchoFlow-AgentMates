import { feature } from 'bun:bundle'
import { expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'
import type { CachedMCPinnedEdits } from '../api/claude.js'

const mode = process.env.CACHED_MC_FIXTURE
if (!mode) {
  test('an unavailable cache editor cannot retain edits for the next request', async () => {
    const mc = await import('./microCompact.js')
    expect(await mc.getCachedMC()).toBeNull()
    mc.pinCacheEdits(1, { type: 'cache_edits', edits: [{ type: 'delete', cache_reference: 'old' }] })
    mc.markToolsSentToAPIState()
    expect(mc.getPinnedCacheEdits()).toEqual([])
    expect(mc.consumePendingCacheEdits()).toBeNull()
  })

  // Both the feature flag and the optional backend are process-wide.
  test.each(['missing-header', 'incomplete', 'available'])('cached microcompact (%s)', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'cached-microcompact-'))
    try {
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--feature=CACHED_MICROCOMPACT', 'test', '--isolate', '--max-concurrency=1', '--timeout=20000',
        '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd: home,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          CACHED_MC_FIXTURE: scenario,
          ANTHROPIC_API_KEY: 'offline-cache-fixture',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 10_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'cached-microcompact')
    }
  }, 15_000)
} else {
  if (!feature('CACHED_MICROCOMPACT')) throw Error('Expected cached microcompact feature')
  if (mode !== 'missing-header') {
    // Preserve the other headers before the request layer imports this module.
    const original = '../../constants/betas.js?cache-fixture'
    const headers: typeof import('../../constants/betas.js') = await import(original)
    mock.module('../../constants/betas.js', () => ({ ...headers, CACHE_EDITING_BETA_HEADER: 'fixture-beta' }))
  }

  const state = {
    registeredTools: new Set<string>(), toolOrder: [] as string[],
    deletedRefs: new Set<string>(), pinnedEdits: [] as CachedMCPinnedEdits[],
  }
  const create = mock(() => state)
  const markSent = mock(() => {})
  const groups: string[][] = []
  const deletions = mock((): string[] => [])
  const reset = mock((current: typeof state) => {
    current.pinnedEdits.length = 0
    current.registeredTools.clear()
    current.toolOrder.length = 0
  })
  mock.module('./cachedMicrocompact.js', () => ({
    isCachedMicrocompactEnabled: () => true,
    isModelSupportedForCacheEditing: (model: string) => model === 'fixture-model',
    getCachedMCConfig: () => ({ enabled: true, triggerThreshold: 2, keepRecent: 1 }),
    createCachedMCState: create,
    resetCachedMCState: reset,
    markToolsSentToAPI: markSent,
    registerToolResult(current: typeof state, id: string) {
      current.registeredTools.add(id)
      current.toolOrder.push(id)
    },
    registerToolMessage(_state: typeof state, ids: string[]) { groups.push(ids) },
    getToolResultsToDelete: deletions,
    createCacheEditsBlock: mode === 'incomplete' ? undefined : (_state: typeof state, ids: string[]) => ({
      type: 'cache_edits', edits: ids.map(cache_reference => ({ type: 'delete', cache_reference })),
    }),
  }))

  const mc = await import('./microCompact.js')
  const timeBased = await import('./timeBasedMCConfig.js')
  const { createAssistantMessage, createUserMessage } = await import('../../utils/messages.js')
  const { createToolUseContext } = await import('../../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')

  test('only a complete backend edits the foreground cache and expires edits with it', async () => {
    const ctx = createToolUseContext(getDefaultAppState())
    const source = 'repl_main_thread:outputStyle:Learning'
    const assistant = createAssistantMessage({ content: [
      { type: 'tool_use', id: 'old', name: 'Read', input: { file_path: 'a' } },
      { type: 'tool_use', id: 'task', name: 'Task', input: {} },
      { type: 'tool_use', id: 'recent', name: 'Grep', input: { pattern: 'abc' } },
    ] })
    if (!assistant.message.usage) throw new Error('Expected usage on the tool call fixture')
    Object.assign(assistant.message.usage, { cache_deleted_input_tokens: 120 })
    const user = createUserMessage({ content: [
      { type: 'tool_result', tool_use_id: 'old', content: 'file contents' },
      { type: 'tool_result', tool_use_id: 'task', content: 'task output' },
      { type: 'tool_result', tool_use_id: 'recent', content: 'match' },
    ] })
    const messages = [assistant, user]
    if (mode !== 'available') {
      expect(await mc.getCachedMC()).toBeNull()
      expect((await mc.microcompactMessages(messages, ctx, source)).messages).toBe(messages)
      expect(create).not.toHaveBeenCalled()
      expect(mc.consumePendingCacheEdits()).toBeNull()
      return
    }
    expect((await mc.getCachedMC())?.betaHeader).toBe('fixture-beta')
    await mc.microcompactMessages(messages, ctx, 'agent:custom')
    ctx.options.mainLoopModel = 'unsupported'
    await mc.microcompactMessages(messages, ctx, source)
    expect(create).not.toHaveBeenCalled()
    ctx.options.mainLoopModel = 'fixture-model'
    expect((await mc.microcompactMessages(messages, ctx, source)).compactionInfo).toBeUndefined()
    expect(groups).toEqual([['old', 'recent']])
    mc.markToolsSentToAPIState()
    expect(markSent).toHaveBeenCalledWith(state)

    deletions.mockReturnValueOnce(['old'])
    const result = await mc.microcompactMessages(messages, ctx, source)
    expect(result.messages).toBe(messages)
    expect(user.message.content).toHaveProperty('0.content', 'file contents')
    expect(state.toolOrder).toEqual(['old', 'recent'])
    expect(result.compactionInfo?.pendingCacheEdits).toEqual({
      trigger: 'auto', deletedToolIds: ['old'], baselineCacheDeletedTokens: 120,
    })
    const block = mc.consumePendingCacheEdits()
    expect(block).toEqual({ type: 'cache_edits', edits: [{ type: 'delete', cache_reference: 'old' }] })
    expect(mc.consumePendingCacheEdits()).toBeNull()
    if (!block) throw new Error('Missing cache edit block for the deleted tool')
    mc.pinCacheEdits(1, block)
    expect(mc.getPinnedCacheEdits()).toEqual([{ userMessageIndex: 1, block }])

    const latest = createAssistantMessage({ content: [
      { type: 'tool_use', id: 'latest', name: 'Read', input: { file_path: 'b' } },
    ] })
    const nextTurn = [...messages, latest, createUserMessage({ content: [
      { type: 'tool_result', tool_use_id: 'latest', content: 'current contents' },
    ] })]
    deletions.mockReturnValueOnce(['recent'])
    const queued = await mc.microcompactMessages(nextTurn, ctx, source)
    expect(queued.compactionInfo?.pendingCacheEdits?.deletedToolIds).toEqual(['recent'])
    expect(state.toolOrder).toEqual(['old', 'recent', 'latest'])
    using config = spyOn(timeBased, 'getTimeBasedMCConfig').mockReturnValue({
      enabled: true, gapThresholdMinutes: 60, keepRecent: 1,
    })
    latest.timestamp = new Date(Date.now() - 90 * 60_000).toISOString()
    const expired = await mc.microcompactMessages(nextTurn, ctx, source)
    expect(expired.messages[1]).toHaveProperty('message.content.0.content', mc.TIME_BASED_MC_CLEARED_MESSAGE)
    expect(expired.messages[3]).toBe(nextTurn[3])
    expect(reset).toHaveBeenCalledWith(state)
    expect(mc.consumePendingCacheEdits()).toBeNull()
    expect(mc.getPinnedCacheEdits()).toEqual([])
  })

  if (mode === 'available') {
    test('cache edits take a safe numeric baseline from the last assistant', async () => {
      const ctx = createToolUseContext(getDefaultAppState())
      const call = createAssistantMessage({ content: [{
        type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'a' }, caller: { type: 'direct' },
      }] })
      const result = createUserMessage({ content: [
        { type: 'tool_result', tool_use_id: 'read-1', content: 'file' },
      ] })
      const baselines: number[] = []
      for (const count of [10, 0, undefined, '22', -1, Infinity, 2.5, Number.MAX_SAFE_INTEGER + 1]) {
        const latest = createAssistantMessage({ content: 'Read complete' })
        if (count === undefined) {
          delete latest.message.usage
        } else {
          if (!latest.message.usage) throw new Error('Expected usage on the assistant fixture')
          Object.assign(latest.message.usage, { cache_deleted_input_tokens: count })
        }
        deletions.mockReturnValueOnce(['read-1'])
        const edit = await mc.microcompactMessages([call, result, latest], ctx, 'repl_main_thread')
        const pending = edit.compactionInfo?.pendingCacheEdits
        if (!pending) throw new Error('Missing pending cache edits for read-1')
        baselines.push(pending.baselineCacheDeletedTokens)
        mc.resetMicrocompactState()
      }
      expect(baselines).toEqual([10, 0, 0, 0, 0, 0, 0, 0])
    })
  }
}

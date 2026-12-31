import { feature } from 'bun:bundle'
import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import type { z } from 'zod/v4'
import type { ToolUseContext } from '../../Tool.js'
import type { Command } from '../../types/command.js'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'

// Validate the wire shape without replacing the input object returned by permissions.
function assertSkillInput(value: unknown, schema: typeof import('./SkillTool.js').SkillTool.inputSchema):
  asserts value is z.infer<typeof schema> {
  schema.parse(value)
}

// Isolate the build flag, discovery state and module mocks from other Skill tests.
if (!process.env.REMOTE_SKILL_FIXTURE) {
  test('a local permission follows its command instance and the latest deny rules', async () => {
    const { SkillTool } = await import('./SkillTool.js')
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')
    const callTool = await loadToolCaller()
    const prompt = mock(async () => [])
    const local = {
      type: 'prompt', name: 'review', description: 'Review changes', progressMessage: 'Loading',
      contentLength: 0, source: 'projectSettings', getPromptForCommand: prompt,
    } satisfies Command
    using commands = spyOn(await import('../../commands.js'), 'getCommands').mockResolvedValue([local])
    const ctx = createToolUseContext(getDefaultAppState())
    const input = { skill: ' /review ' }
    expect(await SkillTool.validateInput?.(input, ctx)).toEqual({ result: true })
    expect(await SkillTool.checkPermissions(input, ctx)).toMatchObject({ behavior: 'allow' })
    const restricted = { ...local, allowedTools: ['Read'] }
    commands.mockResolvedValue([restricted])
    await expect(callTool(SkillTool, input, ctx)).rejects.toThrow('no longer matches')
    expect(await SkillTool.checkPermissions({ ...input }, ctx)).toMatchObject({
      behavior: 'ask', metadata: { command: restricted },
    })
    ctx.setAppState(state => ({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysAllowRules: { session: ['Skill(unrelated)', 'Skill(/review)'] },
      },
    }))
    const allowed = await SkillTool.checkPermissions({ ...input }, ctx)
    expect(allowed).toMatchObject({ behavior: 'allow', decisionReason: { type: 'rule' } })
    if (allowed.behavior !== 'allow') throw new Error('Expected the matching rule to allow this skill')
    assertSkillInput(allowed.updatedInput, SkillTool.inputSchema)
    ctx.setAppState(state => ({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { session: ['Skill(/review:*)'] },
      },
    }))
    expect(await SkillTool.checkPermissions({ ...input }, ctx)).toMatchObject({
      behavior: 'deny', decisionReason: { type: 'rule' },
    })
    await expect(callTool(SkillTool, allowed.updatedInput, ctx)).rejects.toThrow('blocked by permission rules')
    expect(prompt).not.toHaveBeenCalled()
  })

  test('a disconnected MCP skill cannot run while local command loading is pending', async () => {
    const { SkillTool } = await import('./SkillTool.js')
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')
    const callTool = await loadToolCaller()
    const prompt = mock(async () => { throw new Error('Disconnected MCP skill invoked') })
    const mcp = {
      type: 'prompt', name: 'review', description: 'Review changes', progressMessage: 'Loading',
      contentLength: 0, source: 'mcp', loadedFrom: 'mcp', getPromptForCommand: prompt,
    } satisfies Command
    const state = getDefaultAppState()
    const ctx = createToolUseContext({ ...state, mcp: { ...state.mcp, commands: [mcp] } })
    using commands = spyOn(await import('../../commands.js'), 'getCommands').mockResolvedValue([])
    using usage = spyOn(await import('../../utils/suggestions/skillUsageTracking.js'), 'recordSkillUsage')
      .mockImplementation(() => {})
    const decision = await SkillTool.checkPermissions({ skill: 'review' }, ctx)
    if (decision.behavior !== 'allow') throw new Error('Expected approval for a prompt-only skill')
    assertSkillInput(decision.updatedInput, SkillTool.inputSchema)
    const lookup = Promise.withResolvers<Command[]>()
    commands.mockReturnValueOnce(lookup.promise)
    const result = callTool(SkillTool, decision.updatedInput, ctx)
    expect(commands).toHaveBeenCalledTimes(2)
    ctx.setAppState(state => ({ ...state, mcp: { ...state.mcp, commands: [] } }))
    lookup.resolve([])
    await expect(result).rejects.toThrow('no longer matches')
    expect(prompt).not.toHaveBeenCalled()
    expect(usage).not.toHaveBeenCalled()
  })

  test('the checked input and permission decision stay bound to the original invocation', async () => {
    const { SkillTool } = await import('./SkillTool.js')
    const { getDefaultAppState } = await import('../../state/AppStateStore.js')
    const runtime = await import('../../services/skillSearch/runtime.js')
    using commands = spyOn(await import('../../commands.js'), 'getCommands').mockResolvedValue([])
    const load = mock(async () => { throw new Error('Unexpected load') })
    using resolve = spyOn(runtime, 'getRemoteSkill').mockReturnValue({
      slug: 'review', meta: { url: 'gs://fixture/review' },
      loader: { loadRemoteSkill: load }, telemetry: { logRemoteSkillLoaded() {} },
    })
    const ctx = createToolUseContext(getDefaultAppState())
    const input = { skill: '_canonical_review' }
    const decision = await SkillTool.checkPermissions(input, ctx)
    if (decision.behavior !== 'allow') throw new Error('Expected skill approval')
    assertSkillInput(decision.updatedInput, SkillTool.inputSchema)
    const callTool = await loadToolCaller()
    await expect(callTool(SkillTool, decision.updatedInput, createToolUseContext(getDefaultAppState())))
      .rejects.toThrow('no longer matches')
    resolve.mockReturnValue(null)
    await expect(callTool(SkillTool, input, ctx)).rejects.toThrow('no longer matches')
    await expect(callTool(SkillTool, decision.updatedInput, ctx)).rejects.toThrow('no longer matches')
    expect(commands).toHaveBeenCalledTimes(1)
    expect(load).not.toHaveBeenCalled()
  })

  test('canonical skills respect remote availability and local permissions', () => {
    const home = mkdtempSync(join(tmpdir(), 'remote-skill-'))
    try {
      const cwd = join(home, 'project')
      const skill = join(cwd, '.claude', 'skills', '_canonical_review')
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, 'SKILL.md'), [
        '---', 'name: _canonical_review', 'description: Local review',
        'allowed-tools: Read', '---', 'LOCAL_ONLY',
      ].join('\n'))
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        '--feature=EXPERIMENTAL_SKILL_SEARCH', 'test', '--isolate', '--max-concurrency=1',
        '--timeout=20000', '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd,
        env: createSandboxedTestEnvironment(home, {
          PATH: process.env.PATH ?? '',
          REMOTE_SKILL_FIXTURE: '1',
          ANTHROPIC_API_KEY: 'offline-skill-fixture',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'remote-skill')
    }
  }, 20_000)
} else {
  if (!feature('EXPERIMENTAL_SKILL_SEARCH')) throw new Error('Expected skill search build')
  const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
  let enabled: boolean | string = true
  const metadata = (slug: string): { url: string } | undefined => ({ url: 'gs://fixture/' + slug })
  const lookup = mock(metadata)
  const load = mock(async (_slug: string, _url: string) => ({
    skillPath: join(process.cwd(), 'remote', 'SKILL.md'), content: 'REMOTE_ONLY',
    cacheHit: true, latencyMs: 0, fileCount: 1, totalBytes: 11, fetchMethod: 'cache',
  }))
  const report = mock(() => {})
  mock.module('../../services/skillSearch/featureCheck.js', () => ({ isSkillSearchEnabled: () => enabled }))
  mock.module('../../services/skillSearch/prefetch.js', () => ({
    getTurnZeroSkillDiscovery: async () => [],
    startSkillDiscoveryPrefetch: () => null,
    collectSkillDiscoveryPrefetch: async () => [],
  }))
  mock.module('../../services/skillSearch/remoteSkillState.js', () => ({
    stripCanonicalPrefix: (name: string) => name.startsWith('_canonical_') ? name.slice('_canonical_'.length) : null,
    getDiscoveredRemoteSkill: lookup,
  }))
  mock.module('../../services/skillSearch/telemetry.js', () => ({ logRemoteSkillLoaded: report }))

  const { getRemoteSkill, getSkillSearch } = await import('../../services/skillSearch/runtime.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const { setAgentProfile } = await import('../../utils/agentProfile.js')
  const { createAssistantMessage, createUserMessage } = await import('../../utils/messages.js')
  const { runToolUse } = await import('../../services/tools/toolExecution.js')
  const { hasPermissionsToUseTool } = await import('../../utils/permissions/permissions.js')
  const { clearInvokedSkills, getInvokedSkills } = await import('../../bootstrap/state.js')
  const usage = await import('../../utils/suggestions/skillUsageTracking.js')
  const { SkillTool } = await import('./SkillTool.js')
  const callTool = await loadToolCaller()
  const local = { skill: ' /_canonical_review ' }
  const unknown = { skill: '_canonical_fixture' }

  afterEach(() => {
    delete process.env.USER_TYPE
    setAgentProfile('standard')
    enabled = true
    clearInvokedSkills()
    lookup.mockClear().mockImplementation(metadata)
    load.mockClear()
    report.mockClear()
  })
  afterAll(() => {
    expect(network).not.toHaveBeenCalled()
    network.mockRestore()
  })

  test.each(['missing loader', 'marked loader', 'disabled', 'invalid flag', 'lean', 'external'])(
    '%s leaves canonical names subject to local resolution and permission rules', async mode => {
      if (mode !== 'external') process.env.USER_TYPE = 'ant'
      if (mode === 'lean') setAgentProfile('lean')
      enabled = mode === 'invalid flag' ? 'false' : mode !== 'disabled'
      mock.module('../../services/skillSearch/remoteSkillLoader.js', () => ({
        ...(mode === 'marked loader' && { __stubMissing: true }),
        loadRemoteSkill: mode === 'missing loader' ? undefined : load,
      }))
      expect(getSkillSearch() !== null).toBe(enabled === true && mode !== 'lean')
      expect(getRemoteSkill(unknown.skill)).toBeNull()
      const ctx = createToolUseContext(getDefaultAppState())
      ctx.messages = [createUserMessage({ content: 'Use /_canonical_fixture and /_canonical_review' })]
      expect(await SkillTool.validateInput?.(unknown, ctx)).toMatchObject({ result: false, errorCode: 2 })
      expect(await SkillTool.checkPermissions(unknown, ctx)).toMatchObject({ behavior: 'ask' })
      expect(await SkillTool.validateInput?.(local, ctx)).toEqual({ result: true })
      expect(await SkillTool.checkPermissions(local, ctx)).toMatchObject({
        behavior: 'ask', metadata: { command: { name: '_canonical_review' } },
      })
      ctx.setAppState(state => ({
        ...state,
        toolPermissionContext: {
          ...state.toolPermissionContext,
          alwaysAllowRules: { session: ['Skill(_canonical_fixture)', 'Skill(_canonical_review)'] },
          alwaysDenyRules: { session: ['Skill(_canonical_:*)'] },
        },
      }))
      for (const input of [unknown, local]) {
        expect(await SkillTool.checkPermissions(input, ctx)).toMatchObject({
          behavior: 'deny', decisionReason: { type: 'rule' },
        })
      }
      ctx.setAppState(state => ({
        ...state,
        toolPermissionContext: { ...state.toolPermissionContext, alwaysDenyRules: {} },
      }))
      expect(await SkillTool.checkPermissions(local, ctx)).toMatchObject({
        behavior: 'allow', decisionReason: { type: 'rule' },
      })
      const result = await callTool(SkillTool, local, ctx)
      expect(result.data).toMatchObject({ success: true, commandName: '_canonical_review' })
      expect(JSON.stringify(result.newMessages)).toContain('LOCAL_ONLY')
      expect(JSON.stringify(result.newMessages)).not.toContain('REMOTE_ONLY')
      expect(result.contextModifier?.(ctx).getAppState().toolPermissionContext.alwaysAllowRules.command)
        .toEqual(mode === 'lean' ? undefined : ['Read'])
      expect(lookup).not.toHaveBeenCalled()
      expect(load).not.toHaveBeenCalled()
      expect(report).not.toHaveBeenCalled()
    },
  )

  test('a bare canonical prefix cannot grant permission or trigger a lookup', async () => {
    process.env.USER_TYPE = 'ant'
    mock.module('../../services/skillSearch/remoteSkillLoader.js', () => ({ loadRemoteSkill: load }))
    const ctx = createToolUseContext(getDefaultAppState())
    const input = { skill: '_canonical_' }
    expect(await SkillTool.checkPermissions(input, ctx)).toMatchObject({ behavior: 'ask' })
    expect(await SkillTool.validateInput?.(input, ctx)).toMatchObject({ result: false, errorCode: 2 })
    expect(lookup).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
  })

  test('an incomplete discovery cannot authorize the remote or its local namesake', async () => {
    process.env.USER_TYPE = 'ant'
    mock.module('../../services/skillSearch/remoteSkillLoader.js', () => ({ loadRemoteSkill: load }))
    lookup.mockReturnValue({ url: '' })
    const ctx = createToolUseContext(getDefaultAppState())
    try {
      expect(await SkillTool.checkPermissions(local, ctx)).toMatchObject({ behavior: 'deny' })
      expect(await SkillTool.validateInput?.(local, ctx)).toMatchObject({ result: false, errorCode: 6 })
      await expect(callTool(SkillTool, local, ctx)).rejects.toThrow('review was not discovered')
      expect(load).not.toHaveBeenCalled()
    } finally {
      lookup.mockImplementation(slug => ({ url: 'gs://fixture/' + slug }))
    }
  })

  test('only the canonical prefix selects a discovered remote skill over the local namesake', async () => {
    process.env.USER_TYPE = 'ant'
    mock.module('../../services/skillSearch/remoteSkillLoader.js', () => ({ loadRemoteSkill: load }))
    expect(getRemoteSkill('review')).toBeNull()
    expect(getRemoteSkill('other_canonical_review')).toBeNull()
    expect(lookup).not.toHaveBeenCalled()
    const ctx = createToolUseContext(getDefaultAppState())
    expect(await SkillTool.validateInput?.(local, ctx)).toEqual({ result: true })
    expect(await SkillTool.checkPermissions(local, ctx)).toMatchObject({ behavior: 'allow' })
    const result = await callTool(SkillTool, local, ctx)
    expect(load.mock.calls).toEqual([['review', 'gs://fixture/review']])
    expect(report).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(result.newMessages)).toContain('REMOTE_ONLY')
    expect(JSON.stringify(result.newMessages)).not.toContain('LOCAL_ONLY')
    expect(result.contextModifier).toBeUndefined()
  })

  function remoteContext() {
    process.env.USER_TYPE = 'ant'
    mock.module('../../services/skillSearch/remoteSkillLoader.js', () => ({ loadRemoteSkill: load }))
    return createToolUseContext(getDefaultAppState(), { tools: [SkillTool] })
  }

  function denyReview(ctx: ToolUseContext) {
    ctx.setAppState(state => ({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { session: ['Skill(/_canonical_:*)'] },
      },
    }))
  }

  async function approve(ctx: ToolUseContext) {
    const decision = await SkillTool.checkPermissions({ ...local }, ctx)
    if (decision.behavior !== 'allow') throw new Error('Expected skill approval')
    assertSkillInput(decision.updatedInput, SkillTool.inputSchema)
    expect(decision.updatedInput).toEqual(local)
    return decision.updatedInput
  }

  test('the tool runner cannot redirect an approved remote to its local namesake when discovery closes', async () => {
    const ctx = remoteContext()
    const block: ToolUseBlock = {
      type: 'tool_use', name: SkillTool.name, id: 'review', input: { ...local }, caller: { type: 'direct' },
    }
    const owner = createAssistantMessage({ content: [block] })
    const results = await Array.fromAsync(runToolUse(block, owner, async (...args) => {
      const decision = await hasPermissionsToUseTool(...args)
      expect(decision).toMatchObject({ behavior: 'allow', updatedInput: local })
      enabled = false
      return decision
    }, ctx))
    expect(enabled).toBe(false)
    expect(results.map(result => result.message)).toContainEqual(expect.objectContaining({
      type: 'user',
      message: expect.objectContaining({
        content: [expect.objectContaining({
          tool_use_id: block.id, is_error: true, content: expect.stringContaining('no longer matches'),
        })],
      }),
    }))
    expect(JSON.stringify(results)).not.toContain('LOCAL_ONLY')
    expect(results.some(result => result.contextModifier)).toBe(false)
    expect(getInvokedSkills().size).toBe(0)
    expect(load).not.toHaveBeenCalled()
  })

  test('a later local approval cannot repurpose an earlier remote decision or follow a remote re-enable', async () => {
    const ctx = remoteContext()
    const remote = await approve(ctx)
    enabled = false
    expect(await SkillTool.checkPermissions({ ...local }, ctx)).toMatchObject({ behavior: 'ask' })
    ctx.setAppState(state => ({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext, alwaysAllowRules: { session: ['Skill(_canonical_review)'] },
      },
    }))
    const localOnly = await approve(ctx)
    await expect(callTool(SkillTool, remote, ctx)).rejects.toThrow('no longer matches')
    const result = await callTool(SkillTool, localOnly, ctx)
    expect(JSON.stringify(result.newMessages)).toContain('LOCAL_ONLY')
    expect(result.contextModifier?.(ctx).getAppState().toolPermissionContext.alwaysAllowRules.command).toEqual(['Read'])
    const pendingLocal = await approve(ctx)
    enabled = true
    await expect(callTool(SkillTool, pendingLocal, ctx)).rejects.toThrow('no longer matches')
    expect(load).not.toHaveBeenCalled()
  })

  test('out-of-order approvals pin the URL value, even when discovery mutates its metadata in place', async () => {
    const ctx = remoteContext()
    const entry = { url: 'gs://fixture/first' }
    lookup.mockReturnValue(entry)
    const first = await approve(ctx)
    entry.url = 'gs://fixture/second'
    const second = await approve(ctx)
    expect(JSON.stringify((await callTool(SkillTool, second, ctx)).newMessages)).toContain('REMOTE_ONLY')
    await expect(callTool(SkillTool, first, ctx)).rejects.toThrow('no longer matches')
    expect(load.mock.calls).toEqual([['review', 'gs://fixture/second']])
  })

  test('a withdrawn discovery or a new deny rule blocks an earlier approval before loading', async () => {
    const ctx = remoteContext()
    const approved = await approve(ctx)
    lookup.mockReturnValueOnce(undefined)
    await expect(callTool(SkillTool, approved, ctx)).rejects.toThrow('review was not discovered')
    const next = await approve(ctx)
    denyReview(ctx)
    await expect(callTool(SkillTool, next, ctx)).rejects.toThrow('blocked by permission rules')
    expect(load).not.toHaveBeenCalled()
  })

  test.each(['disabled', 'replaced', 'withdrawn', 'denied', 'aborted'])(
    'a late remote response is discarded after the target is %s', async change => {
      const ctx = remoteContext()
      const approved = await approve(ctx)
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof load>>>()
      load.mockImplementationOnce(() => pending.promise)
      using ranking = spyOn(usage, 'recordSkillUsage').mockImplementation(() => {})
      const result = callTool(SkillTool, approved, ctx)
      try {
        expect(load).toHaveBeenCalledTimes(1)
        if (change === 'disabled') enabled = false
        if (change === 'replaced') lookup.mockReturnValue({ url: 'gs://fixture/replaced' })
        if (change === 'withdrawn') lookup.mockReturnValue(undefined)
        if (change === 'denied') denyReview(ctx)
        if (change === 'aborted') ctx.abortController.abort()
      } finally {
        pending.resolve({
          skillPath: join(process.cwd(), 'remote', 'SKILL.md'), content: 'LATE_BODY',
          cacheHit: true, latencyMs: 1, fileCount: 1, totalBytes: 9, fetchMethod: 'cache',
        })
      }
      const reason = change === 'aborted' ? /abort/i
        : change === 'denied' ? /blocked by permission rules/ : /no longer matches/
      await expect(result).rejects.toThrow(reason)
      expect(ranking).not.toHaveBeenCalled()
      expect(getInvokedSkills().size).toBe(0)
      expect(report).not.toHaveBeenCalled()
    },
  )
}

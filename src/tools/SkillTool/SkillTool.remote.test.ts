import { feature } from 'bun:bundle'
import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'

// Isolate the build flag, discovery state and module mocks from other Skill tests.
if (!process.env.REMOTE_SKILL_FIXTURE) {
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
  const lookup = mock((slug: string) => ({ url: 'gs://fixture/' + slug }))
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
  const { createUserMessage } = await import('../../utils/messages.js')
  const { SkillTool } = await import('./SkillTool.js')
  const callTool = await loadToolCaller()
  const local = { skill: ' /_canonical_review ' }
  const unknown = { skill: '_canonical_fixture' }

  afterEach(() => {
    delete process.env.USER_TYPE
    setAgentProfile('standard')
    enabled = true
    lookup.mockClear()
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
}

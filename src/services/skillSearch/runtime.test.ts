import { feature } from 'bun:bundle'
import { afterEach, expect, mock, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createSandboxedTestEnvironment,
  removeTestSandbox,
} from '../../../scripts/pr/test-environment.js'
import type { Message } from '../../types/message.js'
import type { Attachment } from '../../utils/attachments.js'

const mode = process.env.SKILL_SEARCH_FIXTURE
if (!mode) {
  // Bun resolves feature flags and module replacements for the entire process.
  test.each(['off', 'placeholder', 'partial', 'available'])('skill search (%s)', scenario => {
    const home = mkdtempSync(join(tmpdir(), 'skill-search-'))
    try {
      const cwd = join(home, 'project')
      const skill = join(cwd, '.claude', 'skills', 'offline-review')
      mkdirSync(skill, { recursive: true })
      writeFileSync(join(skill, 'SKILL.md'), [
        '---', 'name: offline-review', 'description: Check local fixture files',
        '---', 'Report LOCAL_REVIEW_MARKER.',
      ].join('\n'))
      const child = Bun.spawnSync([
        process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
        ...(scenario === 'off' ? [] : ['--feature=EXPERIMENTAL_SKILL_SEARCH']),
        'test', '--isolate', '--max-concurrency=1',
        '--preload', join(import.meta.dir, '../../../preload.ts'), import.meta.path,
      ], {
        cwd,
        env: createSandboxedTestEnvironment(home, {
          SKILL_SEARCH_FIXTURE: scenario,
          ANTHROPIC_API_KEY: 'offline-skill-fixture',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        }),
        timeout: 15_000,
      })
      expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
    } finally {
      removeTestSandbox(home, 'skill-search')
    }
  }, 20_000)
} else {
  if (feature('EXPERIMENTAL_SKILL_SEARCH') !== (mode !== 'off')) throw new Error('Unexpected skill search flag')
  const available = mode === 'available'
  const discovery = (name: string): Extract<Attachment, { type: 'skill_discovery' }> => ({
    type: 'skill_discovery', signal: 'user_input', source: 'native',
    skills: [{ name, description: 'Discovered skill' }],
  })
  let enabled = true
  const start = mock(() => ({ id: 'pending' }))
  const initial = mock(async (input: string) => [discovery(input)])
  const clear = mock(() => {})
  if (mode !== 'placeholder') {
    mock.module('./featureCheck.js', () => ({ isSkillSearchEnabled: () => enabled }))
    mock.module('./prefetch.js', () => ({
      getTurnZeroSkillDiscovery: initial,
      startSkillDiscoveryPrefetch: start,
      collectSkillDiscoveryPrefetch: mode === 'partial'
        ? undefined
        : async (pending: { id: string }) => [discovery(pending.id)],
    }))
    mock.module('./localSearch.js', () => ({
      ...(mode === 'partial' && { __stubMissing: true }),
      clearSkillIndexCache: clear,
    }))
    mock.module('../../tools/DiscoverSkillsTool/prompt.js', () => ({
      DISCOVER_SKILLS_TOOL_NAME: 'DiscoverFixture',
    }))
  }

  const { createToolUseContext, loadToolCaller } = await import('../../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../../state/AppStateStore.js')
  const { SkillTool } = await import('../../tools/SkillTool/SkillTool.js')
  const { setAgentProfile } = await import('../../utils/agentProfile.js')
  const { enhanceSystemPromptWithEnvDetails } = await import('../../constants/prompts.js')
  const { clearCommandMemoizationCaches } = await import('../../commands.js')
  const { createAssistantMessage, createUserMessage } = await import('../../utils/messages.js')
  const { asSystemPrompt } = await import('../../utils/systemPromptType.js')
  const { getAttachments, createAttachmentMessage, resetSentSkillNames, suppressNextSkillListing } =
    await import('../../utils/attachments.js')
  const { query } = await import('../../query.js')

  function context() {
    return createToolUseContext(getDefaultAppState(), { tools: [SkillTool] })
  }

  afterEach(() => {
    setAgentProfile('standard')
    process.env.NODE_ENV = 'test'
    enabled = true
    delete process.env.USER_TYPE
    resetSentSkillNames()
    initial.mockClear()
    start.mockClear()
    clear.mockClear()
  })

  test.each(['standard', 'lean'] as const)('%s executes a local skill with the expected listing and prefetch', async profile => {
    setAgentProfile(profile)
    const discover = available && profile === 'standard'
    const toolUseContext = context()
    // The production listing is deliberately suppressed under bun test.
    process.env.NODE_ENV = 'production'
    const content = profile === 'lean' ? 'Use /offline-review' : 'turn-zero'
    const attachments = await getAttachments(content, toolUseContext, null, [])
    process.env.NODE_ENV = 'test'
    const listing = attachments.filter(a => a.type === 'skill_listing')
    expect(listing.some(a => a.content.includes('Check local fixture files')))
      .toBe(profile === 'standard' && !available)
    const found = attachments.filter(a => a.type === 'skill_discovery')
    expect(found).toEqual(discover ? [discovery('turn-zero')] : [])

    const requests: Message[][] = []
    const turn = query({
      messages: [createUserMessage({ content }), ...attachments.map(createAttachmentMessage)],
      systemPrompt: asSystemPrompt([]), userContext: {}, systemContext: {},
      querySource: 'sdk', maxTurns: 2, toolUseContext,
      canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
      deps: {
        uuid: randomUUID,
        microcompact: async messages => ({ messages }),
        autocompact: async () => ({ wasCompacted: false }),
        callModel: async function* ({ messages }) {
          requests.push(messages)
          yield createAssistantMessage({
            content: requests.length === 1
              ? [{ type: 'tool_use', name: SkillTool.name, id: 'local', input: { skill: 'offline-review' } }]
              : 'done',
          })
        },
      },
    })
    await Array.fromAsync(turn)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1])).toContain('LOCAL_REVIEW_MARKER')
    const collected = requests[1].flatMap(message =>
      message.type === 'attachment' && message.attachment.type === 'skill_discovery'
        ? [message.attachment] : [],
    )
    expect(collected).toEqual(discover ? [discovery('turn-zero'), discovery('pending')] : [])
    expect(initial).toHaveBeenCalledTimes(discover ? 1 : 0)
    expect(start).toHaveBeenCalledTimes(discover ? 2 : 0)
  })

  test('subagent guidance requires working discovery and the enabled discovery tool', async () => {
    const prompt = async (names?: string[]) => (await enhanceSystemPromptWithEnvDetails(
      [], 'fixture-model', [], names && new Set(names),
    )).join('\n')
    const guidance = await prompt()
    expect(guidance.includes('Relevant skills are automatically surfaced')).toBe(available)
    expect(guidance.includes('DiscoverFixture')).toBe(available)
    expect(await prompt([])).not.toContain('DiscoverFixture')
    enabled = false
    expect(await prompt(['DiscoverFixture'])).not.toContain('DiscoverFixture')
  })

  test('command invalidation only calls an implemented index', () => {
    clearCommandMemoizationCaches()
    expect(clear).toHaveBeenCalledTimes(available ? 1 : 0)
  })

  test('lean skips discovery and keeps the user selection requirement', async () => {
    setAgentProfile('lean')
    const ctx = context()
    ctx.messages = [createUserMessage({ content: 'Review this work' })]
    const attachments = await getAttachments('review', ctx, null, [])
    expect(attachments.some(a => a.type === 'skill_discovery')).toBe(false)
    expect(initial).not.toHaveBeenCalled()
    expect(await SkillTool.validateInput?.({ skill: 'offline-review' }, ctx))
      .toMatchObject({ result: false, errorCode: 7 })
    expect((await enhanceSystemPromptWithEnvDetails([], 'fixture-model')).join('\n'))
      .not.toContain('DiscoverFixture')
  })

  test('resumed listings stay suppressed when discovery is unavailable or off', async () => {
    enabled = false
    suppressNextSkillListing()
    process.env.NODE_ENV = 'production'
    const ctx = context()
    const first = await getAttachments('resume', ctx, null, [])
    const next = await getAttachments(null, ctx, null, [])
    process.env.NODE_ENV = 'test'
    expect([...first, ...next].some(a => a.type === 'skill_listing' || a.type === 'skill_discovery')).toBe(false)
    expect(initial).not.toHaveBeenCalled()
  })

  test('remote interception requires the implementation and current session metadata', async () => {
    const ctx = context()
    const input = { skill: '_canonical_demo' }
    process.env.USER_TYPE = 'ant'
    expect(await SkillTool.validateInput?.({ skill: 'offline-review' }, ctx)).toEqual({ result: true })
    if (!available) {
      expect(await SkillTool.validateInput?.(input, ctx)).toMatchObject({ result: false, errorCode: 2 })
      return
    }
    let discovered = false
    const lookup = mock(() => discovered ? { url: 'gs://fixture' } : undefined)
    mock.module('./remoteSkillState.js', () => ({
      stripCanonicalPrefix: (name: string) => name === input.skill ? 'demo' : null,
      getDiscoveredRemoteSkill: lookup,
    }))
    // A partial remote installation must leave local resolution in charge,
    // even for a canonical name. Do not consult session state in this case.
    mock.module('./remoteSkillLoader.js', () => ({ loadRemoteSkill: undefined }))
    mock.module('./telemetry.js', () => ({ logRemoteSkillLoaded() {} }))
    expect(await SkillTool.validateInput?.(input, ctx)).toMatchObject({ result: false, errorCode: 2 })
    mock.module('./remoteSkillLoader.js', () => ({
      loadRemoteSkill: async () => ({
        skillPath: join(process.cwd(), 'SKILL.md'), content: 'REMOTE_MARKER',
        cacheHit: true, latencyMs: 0, fileCount: 1, totalBytes: 13, fetchMethod: 'cache',
      }),
    }))
    mock.module('./telemetry.js', () => ({ logRemoteSkillLoaded: undefined }))
    expect(await SkillTool.validateInput?.(input, ctx)).toMatchObject({ result: false, errorCode: 2 })
    expect(lookup).not.toHaveBeenCalled()
    mock.module('./telemetry.js', () => ({ logRemoteSkillLoaded() {} }))
    expect(await SkillTool.validateInput?.(input, ctx)).toMatchObject({ result: false, errorCode: 6 })
    expect((await SkillTool.checkPermissions(input, ctx)).behavior).toBe('deny')
    discovered = true
    expect(await SkillTool.validateInput?.(input, ctx)).toEqual({ result: true })
    expect(lookup).toHaveBeenCalledWith('demo')
    enabled = false
    expect(await SkillTool.validateInput?.(input, ctx)).toMatchObject({ result: false, errorCode: 2 })
    enabled = true
    expect((await SkillTool.checkPermissions(input, ctx)).behavior).toBe('allow')
    const callTool = await loadToolCaller()
    expect(JSON.stringify((await callTool(SkillTool, input, ctx)).newMessages)).toContain('REMOTE_MARKER')
    ctx.setAppState(state => ({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { projectSettings: ['Skill(_canonical_:*)'] },
      },
    }))
    expect(await SkillTool.checkPermissions(input, ctx)).toMatchObject({
      behavior: 'deny', decisionReason: { type: 'rule' },
    })
    discovered = false
    await expect(callTool(SkillTool, input, ctx)).rejects.toThrow('was not discovered')
  })
}

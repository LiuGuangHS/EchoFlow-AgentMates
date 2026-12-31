import { feature } from 'bun:bundle'
import { afterAll, afterEach, beforeAll, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import * as state from '../bootstrap/state.js'
import type { Command } from '../types/command.js'
import type { Message } from '../types/message.js'
import type { Attachment } from './attachments.js'
import { resetSettingsCache } from './settings/settingsCache.js'

const enabled = process.env.ATTACHMENTS_OPTIONAL_BUILD === '1'
const checkSearch = mock(() => true)
const discovery: Attachment = {
  type: 'skill_discovery', signal: 'user_input', source: 'native',
  skills: [{ name: 'local-review', description: 'Review this project' }],
}
const discover = mock(async (_input: string, _messages: Message[]) => [discovery])
if (enabled) {
  if (!feature('HISTORY_SNIP') || !feature('EXPERIMENTAL_SKILL_SEARCH')) {
    throw new Error('Expected the optional attachment build')
  }
  mock.module('../services/skillSearch/featureCheck.js', () => ({ isSkillSearchEnabled: checkSearch }))
  mock.module('../services/skillSearch/prefetch.js', () => ({
    getTurnZeroSkillDiscovery: discover,
    startSkillDiscoveryPrefetch: () => null,
    collectSkillDiscoveryPrefetch: async () => [],
  }))
}

const previous = {
  env: { ...process.env }, cwd: process.cwd(), workingDir: state.getCwdState(),
  originalCwd: state.getOriginalCwd(), root: state.getProjectRoot(),
  active: state.getKairosActive(), date: state.getLastEmittedDate(),
}
let home: string
let project: string

beforeAll(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'optional-attachments-')))
  project = join(home, 'project')
  const env = createSandboxedTestEnvironment(home, {
    PATH: previous.env.PATH ?? '',
    ANTHROPIC_API_KEY: 'offline-attachments-fixture',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ECHOFLOW_LOCAL_SKIP_REMOTE_PREFETCH: '1',
    DISABLE_TELEMETRY: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  for (const name of ['project', 'sibling']) {
    const root = join(home, name)
    const dir = join(root, '.claude', 'skills', 'local-review')
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), [
      '---', 'name: local-review', 'description: Review ' + name + ' files',
      '---', 'PRIVATE_SKILL_BODY',
    ].join('\n'))
  }
  process.chdir(project)
  state.setCwdState(project)
  state.setOriginalCwd(project)
  state.setProjectRoot(project)
  resetSettingsCache()
  // Skill listings run with NODE_ENV=production, as in the CLI after initialization.
  const { enableConfigs } = await import('./config.js')
  enableConfigs()
})

afterEach(async () => {
  process.env.NODE_ENV = 'test'
  delete process.env.CLAUDE_CODE_OVERRIDE_DATE
  state.setKairosActive(previous.active)
  state.setLastEmittedDate(previous.date)
  checkSearch.mockReset().mockReturnValue(true)
  discover.mockClear()
  const { resetSentSkillNames } = await import('./attachments.js')
  resetSentSkillNames()
})

afterAll(async () => {
  if (!home) return
  try {
    const { runCleanupFunctions } = await import('./cleanupRegistry.js')
    await runCleanupFunctions()
  } finally {
    process.chdir(previous.cwd)
    state.setCwdState(previous.workingDir)
    state.setOriginalCwd(previous.originalCwd)
    state.setProjectRoot(previous.root)
    resetSettingsCache()
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, previous.env)
    removeTestSandbox(home, 'optional-attachments')
  }
})

async function turn() {
  const { createToolUseContext } = await import('../../tests/fixtures/toolUseContext.js')
  const { getDefaultAppState } = await import('../state/AppStateStore.js')
  const { SkillTool } = await import('../tools/SkillTool/SkillTool.js')
  const { createUserMessage } = await import('./messages.js')
  const { getAttachmentMessages } = await import('./attachments.js')
  const context = createToolUseContext(getDefaultAppState(), { tools: [SkillTool] })
  const history = [createUserMessage({ content: 'PRIVATE_HISTORY' })]
  const collect = async (input: string | null, skipSkillDiscovery = false) => {
    const messages = await Array.fromAsync(getAttachmentMessages(input, context, null, [
      { mode: 'task-notification', value: 'Queued result', isMeta: true },
    ], history, 'repl_main_thread', { skipSkillDiscovery }))
    return messages.map(m => m.attachment)
  }
  return { history, collect }
}

test('midnight adds one private date reminder without rewriting or exposing the cached history', async () => {
  const { history, collect } = await turn()
  const { normalizeAttachmentForAPI } = await import('./messages.js')
  const original = structuredClone(history)
  state.setKairosActive(true)
  state.setLastEmittedDate(null)
  process.env.CLAUDE_CODE_OVERRIDE_DATE = '2026-12-31'
  expect((await collect(null)).filter(a => a.type === 'date_change')).toEqual([])
  expect(state.getLastEmittedDate()).toBe('2026-12-31')
  process.env.CLAUDE_CODE_OVERRIDE_DATE = '2027-01-01'
  const first = await collect(null)
  const dates = first.filter(a => a.type === 'date_change')
  expect(dates).toEqual([{ type: 'date_change', newDate: '2027-01-01' }])
  const reminder = normalizeAttachmentForAPI(dates[0]!)
  expect(reminder).toMatchObject([{ type: 'user', isMeta: true, message: { content: expect.stringContaining('2027-01-01') } }])
  expect(JSON.stringify(reminder)).not.toContain('PRIVATE_HISTORY')
  expect((await collect(null)).filter(a => a.type === 'date_change')).toEqual([])
  expect(history).toEqual(original)
})

test('history nudges consult pacing only when enabled and carry just the reminder marker', async () => {
  const { history, collect } = await turn()
  const { getContextEfficiencyAttachment } = await import('./attachments.js')
  const { normalizeAttachmentForAPI } = await import('./messages.js')
  const optional = await import('../services/compact/optional.js')
  const original = structuredClone(history)
  expect(getContextEfficiencyAttachment(history)).toEqual([])
  const runtime = mock(() => false)
  const due = mock((_messages: Message[]) => false)
  using snip = spyOn(optional, 'getHistorySnip').mockReturnValue({
    isSnipRuntimeEnabled: runtime, shouldNudgeForSnips: due, SNIP_NUDGE_TEXT: 'Fixture reminder',
    isSnipMarkerMessage: () => false,
    snipCompactIfNeeded: messages => ({ executed: false, messages, tokensFreed: 0 }),
  })
  expect(getContextEfficiencyAttachment(history)).toEqual([])
  expect(due).not.toHaveBeenCalled()
  runtime.mockReturnValue(true)
  expect(getContextEfficiencyAttachment(history)).toEqual([])
  expect(due).toHaveBeenCalledWith(history)
  due.mockReturnValue(true)
  expect(getContextEfficiencyAttachment(history)).toEqual([{ type: 'context_efficiency' }])
  snip.mockClear()
  const markers = (await collect(null)).filter(a => a.type === 'context_efficiency')
  if (feature('HISTORY_SNIP')) {
    expect(markers).toEqual([{ type: 'context_efficiency' }])
    const reminder = normalizeAttachmentForAPI(markers[0]!)
    expect(reminder).toMatchObject([{ type: 'user', isMeta: true, message: { content: expect.stringContaining('Fixture reminder') } }])
    expect(JSON.stringify(reminder)).not.toContain('PRIVATE_HISTORY')

    const failure = new Error('Pacing failed')
    due.mockImplementationOnce(() => { throw failure })
    using errors = spyOn(await import('./log.js'), 'logError')
    const fallback = await collect(null)
    expect(fallback.some(a => a.type === 'context_efficiency')).toBe(false)
    expect(fallback.filter(a => a.type === 'queued_command')).toMatchObject([{ prompt: 'Queued result', isMeta: true }])
    expect(errors.mock.calls).toEqual([[failure]])
  } else {
    expect(markers).toEqual([])
    expect(snip).not.toHaveBeenCalled()
  }
  expect(history).toEqual(original)
})

test('discovery listings retain bundled and MCP skills within the existing size limit', async () => {
  const { getSkillToolCommands } = await import('../commands.js')
  const { filterToBundledAndMcp } = await import('./attachments.js')
  const local = (await getSkillToolCommands(project)).find(c => c.name === 'local-review')
  if (local?.type !== 'prompt') throw new Error('Missing local skill fixture')
  const bundled: Command = { ...local, name: 'bundled', source: 'bundled', loadedFrom: 'bundled' }
  const connected = Array.from({ length: 30 }, (_, index): Command => ({
    ...local, name: 'connected-' + index, source: 'mcp', loadedFrom: 'mcp',
  }))
  const withinLimit = [bundled, ...connected.slice(0, 29)]
  expect(filterToBundledAndMcp([local, ...withinLimit])).toEqual(withinLimit)
  expect(filterToBundledAndMcp([local, bundled, ...connected])).toEqual([bundled])
})

test('ordinary listings use the current project and skill bodies never trigger discovery', async () => {
  const { history, collect } = await turn()
  const { getAgentProfile, setAgentProfile } = await import('./agentProfile.js')
  const { resetSentSkillNames, suppressNextSkillListing } = await import('./attachments.js')
  const profile = getAgentProfile()
  process.env.NODE_ENV = 'production'
  try {
    setAgentProfile('standard')
    const first = await collect('Review this change')
    expect(first.filter(a => a.type === 'skill_discovery')).toEqual(enabled ? [discovery] : [])
    expect(discover).toHaveBeenCalledTimes(enabled ? 1 : 0)
    if (enabled) expect(discover.mock.calls[0]?.slice(0, 2)).toEqual(['Review this change', history])
    const listings = first.filter(a => a.type === 'skill_listing')
    expect(listings.some(a => a.content.includes('Review project files'))).toBe(!enabled)
    expect(JSON.stringify(listings)).not.toContain('Review sibling files')
    expect(JSON.stringify(listings)).not.toContain('PRIVATE_SKILL_BODY')
    discover.mockClear()
    const expansion = await collect('PRIVATE_SKILL_BODY', true)
    expect(expansion.some(a => a.type === 'skill_discovery' || a.type === 'skill_listing')).toBe(false)
    expect(discover).not.toHaveBeenCalled()

    resetSentSkillNames()
    suppressNextSkillListing()
    expect((await collect(null)).some(a => a.type === 'skill_listing')).toBe(false)
    expect((await collect(null)).some(a => a.type === 'skill_listing')).toBe(false)
    resetSentSkillNames()
    setAgentProfile('lean')
    const lean = await collect('Review this change')
    expect(lean.some(a => a.type === 'skill_discovery' || a.type === 'skill_listing')).toBe(false)
    expect(discover).not.toHaveBeenCalled()
  } finally {
    setAgentProfile(profile)
  }
})

if (enabled) {
  test.each([
    ['typed input', 'Review this change'],
    ['a tool continuation', null],
  ] as const)('failed skill search preserves local listings and queued results for %s', async (_kind, input) => {
    const { collect } = await turn()
    const failure = new Error('Optional skill search check failed')
    checkSearch.mockImplementation(() => { throw failure })
    using errors = spyOn(await import('./log.js'), 'logError')
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CODE_OVERRIDE_DATE = '2027-01-01'
    state.setLastEmittedDate('2026-12-31')
    const result = await collect(input)
    expect(result.filter(a => a.type === 'date_change')).toEqual([{ type: 'date_change', newDate: '2027-01-01' }])
    expect(result.filter(a => a.type === 'queued_command')).toMatchObject([{ prompt: 'Queued result', isMeta: true }])
    expect(result.some(a => a.type === 'skill_listing' && a.content.includes('Review project files'))).toBe(true)
    expect(discover).not.toHaveBeenCalled()
    expect(errors.mock.calls).toEqual([[failure]])
    expect(checkSearch).toHaveBeenCalledTimes(1)
  })
} else {
  test('attachment assembly with the optional history and discovery features compiled in', () => {
    const child = Bun.spawnSync([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      '--feature=HISTORY_SNIP', '--feature=EXPERIMENTAL_SKILL_SEARCH',
      'test', '--isolate', '--max-concurrency=1', '--timeout=20000',
      '--preload', join(import.meta.dir, '../../preload.ts'), import.meta.path,
    ], {
      cwd: project, env: { ...process.env, ATTACHMENTS_OPTIONAL_BUILD: '1' }, timeout: 15_000,
    })
    expect(child.exitCode, child.stderr.toString() + child.stdout.toString()).toBe(0)
  }, 20_000)
}

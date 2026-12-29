import { afterAll, beforeAll, expect, expectTypeOf, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import type { FileSuggestionCommandInput } from './fileSuggestion.js'
import type { StatusLineCommandInput } from './statusLine.js'

test('command inputs require their own fields and the shared hook context', () => {
  expectTypeOf<FileSuggestionCommandInput['query']>().toEqualTypeOf<string>()
  expectTypeOf<Omit<FileSuggestionCommandInput, 'query'>>().not.toExtend<FileSuggestionCommandInput>()
  expectTypeOf<Omit<FileSuggestionCommandInput, 'cwd'>>().not.toExtend<FileSuggestionCommandInput>()
  expectTypeOf<Omit<StatusLineCommandInput, 'transcript_path'>>().not.toExtend<StatusLineCommandInput>()
  expectTypeOf<Omit<StatusLineCommandInput, 'context_window'>>().not.toExtend<StatusLineCommandInput>()
  expectTypeOf<StatusLineCommandInput>().not.toExtend<FileSuggestionCommandInput>()
})

test('status context and optional windows retain the command wire format', () => {
  type Context = StatusLineCommandInput['context_window']
  type RateLimits = NonNullable<StatusLineCommandInput['rate_limits']>
  expectTypeOf<Context['used_percentage']>().toEqualTypeOf<number | null>()
  expectTypeOf<Context['remaining_percentage']>().toEqualTypeOf<number | null>()
  expectTypeOf<NonNullable<RateLimits['five_hour']>>().toEqualTypeOf<{
    used_percentage: number
    resets_at: number
  }>()
  expectTypeOf<RateLimits['seven_day']>().toEqualTypeOf<RateLimits['five_hour']>()
  expectTypeOf<NonNullable<StatusLineCommandInput['vim']>['mode']>().toEqualTypeOf<'INSERT' | 'NORMAL'>()
})

const originalEnv = { ...process.env }
const originalCwd = process.cwd()
let sandbox: string
let restoreSettings: () => void

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'command-inputs-'))
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, createSandboxedTestEnvironment(sandbox, {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }, originalEnv))
  const state = await import('../bootstrap/state.js')
  const { resetSettingsCache } = await import('../utils/settings/settingsCache.js')
  const previousFlags = state.getFlagSettingsInline()
  const previousInteractive = state.getIsInteractive()
  const previousAgent = state.getMainThreadAgentType()
  const cwd = state.getCwdState()
  const project = state.getProjectRoot()
  const original = state.getOriginalCwd()
  restoreSettings = () => {
    state.setFlagSettingsInline(previousFlags)
    state.setIsInteractive(previousInteractive)
    state.setMainThreadAgentType(previousAgent)
    state.setCwdState(cwd)
    state.setProjectRoot(project)
    state.setOriginalCwd(original)
    resetSettingsCache()
  }
  process.chdir(sandbox)
  state.setCwdState(sandbox)
  state.setProjectRoot(sandbox)
  state.setOriginalCwd(sandbox)
  state.setIsInteractive(false)
  state.setMainThreadAgentType('fixture-agent')
  // Echo the actual JSON received on stdin through both command runners.
  const command = 'bun --no-env-file -e "process.stdout.write(await Bun.stdin.text())"'
  state.setFlagSettingsInline({
    statusLine: { type: 'command', command },
    fileSuggestion: { type: 'command', command },
  })
  resetSettingsCache()
})

afterAll(async () => {
  restoreSettings?.()
  process.chdir(originalCwd)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  await rm(sandbox, { recursive: true, force: true })
})

test('the @ picker sends the literal partial path with the active hook context', async () => {
  const { generateFileSuggestions } = await import('../hooks/fileSuggestions.js')
  const { createBaseHookInput } = await import('../utils/hooks.js')
  const query = 'src/文 件/"draft"'
  const suggestions = await generateFileSuggestions(query)
  expect(suggestions).toHaveLength(1)
  const [suggestion] = suggestions
  if (!suggestion) throw new Error('Missing command response')
  const input: unknown = JSON.parse(suggestion.displayText)
  const { session_id, transcript_path } = createBaseHookInput()
  expect(input).toEqual({ session_id, transcript_path, cwd: sandbox, agent_type: 'fixture-agent', query })
})

test('the status command receives null initial usage, independent quotas and optional worktree branches', async () => {
  const { createBaseHookInput, executeStatusLineCommand } = await import('../utils/hooks.js')
  const { getCurrentUsage, tokenCountWithEstimation } = await import('../utils/tokens.js')
  const { calculateCurrentContextTokenTotal } = await import('../utils/context.js')
  const { calculateContextPercentagesFromTokens } = await import('../utils/contextBudget.js')
  const usage = getCurrentUsage([])
  const tokens = calculateCurrentContextTokenTotal(tokenCountWithEstimation([]), usage, 200_000)
  const percentages = calculateContextPercentagesFromTokens(tokens, 200_000)
  const input: StatusLineCommandInput = {
    ...createBaseHookInput(),
    model: { id: 'fixture', display_name: 'Fixture' },
    workspace: { current_dir: sandbox, project_dir: sandbox, added_dirs: [] },
    version: '1.0.0',
    output_style: { name: 'default' },
    cost: {
      total_cost_usd: 0, total_duration_ms: 0, total_api_duration_ms: 0,
      total_lines_added: 0, total_lines_removed: 0,
    },
    context_window: {
      total_input_tokens: 0,
      total_output_tokens: 0,
      context_window_size: 200_000,
      current_usage: usage,
      used_percentage: percentages.used,
      remaining_percentage: percentages.remaining,
    },
    exceeds_200k_tokens: false,
    agent: { name: 'fixture-agent' },
    rate_limits: { seven_day: { used_percentage: 42, resets_at: 1_800_000_000 } },
    worktree: { name: 'fixture', path: sandbox, original_cwd: sandbox },
  }
  const output = await executeStatusLineCommand(input)
  if (!output) throw new Error('Missing status line response')
  const received: unknown = JSON.parse(output)
  expect(received).toMatchObject({
    session_id: input.session_id,
    transcript_path: input.transcript_path,
    cwd: sandbox,
    agent_type: 'fixture-agent',
    agent: { name: 'fixture-agent' },
    context_window: { current_usage: null, used_percentage: 0, remaining_percentage: 100 },
    rate_limits: { seven_day: { used_percentage: 42, resets_at: 1_800_000_000 } },
    worktree: input.worktree,
  })
  expect(received).not.toHaveProperty('rate_limits.five_hour')
  expect(received).not.toHaveProperty('worktree.branch')
})

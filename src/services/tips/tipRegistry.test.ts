import { afterEach, beforeEach, expect, expectTypeOf, mock, spyOn, test } from 'bun:test'
import passes from '../../commands/passes/index.js'
import * as auth from '../../utils/auth.js'
import * as config from '../../utils/config.js'
import * as sessions from '../../utils/concurrentSessions.js'
import * as effort from '../../utils/effort.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import * as git from '../../utils/git.js'
import * as ide from '../../utils/ide.js'
import * as model from '../../utils/model/model.js'
import * as platform from '../../utils/platform.js'
import * as marketplace from '../../utils/plugins/marketplaceManager.js'
import * as storage from '../../utils/sessionStorage.js'
import * as settings from '../../utils/settings/settings.js'
import * as flags from '../analytics/growthbook.js'
import * as referral from '../api/referral.js'
import * as history from './tipHistory.js'
import { getRelevantTips } from './tipRegistry.js'
import { getTipToShowOnSpinner } from './tipScheduler.js'
import type { Tip, TipContext } from './types.js'

beforeEach(() => {
  spyOn(config, 'getGlobalConfig').mockReturnValue({ ...config.DEFAULT_GLOBAL_CONFIG, numStartups: 1 })
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue({})
  spyOn(settings, 'getSettingsForSource').mockReturnValue({})
  spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE').mockImplementation((_, fallback) => fallback)
  spyOn(history, 'getSessionsSinceLastShown').mockReturnValue(100)
  spyOn(git, 'getWorktreeCount').mockResolvedValue(1)
  spyOn(sessions, 'countConcurrentSessions').mockResolvedValue(2)
  spyOn(storage, 'getCurrentSessionAgentColor').mockReturnValue(undefined)
  spyOn(ide, 'isSupportedTerminal').mockReturnValue(false)
  spyOn(ide, 'isSupportedVSCodeTerminal').mockReturnValue(false)
  spyOn(ide, 'getSortedIdeLockfiles').mockResolvedValue([])
  spyOn(ide, 'detectRunningIDEsCached').mockResolvedValue(['vscode'])
  spyOn(marketplace, 'loadKnownMarketplacesConfigSafe').mockResolvedValue({})
  spyOn(platform, 'getPlatform').mockReturnValue('macos')
  spyOn(auth, 'is1PApiCustomer').mockReturnValue(true)
  spyOn(model, 'getMainLoopModel').mockReturnValue('offline-model')
  spyOn(model, 'getUserSpecifiedModelSetting').mockReturnValue(undefined)
  spyOn(effort, 'modelSupportsEffort').mockReturnValue(true)
  spyOn(effort, 'getEffortEnvOverride').mockReturnValue(undefined)
  spyOn(referral, 'checkCachedPassesEligibility').mockReturnValue({ eligible: true, hasCache: true, needsRefresh: false })
  spyOn(referral, 'getCachedReferrerReward').mockReturnValue(null)
})

afterEach(() => mock.restore())

async function visibleTips() {
  const tips = await getRelevantTips()
  const messages = new Map<string, string>()
  for (const tip of tips) {
    messages.set(tip.id, Bun.stripANSI(await tip.content({ theme: 'dark' })))
  }
  return messages
}

test('shows actionable onboarding tips and replaces them as the user gains experience', async () => {
  const tips = await visibleTips()
  expect(tips.get('new-user-warmup')).toBe('Start with small features or bug fixes, tell EchoFlow AgentMates to propose a plan, and verify its suggested edits')
  expect(tips.get('memory-command')).toBe('Use /memory to view and manage EchoFlow AgentMates memory')
  expect(tips.get('prompt-queue')).toBe('Hit Enter to queue up additional messages while EchoFlow AgentMates is working.')
  expect(tips.get('enter-to-steer-in-relatime')).toBe('Send messages while EchoFlow AgentMates works to steer it in real time')
  expect(tips.get('todo-list')).toBe('Ask EchoFlow AgentMates to create a todo list when working on complex tasks to track progress and remain on track')
  expect(tips.get('ide-upsell-external-terminal')).toBe('Connect EchoFlow AgentMates to your IDE · /ide')
  expect(tips.get('color-when-multi-clauding')).toBe('Running multiple EchoFlow AgentMates sessions? Use /color and /rename to tell them apart at a glance.')
  expect(tips.get('paste-images-mac')).toBe('Paste images into EchoFlow AgentMates using control+v (not cmd+v!)')
  expect(tips.has('git-worktrees')).toBe(false)

  spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG, numStartups: 51, promptQueueUseCount: 4, memoryUsageCount: 1,
  })
  spyOn(sessions, 'countConcurrentSessions').mockResolvedValue(1)
  spyOn(ide, 'getSortedIdeLockfiles').mockResolvedValue(['connected.lock'])
  spyOn(platform, 'getPlatform').mockReturnValue('linux')
  const experienced = await visibleTips()
  expect(experienced.get('git-worktrees')).toBe('Use git worktrees to run multiple EchoFlow AgentMates sessions in parallel.')
  for (const id of ['new-user-warmup', 'memory-command', 'prompt-queue', 'paste-images-mac',
    'ide-upsell-external-terminal', 'color-when-multi-clauding']) {
    expect(experienced.has(id)).toBe(false)
  }
})

test('each tip returns at its own cooldown and a failed worktree probe leaves unrelated suggestions visible', async () => {
  spyOn(config, 'getGlobalConfig').mockReturnValue({ ...config.DEFAULT_GLOBAL_CONFIG, numStartups: 51 })
  const age = spyOn(history, 'getSessionsSinceLastShown').mockReturnValue(4)
  const recent = await visibleTips()
  expect(recent.get('ide-upsell-external-terminal')).toBe('Connect EchoFlow AgentMates to your IDE · /ide')
  expect(recent.has('prompt-queue')).toBe(false)
  age.mockReturnValue(5)
  expect((await visibleTips()).get('prompt-queue')).toBe('Hit Enter to queue up additional messages while EchoFlow AgentMates is working.')
  age.mockReturnValue(10)
  spyOn(git, 'getWorktreeCount').mockRejectedValue(new Error('Repository unavailable'))
  const fallback = await visibleTips()
  expect(fallback.has('git-worktrees')).toBe(false)
  expect(fallback.get('paste-images-mac')).toBe('Paste images into EchoFlow AgentMates using control+v (not cmd+v!)')
})

test('keeps the referral command and spinner consistent with cached rewards and eligibility', async () => {
  expect(passes.isHidden).toBe(false)
  expect(passes.description).toBe('Share a free week of EchoFlow AgentMates with friends')
  expect((await visibleTips()).get('guest-passes')).toBe('You have free guest passes to share · /passes')
  spyOn(referral, 'getCachedReferrerReward').mockReturnValue({ amount_minor_units: 1250, currency: 'USD' })
  expect(passes.description).toBe('Share a free week of EchoFlow AgentMates with friends and earn extra usage')
  expect((await visibleTips()).get('guest-passes')).toBe('Share EchoFlow AgentMates and earn $12.50 of extra usage · /passes')
  spyOn(referral, 'checkCachedPassesEligibility').mockReturnValue({ eligible: false, hasCache: true, needsRefresh: false })
  expect(passes.isHidden).toBe(true)
  expect((await visibleTips()).has('guest-passes')).toBe(false)
})

test('effort and subagent suggestions honor the experiment and policy settings', async () => {
  const feature = spyOn(flags, 'getFeatureValue_CACHED_MAY_BE_STALE')
  let variant: 'copy_a' | 'copy_b' | 'off' = 'copy_b'
  feature.mockImplementation(<T>(key: string, fallback: T) =>
    key === 'tengu_tern_alloy' || key === 'tengu_tide_elm' ? variant as T : fallback)
  const tips = await visibleTips()
  expect(tips.get('effort-high-nudge')).toBe('Use /effort high for better one-shot answers. The model thinks it through first.')
  expect(tips.get('subagent-fanout-nudge')).toBe('For big tasks, tell EchoFlow AgentMates to use subagents. They work in parallel and keep your main thread clean.')
  variant = 'copy_a'
  expect((await visibleTips()).get('effort-high-nudge')).toBe('Working on something tricky? /effort high gives better first answers')
  spyOn(settings, 'getSettingsForSource').mockReturnValue({ effortLevel: 'high' })
  const managed = await visibleTips()
  expect(managed.get('subagent-fanout-nudge')).toBe('Say "fan out subagents" and EchoFlow AgentMates sends a team. Each one digs deep so nothing gets missed.')
  expect(managed.has('effort-high-nudge')).toBe(false)
  variant = 'off'
  expect((await visibleTips()).has('subagent-fanout-nudge')).toBe(false)
})

test('exclusive custom tips bypass built-ins while an empty override falls back to default tips', async () => {
  const initial = spyOn(settings, 'getInitialSettings')
  initial.mockReturnValue({ spinnerTipsOverride: { excludeDefault: true, tips: ['Keep changes small'] } })
  const tips = await getRelevantTips()
  expect(tips.map(tip => tip.id)).toEqual(['custom-tip-0'])
  expect(await tips[0]!.content({ theme: 'dark' })).toBe('Keep changes small')
  initial.mockReturnValue({ spinnerTipsOverride: { excludeDefault: true, tips: [] } })
  expect((await visibleTips()).get('memory-command')).toBe('Use /memory to view and manage EchoFlow AgentMates memory')
})

test('the spinner picks the least recently shown tip and renders it with just a theme', async () => {
  spyOn(settings, 'getInitialSettings').mockReturnValue({
    spinnerTipsOverride: { excludeDefault: true, tips: ['First', 'Second'] },
  })
  spyOn(history, 'getSessionsSinceLastShown').mockImplementation(id =>
    id === 'custom-tip-1' ? 5 : 1,
  )
  const context: TipContext = {
    theme: 'dark-ansi',
    readFileState: createFileStateCacheWithSizeLimit(),
    bashTools: new Set(['vercel']),
  }
  const tip = await getTipToShowOnSpinner(context)
  if (!tip) throw new Error('Expected a custom spinner tip')
  expect(tip.id).toBe('custom-tip-1')
  expect(await tip.isRelevant()).toBe(true)
  expect(await tip.content({ theme: context.theme })).toBe('Second')
  expectTypeOf<{ theme: 'auto' }>().not.toExtend<TipContext>()
  expectTypeOf<Tip['content']>().returns.toEqualTypeOf<Promise<string>>()
  expectTypeOf<Tip['isRelevant']>().returns.toEqualTypeOf<Promise<boolean>>()
})

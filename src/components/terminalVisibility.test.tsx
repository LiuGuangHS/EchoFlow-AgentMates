import '../../preload.ts'
import { feature } from 'bun:bundle'
import { afterAll, beforeAll, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import { call as openConfig } from '../commands/config/config.js'
import { Text } from '../ink.js'
import { TerminalSizeContext } from '../ink/components/TerminalSizeContext.js'
import { renderToScreen } from '../ink/render-to-screen.js'
import { cellAtIndex } from '../ink/screen.js'
import { TerminalWriteProvider } from '../ink/useTerminalNotification.js'
import * as onboarding from '../projectOnboardingState.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import { createTaskStateBase } from '../Task.js'
import type { InProcessTeammateTaskState } from '../tasks/InProcessTeammateTask/types.js'
import type { LocalAgentTaskState } from '../tasks/LocalAgentTask/LocalAgentTask.js'
import * as memory from '../utils/claudemd.js'
import * as config from '../utils/config.js'
import * as logo from '../utils/logoV2Utils.js'
import { createStopHookSummaryMessage } from '../utils/messages.js'
import { PRODUCT_NAME } from '../utils/productIdentity.generated.js'
import * as releases from '../utils/releaseNotes.js'
import { SandboxManager } from '../utils/sandbox/sandbox-adapter.js'
import { createWhatsNewFeed } from './LogoV2/feedConfigs.js'
import { LogoV2 } from './LogoV2/LogoV2.js'
import { AttachmentMessage } from './messages/AttachmentMessage.js'
import { SystemTextMessage } from './messages/SystemTextMessage.js'
import * as status from './Settings/Status.js'
import { shouldHideTasksFooter } from './tasks/taskStatusUtils.js'

const originalEnv = { ...process.env }
let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'terminal-visibility-'))
  const env = createSandboxedTestEnvironment(home)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
})

afterAll(() => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnv)
  rmSync(home, { recursive: true, force: true })
})

function frame(node: React.ReactNode, columns = 120, state = getDefaultAppState()) {
  const { screen } = renderToScreen(
    <TerminalSizeContext.Provider value={{ columns, rows: 48 }}>
      <TerminalWriteProvider value={() => {}}>
        <AppStoreContext.Provider value={createStore(state)}>{node}</AppStoreContext.Provider>
      </TerminalWriteProvider>
    </TerminalSizeContext.Provider>,
    columns,
  )
  return Array.from({ length: screen.height * columns }, (_, i) => cellAtIndex(screen, i).char)
    .join('').replace(/\s+/g, ' ').trim()
}

test('compact and wide welcome screens keep the sandbox notice and public release notes', () => {
  const note = '2 days ago Added project search'
  using firstRun = spyOn(onboarding, 'shouldShowProjectOnboarding').mockReturnValue(false)
  using release = spyOn(releases, 'checkForReleaseNotesSync').mockReturnValue({ hasReleaseNotes: true, releaseNotes: [note] })
  using notes = spyOn(logo, 'getRecentReleaseNotesSync').mockReturnValue([note])
  using sandbox = spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(true)
  using save = spyOn(config, 'saveGlobalConfig').mockImplementation(() => {})
  expect(createWhatsNewFeed([note]).lines).toEqual([{ text: note }])
  expect(createWhatsNewFeed([]).emptyMessage).toContain(PRODUCT_NAME)
  const compact = frame(<LogoV2 />, 55)
  const wide = frame(<LogoV2 />)
  for (const screen of [compact, wide]) {
    expect(screen).toContain(PRODUCT_NAME)
    expect(screen).toContain('Your bash commands will be sandboxed.')
  }
  expect(compact).not.toContain("What's new")
  expect(wide).toContain("What's new")
  expect(wide).toContain(note)
  expect(wide).toContain('/release-notes for more')
})

test('/config opens the public tabs and keeps the settings around project instructions', async () => {
  using diagnostics = spyOn(status, 'buildDiagnostics').mockResolvedValue([])
  using files = spyOn(memory, 'getMemoryFiles').mockReturnValue(
    Object.assign(Promise.resolve([]), { status: 'fulfilled', value: [] }),
  )
  using settings = spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG, speculationEnabled: true,
  })
  const state = getDefaultAppState()
  const context = createToolUseContext(state)
  const configTab = await openConfig(mock(), {
    ...context,
    options: { ...context.options, theme: 'dark', ideInstallationStatus: null },
    setMessages: mock(),
    onChangeAPIKey: mock(),
  }, '')
  const text = frame(configTab, 120, state)
  expect(text).toContain('Status Config Usage')
  expect(text).not.toContain('Gates')
  expect(text).toContain('Thinking mode')
  expect(text).not.toContain('Speculative execution')
  expect(text).toContain('Rewind code (checkpoints)')
  expect(text).toContain('Project instructions')
})

test('slow successful stop hooks stay hidden while errors, stops and transcript details remain visible', () => {
  const hook = createStopHookSummaryMessage(
    1, [{ command: 'prompt', promptText: 'Review notes', durationMs: 5000 }],
    [], false, undefined, false, 'info',
  )
  const summary = (message: typeof hook, transcript = false) => frame(<>
    <Text>Turn complete</Text>
    <SystemTextMessage message={message} addMargin={false} verbose isTranscriptMode={transcript} />
  </>)
  expect(summary(hook)).toBe('Turn complete')
  expect(summary({ ...hook, totalDurationMs: 9000 })).toBe('Turn complete')
  expect(summary({ ...hook, hookErrors: ['Missing notes'] })).toContain('Stop hook error: Missing notes')
  expect(summary({ ...hook, preventedContinuation: true, stopReason: 'Needs review' })).toContain('Needs review')
  const labeled = { ...hook, hookLabel: 'PreToolUse' }
  expect(summary(labeled)).toEndWith('Ran 1 PreToolUse hook')
  expect(summary(labeled, true)).toEndWith('prompt: Review notes')
})

test('task status displays stopped work and skill discovery follows its display flag', () => {
  const text = frame(<>
    <AttachmentMessage addMargin={false} verbose attachment={{
      type: 'task_status', taskType: 'local_agent', taskId: 'review', status: 'killed',
      description: 'Review notes', deltaSummary: null,
    }} />
    <AttachmentMessage addMargin={false} verbose attachment={{
      type: 'skill_discovery', source: 'native', signal: 'manual',
      skills: [{ name: 'review-notes', description: 'Review notes', shortId: 'r1' }],
    }} />
  </>)
  expect(text).toContain('Task "Review notes" stopped')
  if (feature('EXPERIMENTAL_SKILL_SEARCH')) {
    expect(text).toContain('1 relevant skill: review-notes [r1]')
  } else {
    expect(text).not.toContain('review-notes')
  }
  expect(text).not.toContain('/skill-feedback')
})

test('the spinner tree hides the footer only for teammates without another background task', () => {
  const teammate: InProcessTeammateTaskState = {
    ...createTaskStateBase('reader', 'in_process_teammate', 'Read notes'),
    type: 'in_process_teammate', status: 'running', prompt: 'Read notes',
    identity: {
      agentId: 'reader@review', agentName: 'reader', teamName: 'review',
      parentSessionId: 'leader', planModeRequired: false,
    },
    awaitingPlanApproval: false, permissionMode: 'default', pendingUserMessages: [],
    isIdle: false, shutdownRequested: false, lastReportedToolCount: 0, lastReportedTokenCount: 0,
  }
  const agent: LocalAgentTaskState = {
    ...createTaskStateBase('worker', 'local_agent', 'Check notes'),
    type: 'local_agent', status: 'running', agentId: 'worker', agentType: 'reviewer',
    prompt: 'Check notes', retrieved: false, lastReportedToolCount: 0,
    lastReportedTokenCount: 0, isBackgrounded: true, pendingMessages: [],
    retain: false, diskLoaded: false,
  }
  expect(shouldHideTasksFooter({}, true)).toBe(false)
  expect(shouldHideTasksFooter({ teammate }, false)).toBe(false)
  expect(shouldHideTasksFooter({ teammate }, true)).toBe(true)
  expect(shouldHideTasksFooter({ teammate, agent }, true)).toBe(false)
  expect(shouldHideTasksFooter({ teammate, agent: { ...agent, isBackgrounded: false } }, true)).toBe(true)
})

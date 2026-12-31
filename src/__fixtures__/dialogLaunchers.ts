import { mock, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { useEffect } from 'react'
import { cursorForward } from '../ink/termio/csi.js'
import type { CustomAgentDefinition } from '../tools/AgentTool/loadAgentsDir.js'
import * as preconnect from '../utils/apiPreconnect.js'
import * as keychain from '../utils/secureStorage/keychainPrefetch.js'
import * as mdm from '../utils/settings/mdm/rawRead.js'

// Preload only in the sandboxed CLI child. Stop at the REPL handoff.
const action = process.env.DIALOG_LAUNCHER_FIXTURE
assert.ok(action)
const events: string[] = []
let repl: { pending: string; prompt: unknown } | undefined
spyOn(preconnect, 'preconnectAnthropicApi').mockImplementation(() => {})
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'))
process.prependListener('unhandledRejection', error => {
  writeSync(2, String(error))
  process.exit(1)
})
process.once('exit', () => {
  writeSync(2, JSON.stringify({ ...repl, requests: network.mock.calls.length, events }))
})

Object.defineProperty(process.stdout, 'isTTY', { value: true })
const state = await import('../bootstrap/state.js')
const config = await import('../utils/config.js')
if (process.env.DIALOG_FIRST_RUN === '1') {
  assert.ok(!config.getGlobalConfig().hasCompletedOnboarding)
  assert.equal(state.getSessionTrustAccepted(), false)
  const input = Object.assign(new PassThrough(), {
    isTTY: true, isRaw: false,
    setRawMode(enabled: boolean) { this.isRaw = enabled },
  })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 120, rows: 40 })
  Object.defineProperty(process, 'stdin', { value: input })
  const helpers = await import('../interactiveHelpers.js')
  const getRenderContext = helpers.getRenderContext
  spyOn(helpers, 'getRenderContext').mockImplementation(exitOnCtrlC => {
    const context = getRenderContext(exitOnCtrlC)
    context.renderOptions.stdin = input
    context.renderOptions.stdout = output
    return context
  })
  // Drive the real onboarding and trust dialogs only when each screen appears.
  const screens = ['Dark mode', 'AI can make mistakes', 'Yes, I trust this folder']
  output.on('data', chunk => {
    const frame = Bun.stripANSI(chunk.toString().replaceAll(cursorForward(), ' ')).replace(/\s+/g, ' ')
    writeSync(1, frame.trim() + '\n')
    const screen = screens[0]
    if (screen && frame.includes(screen)) {
      events.push(screen)
      screens.shift()
      setImmediate(() => input.write('\r'))
    }
  })
  process.once('exit', () => {
    input.destroy()
    output.destroy()
  })
} else {
  state.setSessionTrustAccepted(true)
  config.saveGlobalConfig(current => ({ ...current, hasCompletedOnboarding: true }))
}

const original = { snapshotTimestamp: '2026-12-28T10:00:00Z' }
const replacement = { ...original }
const agent: CustomAgentDefinition = {
  agentType: 'fixture', source: 'userSettings', memory: 'user', pendingSnapshotUpdate: original,
  whenToUse: 'test', rawSystemPrompt: 'test', getSystemPrompt: () => 'test',
}
spyOn(await import('../tools/AgentTool/loadAgentsDir.js'), 'getAgentDefinitionsWithOverrides')
  .mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
const snapshot = spyOn(await import('../dialogLaunchers.js'), 'launchSnapshotUpdateDialog')
if (action.startsWith('directory-')) {
  mock.module('../assistant/sessionDiscovery.js', () => ({
    async discoverAssistantSessions() {
      events.push('discover')
      return []
    },
  }))
  mock.module('../commands/assistant/assistant.js', () => ({
    async computeDefaultInstallDir() {
      events.push('directory')
      if (action === 'directory-failure') throw new Error('fixture directory failure')
      return undefined
    },
    NewInstallWizard({ onCancel }: { onCancel(): void }) {
      events.push('wizard')
      useEffect(onCancel, [])
      return null
    },
  }))
  spyOn(await import('../services/oauth/client.js'), 'populateOAuthAccountInfoIfNeeded').mockResolvedValue(false)
  spyOn(await import('../utils/auth.js'), 'checkAndRefreshOAuthTokenIfNeeded').mockImplementation(async () => {
    events.push('refresh')
    return false
  })
} else if (action !== 'shipped') {
  mock.module('../components/agents/SnapshotUpdateDialog.js', () => ({
    ...(action === 'unavailable' && { __stubMissing: true }),
    SnapshotUpdateDialog({ onComplete, onCancel }: {
      onComplete(choice?: 'merge' | 'replace'): void
      onCancel(): void
    }) {
      useEffect(() => {
        events.push('snapshot')
        if (action === 'superseded') agent.pendingSnapshotUpdate = replacement
        if (action === 'cancel') onCancel()
        else if (action === 'invalid-choice') onComplete()
        else onComplete(action === 'superseded' ? 'replace' : 'merge')
      }, [])
      return null
    },
    buildMergePrompt() {
      events.push('build')
      if (action === 'failure') throw new Error('fixture merge failed')
      if (action === 'async-failure') return Promise.reject(new Error('fixture async merge failed'))
      if (action === 'missing-prompt') return undefined
      return 'merge prompt'
    },
  }))
}

spyOn(await import('../replLauncher.js'), 'launchRepl').mockImplementation(async (root, { initialState }, props) => {
  root.unmount()
  assert.ok(config.getGlobalConfig().hasCompletedOnboarding)
  assert.ok(state.getSessionTrustAccepted())
  assert.equal(snapshot.mock.calls.length, 1)
  assert.ok(props.mainThreadAgentDefinition)
  const update = props.mainThreadAgentDefinition.pendingSnapshotUpdate
  const pending = update === original ? 'original' : update === replacement ? 'replacement'
    : update === undefined ? 'cleared' : 'unexpected'
  repl = { pending, prompt: initialState.initialMessage?.message.message.content }
  process.exit(0)
})

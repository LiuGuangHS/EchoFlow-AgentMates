import '../../../preload.ts'
import { expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import React from 'react'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import * as clipboard from '../../ink/termio/osc.js'
import { DEFAULT_BINDINGS } from '../../keybindings/defaultBindings.js'
import { KeybindingSetup } from '../../keybindings/KeybindingProviderSetup.js'
import * as bindings from '../../keybindings/loadUserBindings.js'
import { parseBindings } from '../../keybindings/parser.js'
import { ResumeConversation } from '../../screens/ResumeConversation.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import type { LogOption } from '../../types/logs.js'
import * as recovery from '../../utils/conversationRecovery.js'
import * as worktrees from '../../utils/getWorktreePaths.js'
import * as git from '../../utils/git.js'
import * as sessions from '../../utils/sessionStorage.js'
import { call } from './resume.js'

function log(firstPrompt: string, projectPath: string): LogOption {
  const now = new Date()
  return {
    date: now.toISOString(), created: now, modified: now, value: 0, firstPrompt,
    messages: [], messageCount: 2, isSidechain: false, sessionId: crypto.randomUUID(), projectPath,
  }
}

for (const entry of ['/resume', 'startup']) {
  test(`${entry} copies a cross-project command without restoring the session locally`, async () => {
    const local = log('Local fixture', process.cwd())
    const other = log('Other fixture', '/other project')
    const command = `cd '/other project' && claude --resume ${other.sessionId}`
    using defaults = spyOn(bindings, 'loadKeybindingsSyncWithWarnings').mockReturnValue({
      bindings: parseBindings(DEFAULT_BINDINGS), warnings: [],
    })
    using watcher = spyOn(bindings, 'initializeKeybindingWatcher').mockResolvedValue(undefined)
    using branch = spyOn(git, 'getBranch').mockResolvedValue('main')
    using paths = spyOn(worktrees, 'getWorktreePaths').mockResolvedValue([])
    using here = spyOn(sessions, 'loadSameRepoMessageLogs').mockResolvedValue([local])
    using all = spyOn(sessions, 'loadAllProjectsMessageLogs').mockResolvedValue([other])
    using herePage = spyOn(sessions, 'loadSameRepoMessageLogsProgressive').mockResolvedValue({
      logs: [local], allStatLogs: [local], nextIndex: 1,
    })
    using allPage = spyOn(sessions, 'loadAllProjectsMessageLogsProgressive').mockResolvedValue({
      logs: [other], allStatLogs: [other], nextIndex: 1,
    })
    using copy = spyOn(clipboard, 'setClipboard').mockResolvedValue('')
    using restore = spyOn(recovery, 'loadConversationForResume').mockRejectedValue(new Error('Unexpected restore'))
    // The startup picker schedules process exit after displaying the command.
    using exit = spyOn(process, 'exit').mockImplementation(code => {
      throw new Error(`Unexpected process exit ${code}`)
    })
    const state = getDefaultAppState()
    const context = createToolUseContext(state)
    const resume = mock(async () => {})
    const done = mock<LocalJSXCommandOnDone>()
    const picker = entry === '/resume'
      ? await call(done, {
          ...context, resume, setMessages: mock(), onChangeAPIKey: mock(),
          options: { ...context.options, theme: 'dark', ideInstallationStatus: null },
        }, '')
      : <ResumeConversation commands={[]} initialTools={[]} worktreePaths={[]} debug={false}
          thinkingConfig={context.options.thinkingConfig} />
    const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
    const stdout = Object.assign(new PassThrough(), { columns: 132, rows: 38, isTTY: false })
    let frame = ''
    stdout.setEncoding('utf8')
    stdout.on('data', (chunk: string) => { frame = Bun.stripANSI(chunk) })
    const view = renderSync(
      <AppStoreContext.Provider value={createStore(state)}>
        <KeybindingSetup>{picker}</KeybindingSetup>
      </AppStoreContext.Provider>,
      { stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false },
    )
    async function waitForFrame(label: string) {
      const deadline = Date.now() + 1500
      while (!frame.includes(label) && Date.now() < deadline) await Bun.sleep(5)
      expect(frame).toContain(label)
      reconciler.flushPassiveEffects()
    }
    try {
      await waitForFrame(local.firstPrompt)
      stdin.write('\x01')
      await waitForFrame(other.firstPrompt)
      stdin.write('\r')
      if (entry === '/resume') {
        const deadline = Date.now() + 1000
        while (!done.mock.calls.length && Date.now() < deadline) await Bun.sleep(5)
        expect(done).toHaveBeenCalledWith(expect.stringContaining(command), { display: 'user' })
      } else {
        await waitForFrame(command)
      }
      expect(copy.mock.calls).toEqual([[command]])
      expect(resume).not.toHaveBeenCalled()
      expect(restore).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      reconciler.flushPassiveEffects()
      stdin.destroy()
      stdout.destroy()
    }
  })
}

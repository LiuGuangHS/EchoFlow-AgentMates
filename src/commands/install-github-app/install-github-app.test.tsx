import '../../../preload.ts'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import * as execa from 'execa'
import React from 'react'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import * as analytics from '../../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as auth from '../../utils/auth.js'
import * as browser from '../../utils/browser.js'
import * as config from '../../utils/config.js'
import * as exec from '../../utils/execFileNoThrow.js'
import * as git from '../../utils/git.js'
import * as settings from '../../utils/settings/settings.js'
import { call } from './install-github-app.js'

afterEach(() => mock.restore())

test('repository selection waits for a valid repository before checking it with gh', async () => {
  const noop = () => {}
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(config, 'getGlobalConfig').mockReturnValue(config.DEFAULT_GLOBAL_CONFIG)
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(settings, 'getSettingsForSource').mockReturnValue({})
  spyOn(auth, 'getAnthropicApiKey').mockReturnValue(null)
  spyOn(auth, 'isAnthropicAuthEnabled').mockReturnValue(false)
  spyOn(execa, 'execa').mockResolvedValue({ exitCode: 0, stdout: '' } as never)
  spyOn(git, 'getGithubRepo').mockResolvedValue(null)
  const open = spyOn(browser, 'openBrowser').mockResolvedValue(true)
  const checks = spyOn(exec, 'execFileNoThrow').mockResolvedValue({ code: 0, stdout: 'true', stderr: '' })

  const input = Object.assign(new PassThrough(), { isTTY: true, ref: noop, unref: noop, setRawMode: noop })
  const output = Object.assign(new PassThrough(), { columns: 120, rows: 32, isTTY: false })
  let frame = ''
  output.setEncoding('utf8')
  output.on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  async function screen(label: string) {
    const deadline = Date.now() + 1500
    while (!frame.includes(label) && Date.now() < deadline) await Bun.sleep(10)
    expect(frame).toContain(label)
    reconciler.flushPassiveEffects()
  }

  let app: ReturnType<typeof renderSync> | undefined
  try {
    const store = createStore(getDefaultAppState())
    app = renderSync(<AppStoreContext.Provider value={store}>{await call(noop)}</AppStoreContext.Provider>, {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: output as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    })
    await screen('Select GitHub repository')
    input.write('\x1b[200~https://github.com/My-Team/\x1b[201~')
    await screen('github.com/My-Team/')
    input.write('\r')
    await screen('Enter a repository as owner/repo')
    expect(checks).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    input.write('\x1b[200~project.v2.git\x1b[201~')
    await screen('My-Team/project.v2.git')
    expect(frame).not.toContain('Enter a repository as owner/repo')
    input.write('\r')
    await screen('Please install the app for repository: My-Team/project.v2')
    expect(checks.mock.calls.map(([, args]) => args[1])).toEqual([
      'repos/My-Team/project.v2',
      'repos/My-Team/project.v2/contents/.github/workflows/claude.yml',
    ])
    expect(open).toHaveBeenCalledTimes(1)
  } finally {
    app?.unmount()
    input.destroy()
    output.destroy()
  }
})

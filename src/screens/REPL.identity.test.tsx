import { expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../scripts/pr/test-environment.js'
import type { Root } from '../ink.js'
import { PRODUCT_NAME } from '../utils/productIdentity.generated.js'

test('local REPL identifies itself once per prompt and keeps relevant installation notices', async () => {
  const home = mkdtempSync(join(tmpdir(), 'repl-identity-'))
  const originalEnv = { ...process.env }
  const originalCwd = process.cwd()
  const globals = globalThis as { MACRO?: unknown }
  const originalMacro = globals.MACRO
  const noop = () => {}
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: noop, ref: noop, unref: noop })
  const stdout = new PassThrough()
  let root: Root | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    process.chdir(home)
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, createSandboxedTestEnvironment(home, {
      PATH: home, ANTHROPIC_API_KEY: 'offline-fixture-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
      CLAUDE_CODE_SIMPLE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', ECHOFLOW_LOCAL_SKIP_REMOTE_PREFETCH: '1',
      DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', ECHOFLOW_SKIP_DOTENV: '1',
    }, originalEnv))
    globals.MACRO ??= { VERSION: '1.0.0-test', BUILD_TIME: '', VERSION_CHANGELOG: '' }
    spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'))
    const ink = await import('../ink.js')
    const { getDefaultAppState, useAppState } = await import('../state/AppState.js')
    const { App } = await import('../components/App.js')
    const config = await import('../utils/config.js')
    const settings = { ...config.getGlobalConfig(), messageIdleNotifThresholdMs: 0 }
    spyOn(config, 'getGlobalConfig').mockReturnValue(settings)
    const title = spyOn(ink, 'useTerminalTitle').mockImplementation(noop)
    const idle = Promise.withResolvers<string>()
    spyOn(await import('../services/notifier.js'), 'sendNotification').mockImplementation(async notice => {
      if (notice.notificationType === 'idle_prompt') idle.resolve(notice.message)
    })
    spyOn(await import('../utils/doctorDiagnostic.js'), 'getCurrentInstallationType').mockResolvedValue('unknown')
    spyOn(await import('../utils/autoUpdater.js'), 'getLatestVersion').mockResolvedValue(null)
    spyOn(await import('../utils/nativeInstaller/index.js'), 'checkInstall').mockResolvedValue([
      { type: 'path', message: 'Local PATH hint', userActionRequired: false },
    ])
    spyOn(await import('../utils/backgroundHousekeeping.js'), 'startBackgroundHousekeeping').mockImplementation(noop)
    spyOn(await import('../bootstrap/state.js'), 'getLastInteractionTime').mockReturnValue(0)

    root = await ink.createRoot({
      stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream, patchConsole: false,
    })
    const { REPL } = await import('./REPL.js')
    const ready = Promise.withResolvers<ReturnType<typeof ink.useStdin>['internal_eventEmitter']>()
    const startup = new Set<string>()
    function Observer() {
      const events = ink.useStdin().internal_eventEmitter
      React.useEffect(() => { ready.resolve(events) }, [events])
      const { current, queue } = useAppState(state => state.notifications)
      for (const notice of [current, ...queue]) {
        if (notice && 'text' in notice) startup.add(notice.text)
      }
      return null
    }

    const onBeforeQuery = mock(async () => false)
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(onBeforeQuery.mock.calls.length
        ? 'No idle notification after submitting the prompt'
        : 'REPL did not submit the prompt')), 10_000)
    })
    root.render(
      <App initialState={getDefaultAppState()} getFpsMetrics={noop}>
        <REPL commands={[]} debug={false} initialTools={[]} strictMcpConfig
          thinkingConfig={{ type: 'disabled' }} onBeforeQuery={onBeforeQuery} />
        <Observer />
      </App>
    )
    const events = await Promise.race([ready.promise, timeout])
    stdin.write('hello\r')
    expect(await Promise.race([idle.promise, timeout])).toBe(`${PRODUCT_NAME} is waiting for your input`)
    expect(onBeforeQuery).toHaveBeenCalledTimes(1)
    expect(title.mock.calls[0]?.[0]).toBe(`✳ ${PRODUCT_NAME}`)
    const write = spyOn(process.stdout, 'write').mockReturnValue(true)
    events.emit('suspend')
    const suspension = write.mock.calls.map(([text]) => text).join('')
    write.mockRestore()
    expect(suspension).toBe(`\n${PRODUCT_NAME} has been suspended. Run \`fg\` to resume.\nNote: ctrl + z now suspends the session, ctrl + _ undoes input.\n`)
    expect([...startup]).toContain('Local PATH hint')
    expect([...startup].join('\n')).not.toMatch(/switched from npm|claude install/i)
  } finally {
    clearTimeout(timer)
    try {
      root?.unmount()
    } finally {
      stdin.destroy()
      stdout.destroy()
      mock.restore()
      if (originalMacro === undefined) delete globals.MACRO
      else globals.MACRO = originalMacro
      process.chdir(originalCwd)
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, originalEnv)
      removeTestSandbox(home, 'repl-identity')
    }
  }
}, 20_000)

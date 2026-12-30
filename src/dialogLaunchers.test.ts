import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { useEffect } from 'react'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../scripts/pr/test-environment.js'
import * as keychain from './utils/secureStorage/keychainPrefetch.js'
import * as mdm from './utils/settings/mdm/rawRead.js'
import { withTimeout } from './utils/sleep.js'

// interactiveHelpers imports main, which starts these reads at module load.
spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
spyOn(mdm, 'startMdmRawRead').mockImplementation(() => {})
const {
  launchAssistantInstallWizard,
  launchAssistantSessionChooser,
  launchSnapshotUpdateDialog,
} = await import('./dialogLaunchers.js')
const { createRoot } = await import('./ink.js')
const input = Object.assign(new PassThrough(), {
  isTTY: true,
  isRaw: false,
  setRawMode(enabled: boolean) { this.isRaw = enabled },
})
const output = new PassThrough()
output.resume()
const root = await createRoot({
  stdin: input, stdout: output, stderr: output, patchConsole: false, exitOnCtrlC: false,
})

afterEach(() => {
  // Bun keeps the first module namespace's export keys when a mock is replaced.
  delete require.cache[require.resolve('./components/agents/SnapshotUpdateDialog.js')]
  delete require.cache[require.resolve('./assistant/AssistantSessionChooser.js')]
  delete require.cache[require.resolve('./commands/assistant/assistant.js')]
})

afterAll(async () => {
  try {
    root.unmount()
    await root.waitUntilExit()
  } finally {
    input.destroy()
    output.destroy()
    mock.restore()
  }
})

type Snapshot = Parameters<typeof launchSnapshotUpdateDialog>[1]
const snapshot: Snapshot = { agentType: 'fixture', scope: 'user', snapshotTimestamp: '2026-12-28T10:00:00Z' }
const sessions = [{ id: 'session_first' }, { id: 'session_second' }]

function unexpectedRender(): never {
  throw new Error('Unexpected dialog')
}

const unavailableDialogs = [
  {
    name: 'Snapshot update dialog',
    launch: () => launchSnapshotUpdateDialog(root, snapshot),
  },
  {
    name: 'Assistant session chooser',
    launch: () => launchAssistantSessionChooser(root, { sessions }),
  },
  {
    name: 'Assistant installation wizard',
    launch: () => launchAssistantInstallWizard(root),
  },
]

test.each(unavailableDialogs)('$name rejects a generated placeholder before rendering', async ({ name, launch }) => {
  using render = spyOn(root, 'render').mockImplementation(unexpectedRender)
  await expect(launch()).rejects.toThrow(name + ' is unavailable in this build.')
  expect(render).not.toHaveBeenCalled()
})

test.each(['component', 'helper', 'placeholder'])('incomplete dialogs stop before side effects: %s', async missing => {
  const computeDefaultInstallDir = mock(async () => 'fixture')
  const buildMergePrompt = mock(() => 'unexpected prompt')
  const marker = missing === 'placeholder' ? { __stubMissing: true } : {}
  const component = missing === 'component' ? undefined : () => null
  mock.module('./components/agents/SnapshotUpdateDialog.js', () => ({
    ...marker,
    SnapshotUpdateDialog: component,
    buildMergePrompt: missing === 'helper' ? undefined : buildMergePrompt,
  }))
  mock.module('./assistant/AssistantSessionChooser.js', () => ({
    ...marker,
    AssistantSessionChooser: missing === 'helper' ? true : component,
  }))
  mock.module('./commands/assistant/assistant.js', () => ({
    ...marker,
    NewInstallWizard: component,
    computeDefaultInstallDir: missing === 'helper' ? undefined : computeDefaultInstallDir,
  }))
  using render = spyOn(root, 'render').mockImplementation(unexpectedRender)
  for (const { name, launch } of unavailableDialogs) {
    await expect(launch()).rejects.toThrow(name + ' is unavailable in this build.')
  }
  expect(render).not.toHaveBeenCalled()
  expect(buildMergePrompt).not.toHaveBeenCalled()
  expect(computeDefaultInstallDir).not.toHaveBeenCalled()
})

test.each([
  { action: 'merge', choice: 'merge', withCallback: true },
  { action: 'merge', choice: 'merge', withCallback: false },
  { action: 'keep', choice: 'keep', withCallback: true },
  { action: 'replace', choice: 'replace', withCallback: true },
  { action: 'cancel', choice: 'keep', withCallback: true },
] as const)('snapshot handles $action with prompt callback $withCallback', async ({ action, choice, withCallback }) => {
  const shown: Snapshot[] = []
  const buildMergePrompt = mock((agent: string, scope: Snapshot['scope']) => agent + '/' + scope)
  const onMergePrompt = mock((_prompt: string) => {})
  mock.module('./components/agents/SnapshotUpdateDialog.js', () => ({
    buildMergePrompt,
    SnapshotUpdateDialog({ onComplete, onCancel, ...props }: Snapshot & {
      onComplete(choice: 'merge' | 'keep' | 'replace'): void
      onCancel(): void
    }) {
      useEffect(() => {
        shown.push(props)
        if (action === 'cancel') onCancel()
        else onComplete(action)
      }, [])
      return null
    },
  }))
  const decision = withCallback
    ? launchSnapshotUpdateDialog(root, snapshot, onMergePrompt)
    : launchSnapshotUpdateDialog(root, snapshot)
  expect(await withTimeout(decision, 2000, 'No snapshot decision')).toBe(choice)
  expect(shown).toEqual([snapshot])
  if (action === 'merge' && withCallback) {
    expect(buildMergePrompt.mock.calls).toEqual([['fixture', 'user']])
    expect(onMergePrompt.mock.calls).toEqual([['fixture/user']])
  } else {
    expect(buildMergePrompt).not.toHaveBeenCalled()
    expect(onMergePrompt).not.toHaveBeenCalled()
  }
})

test('a merge prompt failure rejects the decision before delivering a prompt', async () => {
  const failure = new Error('merge failed')
  const onMergePrompt = mock((_prompt: string) => {})
  mock.module('./components/agents/SnapshotUpdateDialog.js', () => ({
    buildMergePrompt() { throw failure },
    SnapshotUpdateDialog({ onComplete }: { onComplete(choice: 'merge'): void }) {
      useEffect(() => onComplete('merge'), [])
      return null
    },
  }))
  await expect(withTimeout(launchSnapshotUpdateDialog(root, snapshot, onMergePrompt), 2000, 'No snapshot decision'))
    .rejects.toBe(failure)
  expect(onMergePrompt).not.toHaveBeenCalled()
})

// Exercise the CLI's pending-update ownership and the prompt passed to the REPL.
// A new object with the same timestamp is still a different pending update.
test.each([
  { action: 'merge', prompt: 'original', expected: 'merge prompt\n\noriginal', pending: 'cleared' },
  { action: 'merge', prompt: '', expected: 'merge prompt', pending: 'cleared' },
  { action: 'cancel', prompt: 'original', expected: 'original', pending: 'cleared' },
  { action: 'superseded', prompt: 'original', expected: 'original', pending: 'replacement' },
  { action: 'unavailable', prompt: 'original', expected: 'original', pending: 'original' },
  { action: 'failure', prompt: 'original', expected: 'original', pending: 'original' },
])('CLI snapshot $action preserves the right update and prompt "$prompt"', async ({ action, prompt, expected, pending }) => {
  const home = mkdtempSync(join(tmpdir(), 'cli-snapshot-'))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    const preload = join(home, 'snapshot.ts')
    writeFileSync(preload, `
      import { mock, spyOn } from 'bun:test'
      import { writeSync } from 'node:fs'
      import { useEffect } from ${JSON.stringify(require.resolve('react'))}
      const src = ${JSON.stringify(import.meta.dir)}
      const load = path => import(src + '/' + path)
      const action = ${JSON.stringify(action)}
      const original = { snapshotTimestamp: '2026-12-28T10:00:00Z' }
      const replacement = { ...original }
      const agent = {
        agentType: 'fixture', source: 'userSettings', memory: 'user', pendingSnapshotUpdate: original,
        whenToUse: 'test', rawSystemPrompt: 'test', getSystemPrompt: () => 'test',
      }
      Object.defineProperty(process.stdout, 'isTTY', { value: true })
      spyOn(await load('utils/apiPreconnect.ts'), 'preconnectAnthropicApi').mockImplementation(() => {})
      spyOn(await load('utils/secureStorage/keychainPrefetch.ts'), 'startKeychainPrefetch').mockImplementation(() => {})
      spyOn(await load('utils/settings/mdm/rawRead.ts'), 'startMdmRawRead').mockImplementation(() => {})
      const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network disabled'))
      process.prependListener('unhandledRejection', error => {
        writeSync(2, String(error))
        process.exit(1)
      })
      const state = await load('bootstrap/state.ts')
      state.setSessionTrustAccepted(true)
      const { saveGlobalConfig } = await load('utils/config.ts')
      saveGlobalConfig(config => ({ ...config, hasCompletedOnboarding: true }))
      spyOn(await load('tools/AgentTool/loadAgentsDir.ts'), 'getAgentDefinitionsWithOverrides')
        .mockResolvedValue({ activeAgents: [agent], allAgents: [agent] })
      mock.module(src + '/components/agents/SnapshotUpdateDialog.ts', () => ({
        ...(action === 'unavailable' && { __stubMissing: true }),
        SnapshotUpdateDialog({ onComplete, onCancel }) {
          useEffect(() => {
            if (action === 'superseded') agent.pendingSnapshotUpdate = replacement
            if (action === 'cancel') onCancel()
            else onComplete(action === 'superseded' ? 'replace' : 'merge')
          }, [])
          return null
        },
        buildMergePrompt() {
          if (action === 'failure') throw new Error('fixture merge failed')
          return 'merge prompt'
        },
      }))
      spyOn(await load('replLauncher.tsx'), 'launchRepl').mockImplementation(async (root, { initialState }, props) => {
        root.unmount()
        const update = props.mainThreadAgentDefinition.pendingSnapshotUpdate
        const pending = update === original ? 'original' : update === replacement ? 'replacement'
          : update === undefined ? 'cleared' : 'unexpected'
        writeSync(2, JSON.stringify({ pending, prompt: initialState.initialMessage?.message.message.content,
          requests: network.mock.calls.length }))
        process.exit(0)
      })
    `)
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      '--feature=AGENT_MEMORY_SNAPSHOT', '--preload', join(import.meta.dir, '../preload.ts'),
      '--preload', preload, join(import.meta.dir, 'entrypoints/cli.tsx'), '--agent', 'fixture', ...(prompt ? [prompt] : []),
    ], {
      cwd,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!, CI: '1', CLAUDE_CODE_ENTRYPOINT: 'local-agent', CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      }),
      stdin: 'ignore', stdout: 'ignore', stderr: 'pipe', timeout: 15_000,
    })
    const [code, result] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(code, result).toBe(0)
    expect(JSON.parse(result)).toEqual({ pending, prompt: expected, requests: 0 })
  } finally {
    removeTestSandbox(home, 'cli-snapshot')
  }
})

test.each(['select', 'cancel'])('assistant chooser handles %s', async action => {
  const shown: (typeof sessions)[] = []
  mock.module('./assistant/AssistantSessionChooser.js', () => ({
    AssistantSessionChooser(props: {
      sessions: typeof sessions
      onSelect(id: string): void
      onCancel(): void
    }) {
      useEffect(() => {
        shown.push(props.sessions)
        if (action === 'cancel') props.onCancel()
        else props.onSelect(props.sessions[1].id)
      }, [])
      return null
    },
  }))
  const result = await withTimeout(launchAssistantSessionChooser(root, { sessions }), 2000, 'No session decision')
  expect(shown).toEqual([sessions])
  expect(result).toBe(action === 'select' ? 'session_second' : null)
})

test('a default directory failure rejects before mounting the install wizard', async () => {
  using render = spyOn(root, 'render').mockImplementation(unexpectedRender)
  const failure = new Error('directory failed')
  mock.module('./commands/assistant/assistant.js', () => ({
    async computeDefaultInstallDir() { throw failure },
    NewInstallWizard: () => null,
  }))
  await expect(launchAssistantInstallWizard(root)).rejects.toBe(failure)
  expect(render).not.toHaveBeenCalled()
})

test.each(['install', 'cancel', 'error'])('assistant install wizard handles %s', async action => {
  const computeDefaultInstallDir = mock(async () => 'fixture-default')
  const shown: string[] = []
  mock.module('./commands/assistant/assistant.js', () => ({
    computeDefaultInstallDir,
    NewInstallWizard(props: {
      defaultDir: string
      onInstalled(dir: string): void
      onCancel(): void
      onError(message: string): void
    }) {
      useEffect(() => {
        shown.push(props.defaultDir)
        if (action === 'error') props.onError('fixture error')
        else if (action === 'cancel') props.onCancel()
        else props.onInstalled('fixture-selected')
      }, [])
      return null
    },
  }))
  const result = withTimeout(launchAssistantInstallWizard(root), 2000, 'No install decision')
  if (action === 'error') await expect(result).rejects.toThrow('Installation failed: fixture error')
  else expect(await result).toBe(action === 'cancel' ? null : 'fixture-selected')
  expect(computeDefaultInstallDir).toHaveBeenCalledTimes(1)
  expect(shown).toEqual(['fixture-default'])
})

test('the CLI bundles only dialogs enabled by their feature flags', async () => {
  for (const flag of ['', 'AGENT_MEMORY_SNAPSHOT', 'KAIROS']) {
    const result = await Bun.build({
      entrypoints: [join(import.meta.dir, 'main.tsx')],
      target: 'bun',
      minify: { syntax: true },
      features: flag ? [flag] : [],
      plugins: [{
        name: 'only-main-and-dialog-launchers',
        setup(build) {
          build.onResolve({ filter: /.*/ }, ({ importer, path }) => {
            if (!importer || path === './dialogLaunchers.js' || path === 'bun:bundle') return
            return { path, external: true }
          })
        },
      }],
    })
    const code = await result.outputs[0].text()
    expect(code.includes('./components/agents/SnapshotUpdateDialog.js')).toBe(flag === 'AGENT_MEMORY_SNAPSHOT')
    expect(code.includes('./assistant/AssistantSessionChooser.js')).toBe(flag === 'KAIROS')
    expect(code.includes('./commands/assistant/assistant.js')).toBe(flag === 'KAIROS')
  }
})

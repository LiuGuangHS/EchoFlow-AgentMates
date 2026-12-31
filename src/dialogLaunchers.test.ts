import { afterAll, afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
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

function mockMergeDialog(buildMergePrompt: () => string | Promise<string>) {
  mock.module('./components/agents/SnapshotUpdateDialog.js', () => ({
    buildMergePrompt,
    SnapshotUpdateDialog({ onComplete }: { onComplete(choice: 'merge'): void }) {
      useEffect(() => onComplete('merge'), [])
      return null
    },
  }))
}

test.each(['sync', 'async'])('a merge prompt failure rejects the decision before delivering a prompt (%s)', async timing => {
  const failure = new Error('merge failed')
  const onMergePrompt = mock((_prompt: string) => {})
  mockMergeDialog(() => {
    if (timing === 'async') return Promise.reject(failure)
    throw failure
  })
  await expect(withTimeout(launchSnapshotUpdateDialog(root, snapshot, onMergePrompt), 2000, 'No snapshot decision'))
    .rejects.toBe(failure)
  expect(onMergePrompt).not.toHaveBeenCalled()
})

test('an empty merge prompt is rejected before delivery', async () => {
  const onMergePrompt = mock((_prompt: string) => {})
  mockMergeDialog(() => '  ')
  await expect(withTimeout(launchSnapshotUpdateDialog(root, snapshot, onMergePrompt), 2000, 'No snapshot decision'))
    .rejects.toThrow('Invalid snapshot merge prompt.')
  expect(onMergePrompt).not.toHaveBeenCalled()
})

test('the merge decision waits for asynchronous prompt delivery and propagates its error', async () => {
  const failure = new Error('delivery failed')
  const onMergePrompt = mock(async (_prompt: string) => { throw failure })
  mockMergeDialog(async () => ' merge prompt ')
  await expect(withTimeout(launchSnapshotUpdateDialog(root, snapshot, onMergePrompt), 2000, 'No snapshot decision'))
    .rejects.toBe(failure)
  expect(onMergePrompt.mock.calls).toEqual([[' merge prompt ']])
})

async function runDialogCli(action: string, args: string[], firstRun = false) {
  const home = mkdtempSync(join(tmpdir(), 'cli-dialog-'))
  try {
    const cwd = join(home, 'project')
    mkdirSync(cwd)
    const stdout = Bun.file(join(home, 'stdout'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      args[0] === 'assistant' ? '--feature=KAIROS' : '--feature=AGENT_MEMORY_SNAPSHOT',
      '--preload', join(import.meta.dir, '../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/dialogLaunchers.ts'),
      join(import.meta.dir, 'entrypoints/cli.tsx'), ...args,
    ], {
      cwd,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!, CI: '1', CLAUDE_CODE_ENTRYPOINT: 'local-agent', CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
        DIALOG_LAUNCHER_FIXTURE: action, DIALOG_FIRST_RUN: firstRun ? '1' : '0',
      }),
      stdin: 'ignore', stdout, stderr, timeout: 15_000, killSignal: 'SIGKILL',
    })
    const code = await child.exited
    return { code, result: await stderr.text(), screen: await stdout.text() }
  } finally {
    removeTestSandbox(home, 'cli-dialog')
  }
}

// Exercise the CLI's pending-update ownership and the prompt passed to the REPL.
// A new object with the same timestamp is still a different pending update.
const mergeEvents = ['snapshot', 'build']
test.each([
  { action: 'merge', prompt: 'original', expected: 'merge prompt\n\noriginal', pending: 'cleared', events: mergeEvents },
  { action: 'merge', prompt: '', expected: 'merge prompt', pending: 'cleared', events: mergeEvents },
  { action: 'cancel', prompt: 'original', expected: 'original', pending: 'cleared', events: ['snapshot'] },
  { action: 'superseded', prompt: 'original', expected: 'original', pending: 'replacement', events: ['snapshot'] },
  { action: 'unavailable', prompt: 'original', expected: 'original', pending: 'original', events: [] },
  { action: 'failure', prompt: 'original', expected: 'original', pending: 'original', events: mergeEvents },
])('CLI snapshot $action preserves the right update and prompt "$prompt"', async scenario => {
  const { action, prompt, expected, pending, events } = scenario
  const { code, result } = await runDialogCli(action, ['--agent', 'fixture', ...(prompt ? [prompt] : [])])
  expect(code, result).toBe(0)
  expect(JSON.parse(result)).toEqual({ pending, prompt: expected, requests: 0, events })
})

const firstRunScreens = ['Dark mode', 'AI can make mistakes', 'Yes, I trust this folder']

test.each([
  { action: 'shipped', events: [] },
  { action: 'async-failure', events: mergeEvents },
  { action: 'missing-prompt', events: mergeEvents },
  { action: 'invalid-choice', events: ['snapshot'] },
])('first CLI launch keeps the snapshot and original prompt on $action', async ({ action, events }) => {
  const { code, result, screen } = await runDialogCli(action, ['--agent', 'fixture', 'original'], true)
  expect(code, result + screen).toBe(0)
  expect(JSON.parse(result)).toEqual({
    pending: 'original', prompt: 'original', requests: 0, events: [...firstRunScreens, ...events],
  })
})

test.each([
  { action: 'directory-failure', error: 'fixture directory failure' },
  { action: 'directory-missing', error: 'Invalid default installation directory.' },
])('first assistant launch stops before the wizard and OAuth on $action', async ({ action, error }) => {
  const { code, result, screen } = await runDialogCli(action, ['assistant'], true)
  expect(code, result + screen).toBe(1)
  expect(JSON.parse(result)).toEqual({ requests: 0, events: [...firstRunScreens, 'discover', 'directory'] })
  expect(screen).toContain('Assistant installation failed: ' + error)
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

test.each(['sync', 'async'])('a default directory failure rejects before mounting the install wizard (%s)', async timing => {
  using render = spyOn(root, 'render').mockImplementation(unexpectedRender)
  const failure = new Error('directory failed')
  mock.module('./commands/assistant/assistant.js', () => ({
    computeDefaultInstallDir() {
      if (timing === 'async') return Promise.reject(failure)
      throw failure
    },
    NewInstallWizard: () => null,
  }))
  await expect(launchAssistantInstallWizard(root)).rejects.toBe(failure)
  expect(render).not.toHaveBeenCalled()
})

test('a blank default directory is rejected before mounting the install wizard', async () => {
  using render = spyOn(root, 'render').mockImplementation(unexpectedRender)
  mock.module('./commands/assistant/assistant.js', () => ({
    computeDefaultInstallDir: () => '  ',
    NewInstallWizard: () => null,
  }))
  await expect(launchAssistantInstallWizard(root)).rejects.toThrow('Invalid default installation directory.')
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

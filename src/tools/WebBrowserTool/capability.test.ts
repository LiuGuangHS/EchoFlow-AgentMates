import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createSandboxedTestEnvironment, removeTestSandbox } from '../../../scripts/pr/test-environment.js'
import {
  CLAUDE_IN_CHROME_SKILL_HINT,
  CLAUDE_IN_CHROME_SKILL_HINT_WITH_WEBBROWSER,
} from '../../utils/claudeInChrome/prompt.js'
import { hasBrowserInput, hasWebView } from './capability.js'

// Each CLI has its own compiled feature flags, module cache and Ink root.
async function start(scenario: string, ...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'web-browser-'))
  try {
    const result = Bun.file(join(home, 'result'))
    const stderr = Bun.file(join(home, 'stderr'))
    const child = Bun.spawn([
      process.execPath, '--no-env-file', '--no-install', '--feature=TRANSCRIPT_CLASSIFIER',
      ...(scenario === 'default' ? [] : ['--feature=WEB_BROWSER_TOOL']),
      '--preload', join(import.meta.dir, '../../../preload.ts'),
      '--preload', join(import.meta.dir, '__fixtures__/capability.tsx'),
      join(import.meta.dir, '../../entrypoints/cli.tsx'),
      '--no-computer-use', '--strict-mcp-config', '--append-system-prompt', 'original', ...args,
    ], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, {
        PATH: process.env.PATH!,
        WEB_BROWSER_FIXTURE: scenario,
        CLAUDE_CODE_ENTRYPOINT: 'local-agent',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_TELEMETRY: '1',
        CI: '1',
      }),
      stdin: 'ignore', stdout: 'ignore', stderr, timeout: 15_000,
    })
    const code = await child.exited
    const errors = await stderr.text()
    expect(code, errors).toBe(0)
    expect(await result.exists(), errors).toBe(true)
    return await result.json()
  } finally {
    removeTestSandbox(home, 'web-browser')
  }
}

const chrome = 'original\n\n' + CLAUDE_IN_CHROME_SKILL_HINT
const browser = 'original\n\n' + CLAUDE_IN_CHROME_SKILL_HINT_WITH_WEBBROWSER

test('the default build excludes both optional implementations', async () => {
  for (const enabled of [false, true]) {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, '../../tools.ts'), join(import.meta.dir, 'capability.ts')],
      target: 'bun', external: ['*'], minify: { syntax: true },
      features: enabled ? ['WEB_BROWSER_TOOL'] : [],
    })
    const output = (await Promise.all(build.outputs.map(file => file.text()))).join('\n')
    expect(output.includes('./tools/WebBrowserTool/WebBrowserTool.js')).toBe(enabled)
    expect(output.includes('./WebBrowserPanel.js')).toBe(enabled)
  }
})

test.each([
  'default', 'shipped', 'missing', 'marked', 'incomplete', 'disabled', 'no-enable',
  'tool-init', 'wrong-name', 'mcp', 'no-check', 'no-webview', 'webview-error', 'enable-error',
])(
  '%s keeps the Chrome hint and an editable REPL without a built-in browser',
  async scenario => {
    const result = await start(scenario)
    expect(result).toMatchObject({
      prompt: chrome, registered: false, rendered: false, panelLoaded: false, draft: 'new question',
    })
    if (['default', 'no-webview', 'webview-error'].includes(scenario)) expect(result.toolLoaded).toBe(false)
  },
)

test.each(['available', 'memo'])('a permitted built-in is recommended and rendered with %s panel', async scenario => {
  expect(await start(scenario)).toMatchObject({
    prompt: browser, registered: true, rendered: true, draft: 'new question',
  })
})

test.each([
  ['--disallowedTools', 'WebBrowser'],
  ['--tools', 'Read'],
])('%s keeps a same-name MCP tool from activating the hint or panel', async (option, names) => {
  expect(await start('denied', option, names)).toMatchObject({
    prompt: chrome, registered: false, rendered: false, panelLoaded: false, draft: 'new question',
  })
})

test('main agent restrictions reach both the hint and the panel', async () => {
  const agents = JSON.stringify({ reader: { description: 'Read only', prompt: 'Read', tools: ['Read'] } })
  expect(await start('agent', '--agents', agents, '--agent', 'reader')).toMatchObject({
    prompt: chrome, registered: true, panelLoaded: false, rendered: false, draft: 'new question',
  })
})

test('a closed input never initializes the browser UI', async () => {
  expect(await start('no-input')).toMatchObject({
    prompt: chrome, registered: true, panelLoaded: false, draft: 'new question',
  })
})

test('print mode on a TTY skips automatic Chrome setup and panel initialization', async () => {
  expect(await start('print', '--print', 'offline')).toMatchObject({
    prompt: 'original', chromeSetup: 0, registered: true, panelLoaded: false,
  })
})

test.each([
  { scenario: 'chrome-off', args: [], count: 0, prompt: 'original' },
  { scenario: 'chrome-error', args: [], count: 1, prompt: 'original' },
  { scenario: 'explicit', args: ['--chrome'], count: 1, prompt: 'explicit Chrome\n\noriginal' },
  { scenario: 'unsubscribed', args: ['--chrome'], count: 0, prompt: 'original' },
])('Chrome setup and authorization remain independent for $scenario', async ({ scenario, args, count, prompt }) => {
  expect(await start(scenario, ...args)).toMatchObject({
    prompt, chromeSetup: count, registered: true, rendered: true, draft: 'new question',
  })
})

test.each(['missing-panel', 'marked-panel', 'invalid-panel', 'panel-init', 'panel-render', 'panel-effect'])(
  '%s preserves a working tool and the next draft',
  async scenario => {
    expect(await start(scenario)).toMatchObject({
      prompt: browser, registered: true, panelLoaded: true, rendered: false, draft: 'new question',
    })
  },
)

test('runtime and input probes require usable exports without creating a browser', () => {
  expect(hasWebView(undefined)).toBe(false)
  expect(hasWebView({ WebView: undefined })).toBe(false)
  expect(hasWebView({ WebView: {} })).toBe(false)
  expect(hasWebView({ WebView: class { constructor() { throw new Error('Unexpected browser') } } })).toBe(true)
  const stream = new PassThrough()
  try {
    expect(hasBrowserInput(stream)).toBe(false)
    const tty = Object.assign(stream, { isTTY: true })
    expect(hasBrowserInput(tty)).toBe(false)
    expect(hasBrowserInput(Object.assign(tty, { setRawMode() {} }))).toBe(true)
  } finally {
    stream.destroy()
  }
})

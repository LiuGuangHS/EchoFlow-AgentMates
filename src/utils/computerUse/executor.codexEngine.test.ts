/**
 * Integration test for the host CLI executor's Codex semantic `engine` and its
 * alignment with the native daemon's `CommandRouter` command contract.
 *
 * We mock `./helperBridge.js` so every `callHelper(<cmd>, payload)` the engine
 * makes is captured, then drive the engine through BOTH:
 *   - the engine methods directly (payload-key alignment with CommandRouter), and
 *   - the real MCP dispatch (`handleToolCall`) so the tool face ↔ engine ↔
 *     daemon-payload round-trip is exercised end-to-end.
 *
 * These guard the integration boundary the blueprint cares about (§4–§7): the
 * ten semantic tools must reach the daemon with the exact payload keys
 * CommandRouter decodes (pid/bundleId/app, index, click_count, button, value,
 * action, direction, pages, from/to, key, text), and `list_apps` must render the
 * daemon's structured `AppRef[]` into the text block the tool face surfaces.
 */
import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test'
import type {
  AppStateResult,
  AppTarget,
  InstalledApp,
  NativeAppInfo,
  ResolvedAppTarget,
  RunningApp,
  SetValueResult,
} from '../../vendor/computer-use-mcp/executor.js'
import { handleToolCall } from '../../vendor/computer-use-mcp/index.js'
import type { ComputerUseOverrides } from '../../vendor/computer-use-mcp/types.js'
import { CLI_HOST_BUNDLE_ID, getCliComputerUseCapabilities } from './common.js'
import { createCliExecutor, createCodexEngine } from './executor.js'
import * as helperBridge from './helperBridge.js'
import { createComputerUseHostAdapter } from './hostAdapter.js'

const finderIdentity = {
  pid: 1106,
  bundleId: 'com.apple.finder',
  executablePath: '/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder',
  launchTime: 2106,
}

const finder: ResolvedAppTarget = {
  ...finderIdentity,
  displayName: 'Finder',
  path: '/System/Library/CoreServices/Finder.app',
  processIdentity: finderIdentity,
}

// CommandRouter can identify an installed app without a running process.
type TargetReply = ResolvedAppTarget | InstalledApp
type CommandResult =
  | boolean
  | AppStateResult
  | SetValueResult
  | NativeAppInfo[]
  | RunningApp[]
  | { location: number; length: number }
type HelperCall = typeof helperBridge.callHelper<CommandResult | TargetReply>
const bridge: { callHelper: HelperCall } = helperBridge
const calls: Array<{ command: string; payload: Record<string, unknown> }> = []
let helper: Mock<HelperCall>
let nextResult: CommandResult | Error
let nextResolvedTarget: TargetReply

beforeEach(() => {
  calls.length = 0
  nextResult = true
  nextResolvedTarget = finder
  helper = spyOn(bridge, 'callHelper').mockImplementation(async (command, payload = {}) => {
    calls.push({ command, payload })
    if (command === 'resolve_app_target') return nextResolvedTarget
    if (nextResult instanceof Error) throw nextResult
    return nextResult
  })
})

afterEach(() => {
  helper.mockRestore()
})

function lastCall() {
  return calls[calls.length - 1]
}

describe('CLI executor Codex engine — daemon payload alignment', () => {
  const engine = createCodexEngine()

  test('the CLI exposes the semantic engine only on darwin', () => {
    const exec = createCliExecutor({
      getMouseAnimationEnabled: () => false,
      getHideBeforeActionEnabled: () => false,
    })
    if (process.platform === 'darwin') {
      expect(exec.engine).toBeDefined()
    } else {
      expect(exec.engine).toBeUndefined()
    }
  })

  test('resolveTarget maps running aliases, paths, bundle IDs and pids without launching', async () => {
    const targets: [AppTarget, ResolvedAppTarget][] = [
      [{ app: 'Finder' }, finder],
      [{ bundleId: 'com.apple.finder' }, finder],
      [
        { app: '/System/Applications/TextEdit.app' },
        { pid: 812, path: '/System/Applications/TextEdit.app', launchTime: 2107 },
      ],
      [{ pid: 812 }, { pid: 812, launchTime: 2107 }],
      [{ pid: 1106, expectedProcessIdentity: finderIdentity }, finder],
    ]
    for (const [target, expected] of targets) {
      const expectedPayload = { ...target }
      nextResolvedTarget = expected
      const resolved = await engine.resolveTarget(target)
      expect(resolved.pid).toBeGreaterThan(0)
      expect(lastCall()).toEqual({
        command: 'resolve_app_target',
        payload: expectedPayload,
      })
      expect(resolved).toEqual(expected)
    }
    expect(calls).toHaveLength(targets.length)
  })

  test('getAppState sends {app} target and returns the daemon result', async () => {
    const daemonResult = {
      pid: 1106,
      appName: 'Finder',
      bundleId: 'com.apple.finder',
      windowTitle: 'Downloads',
      elementCount: 5,
      truncated: false,
      durationMs: 12,
      axText: 'App=com.apple.finder (pid 1106)\nWindow: "Downloads", App: Finder.',
      screenshot: { base64: 'AAAA', width: 100, height: 80 },
    }
    nextResult = daemonResult
    const out = await engine.getAppState({ app: 'Finder' })
    expect(lastCall()).toEqual({ command: 'get_app_state', payload: { app: 'Finder' } })
    expect(out).toEqual(daemonResult)
  })

  test('getAppState maps disableDiff to the daemon payload', async () => {
    nextResult = { pid: 1, elementCount: 0, truncated: false, durationMs: 0, axText: '' }
    await engine.getAppState({ app: 'Finder' }, { disableDiff: true })
    expect(lastCall()).toEqual({
      command: 'get_app_state',
      payload: { app: 'Finder', disableDiff: true },
    })
  })

  test('getAppState target precedence: pid wins over bundleId/app', async () => {
    nextResult = { pid: 42, elementCount: 0, truncated: false, durationMs: 0, axText: '' }
    await engine.getAppState({ pid: 42, bundleId: 'x', app: 'y' })
    expect(lastCall().payload).toEqual({ pid: 42 })
  })

  test('forwards the resolved process lifetime with canonical PID commands', async () => {
    const identity = {
      pid: 4321,
      bundleId: 'com.apple.TextEdit',
      executablePath: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit',
      launchTime: 12345.5,
    }
    nextResult = { pid: 4321, elementCount: 0, truncated: false, durationMs: 0, axText: '' }
    await engine.getAppState({
      pid: 4321,
      expectedProcessIdentity: identity,
    })
    expect(lastCall()).toMatchObject({
      command: 'get_app_state',
      payload: { pid: 4321, expectedProcessIdentity: identity },
    })

    nextResult = true
    await engine.pressKey({
      target: { pid: 4321, expectedProcessIdentity: identity },
      key: 'super+s',
      systemKeyCombos: false,
    })
    expect(lastCall()).toMatchObject({
      command: 'press_key',
      payload: { pid: 4321, expectedProcessIdentity: identity },
    })
  })

  test('getAppState forwards an empty target without inventing a selector', async () => {
    nextResult = { pid: 1, elementCount: 0, truncated: false, durationMs: 0, axText: '' }
    await engine.getAppState({})
    expect(lastCall().payload).toEqual({})
  })

  test('click preserves the opaque snapshot handle in the daemon payload', async () => {
    await engine.click({
      target: { bundleId: 'com.apple.finder' },
      index: 'g17:4',
      clickCount: 2,
      button: 'right',
    })
    expect(lastCall().command).toBe('click')
    expect(lastCall().payload).toMatchObject({
      bundleId: 'com.apple.finder',
      index: 'g17:4',
      click_count: 2,
      button: 'right',
    })
  })

  test('click by coordinate sends x/y (no index)', async () => {
    await engine.click({ target: {}, x: 10, y: 20 })
    expect(lastCall().payload).toMatchObject({ x: 10, y: 20 })
    expect(lastCall().payload.index).toBeUndefined()
  })

  test('setValue sends handle + value and returns {before,after}', async () => {
    nextResult = { before: 'old', after: 'new' }
    const out = await engine.setValue({ target: { app: 'TextEdit' }, index: 'g18:7', value: 'new' })
    expect(lastCall()).toEqual({
      command: 'set_value',
      payload: { app: 'TextEdit', index: 'g18:7', value: 'new' },
    })
    expect(out).toEqual({ before: 'old', after: 'new' })
  })

  test('performSecondaryAction sends index + action (pretty name)', async () => {
    await engine.performSecondaryAction({ target: {}, index: 'g19:0', action: 'Raise' })
    expect(lastCall()).toEqual({
      command: 'perform_secondary_action',
      payload: { index: 'g19:0', action: 'Raise' },
    })
  })

  test('scroll sends direction + pages + optional index', async () => {
    await engine.scroll({ target: {}, index: 'g20:2', direction: 'down', pages: 3 })
    expect(lastCall().command).toBe('scroll')
    expect(lastCall().payload).toMatchObject({ index: 'g20:2', direction: 'down', pages: 3 })
  })

  test('drag sends nested from/to + button', async () => {
    await engine.drag({
      target: {},
      from: { x: 1, y: 2 },
      to: { x: 3, y: 4 },
      button: 'left',
    })
    expect(lastCall()).toEqual({
      command: 'drag',
      payload: { from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, button: 'left' },
    })
  })

  test('pressKey sends the explicit system-shortcut grant bit without a platform-gated executor', async () => {
    await engine.pressKey({
      target: { app: 'Finder' },
      key: 'super+c',
      systemKeyCombos: false,
    })
    expect(lastCall()).toEqual({
      command: 'press_key',
      payload: { app: 'Finder', key: 'super+c', systemKeyCombos: false },
    })
  })

  test('typeText sends text', async () => {
    await engine.typeText({ target: {}, text: 'hello' })
    expect(lastCall()).toEqual({ command: 'type_text', payload: { text: 'hello' } })
  })

  test('paste sends explicit content format', async () => {
    await engine.paste({ target: { app: 'NeteaseMusic' }, text: '喜欢你', format: 'text' })
    expect(lastCall()).toEqual({
      command: 'paste',
      payload: { app: 'NeteaseMusic', text: '喜欢你', format: 'text' },
    })
  })

  test('selectText sends text range parameters', async () => {
    nextResult = { location: 6, length: 5 }
    await engine.selectText({
      target: { app: 'TextEdit' },
      index: 'g21:4',
      text: 'brown',
      prefix: 'quick ',
      suffix: ' fox',
      selection: 'text',
    })
    expect(lastCall()).toEqual({
      command: 'select_text',
      payload: {
        app: 'TextEdit',
        index: 'g21:4',
        text: 'brown',
        prefix: 'quick ',
        suffix: ' fox',
        selection: 'text',
      },
    })
  })

  test('listApps formats the daemon AppRef[] into the text block', async () => {
    nextResult = [
      { bundleId: 'com.apple.finder', displayName: 'Finder' },
      { bundleId: 'com.apple.Safari', displayName: 'Safari' },
    ]
    const text = await engine.listApps()
    expect(lastCall().command).toBe('list_apps')
    expect(text).toBe('Finder — com.apple.finder\nSafari — com.apple.Safari')
  })

  test('listApps on an empty daemon list returns a friendly message', async () => {
    nextResult = []
    const text = await engine.listApps()
    expect(text).toBe('No running applications are available to control.')
  })

  test('preserves native inventory metadata without guessing running state', async () => {
    const inventory: NativeAppInfo[] = [
      { id: 'dev.test.Editor', displayName: 'Editor', isRunning: false, lastUsedDate: '2026-09-09T01:00:00Z', useCount: 4 },
      { id: 'dev.test.Unknown' },
    ]
    nextResult = inventory
    expect(await engine.listAppsInfo?.()).toEqual(inventory)
    expect(calls).toEqual([{ command: 'list_apps', payload: {} }])
  })

  test('accepts the previous helper inventory while upgrading the host', async () => {
    nextResult = [{ bundleId: 'com.apple.finder', displayName: 'Finder' }]
    expect(await engine.listAppsInfo?.()).toEqual([
      { id: 'com.apple.finder', displayName: 'Finder', isRunning: true },
    ])
  })
})

describe('Windows virtual cursor motion', () => {
  test('the mouse-animation gate reaches every coordinate action', async () => {
    const exec = createCliExecutor({
      getMouseAnimationEnabled: () => true,
      getHideBeforeActionEnabled: () => false,
    })

    await exec.click(10, 20, 'left', 1, [])
    await exec.moveMouse(30, 40)
    await exec.scroll(50, 60, 0, -1)
    await exec.drag({ x: 70, y: 80 }, { x: 90, y: 100 })

    expect(calls).toEqual([
      { command: 'click', payload: { x: 10, y: 20, button: 'left', count: 1, modifiers: [], animate: true } },
      { command: 'move_mouse', payload: { x: 30, y: 40, animate: true } },
      { command: 'scroll', payload: { x: 50, y: 60, deltaX: 0, deltaY: -1, animate: true } },
      { command: 'drag', payload: { from: { x: 70, y: 80 }, to: { x: 90, y: 100 }, animate: true } },
    ])
  })
})

describe('handleToolCall ↔ engine end-to-end (tool face → daemon payload)', () => {
  function makeAdapter() {
    const adapter = createComputerUseHostAdapter({ platform: 'darwin', enabled: () => true })
    adapter.logger = { silly() {}, debug() {}, info() {}, warn() {}, error() {} }
    adapter.ensureOsPermissions = async () => ({ granted: true })
    adapter.executor.capabilities = {
      ...getCliComputerUseCapabilities('darwin'),
      hostBundleId: CLI_HOST_BUNDLE_ID,
    }
    adapter.executor.engine = createCodexEngine()
    return adapter
  }

  function authorizedOverrides(
    extra: Partial<ComputerUseOverrides> = {},
  ): ComputerUseOverrides {
    return {
      allowedApps: [],
      grantFlags: {
        clipboardRead: false,
        clipboardWrite: false,
        systemKeyCombos: false,
      },
      coordinateMode: 'pixels',
      userDeniedBundleIds: [],
      ...extra,
    }
  }

  test('missing OS permissions stop dispatch before resolving the target', async () => {
    const adapter = makeAdapter()
    adapter.ensureOsPermissions = async () => ({ granted: false, accessibility: false })
    const res = await handleToolCall(
      adapter,
      'click',
      { app: 'Finder', element_index: 'g17:4' },
      authorizedOverrides(),
    )
    expect(res.isError).toBe(true)
    expect(res.content.find(b => b.type === 'text')?.text).toContain('Accessibility')
    expect(calls).toEqual([])
  })

  test('a resolved pid without a proven lifetime cannot receive a click', async () => {
    nextResolvedTarget = { pid: 1106 }
    const res = await handleToolCall(
      makeAdapter(),
      'click',
      { app: 'Finder', element_index: 'g17:4' },
      authorizedOverrides(),
    )
    expect(res.isError).toBe(true)
    expect(res.content.find(b => b.type === 'text')?.text).toContain('process lifetime')
    expect(calls).toEqual([{ command: 'resolve_app_target', payload: { app: 'Finder' } }])
  })

  test('an installed app without a pid keeps its selector for state lookup but cannot receive a click', async () => {
    const adapter = makeAdapter()
    const app = '/System/Applications/TextEdit.app'
    nextResolvedTarget = { bundleId: 'com.apple.TextEdit', displayName: 'TextEdit', path: app }

    const click = await handleToolCall(adapter, 'click', { app, x: 1, y: 2 }, authorizedOverrides())
    expect(click.isError).toBe(true)
    expect(click.content.find(b => b.type === 'text')?.text).toContain('process lifetime')
    expect(calls).toEqual([{ command: 'resolve_app_target', payload: { app } }])

    nextResult = new Error('target_not_running')
    const state = await handleToolCall(adapter, 'get_app_state', { app }, authorizedOverrides())
    expect(state.isError).toBe(true)
    expect(state.content.find(b => b.type === 'text')?.text).toContain('target_not_running')
    expect(calls.slice(1)).toEqual([
      { command: 'resolve_app_target', payload: { app } },
      { command: 'get_app_state', payload: { app } },
    ])
  })

  test('get_app_state through dispatch frames the envelope + image block', async () => {
    const adapter = makeAdapter()
    nextResult = {
      pid: 1106,
      appName: 'Finder',
      bundleId: 'com.apple.finder',
      elementCount: 1,
      truncated: false,
      durationMs: 3,
      axText: 'App=com.apple.finder (pid 1106)\nWindow: "x", App: Finder.\n\t0 standard window x',
      screenshot: { base64: 'PNGB64', width: 10, height: 10 },
    }
    const res = await handleToolCall(
      adapter,
      'get_app_state',
      { app: 'Finder' },
      authorizedOverrides(),
    )
    expect(res.isError).toBeFalsy()
    expect(calls.map(c => c.command)).toEqual(['resolve_app_target', 'get_app_state'])
    // Text block carries the version banner + <app_state> wrapping the axText.
    const textBlock = res.content.find(b => b.type === 'text')
    expect(textBlock?.text).toContain('Computer Use state (CUA App Version:')
    expect(textBlock?.text).toContain('<app_state>')
    expect(textBlock?.text).toContain('App=com.apple.finder (pid 1106)')
    // Screenshot becomes a second image content block.
    const imageBlock = res.content.find(b => b.type === 'image')
    expect(imageBlock?.data).toBe('PNGB64')
    expect(imageBlock?.mimeType).toBe('image/png')
  })

  test('click through dispatch hits the daemon once and returns a refresh receipt', async () => {
    const adapter = makeAdapter()
    nextResult = true
    const res = await handleToolCall(
      adapter,
      'click',
      { app: 'Finder', element_index: 'g17:4', mouse_button: 'left' },
      authorizedOverrides(),
    )
    expect(res.isError).toBeFalsy()
    expect(calls.map(c => c.command)).toEqual(['resolve_app_target', 'click'])
    expect(calls[1].payload).toMatchObject({
      pid: 1106,
      expectedProcessIdentity: finderIdentity,
      index: 'g17:4',
      button: 'left',
    })
    const textBlock = res.content.find(b => b.type === 'text')
    expect(textBlock?.text).toBe(
      'Action completed. Call `get_app_state` to fetch the updated UI state.',
    )
    expect(res.content.some(block => block.type === 'image')).toBe(false)
  })

  test('ordinary press_key sends systemKeyCombos=false through dispatch', async () => {
    const adapter = makeAdapter()
    const res = await handleToolCall(
      adapter,
      'press_key',
      { app: 'Finder', key: 'super+c' },
      authorizedOverrides({
        grantFlags: {
          clipboardRead: false,
          clipboardWrite: false,
          systemKeyCombos: false,
        },
      }),
    )

    expect(res.isError).toBeFalsy()
    expect(lastCall()).toMatchObject({
      command: 'press_key',
      payload: { pid: 1106, key: 'super+c', systemKeyCombos: false },
    })
  })

  test('granted dangerous press_key sends systemKeyCombos=true through dispatch', async () => {
    const adapter = makeAdapter()
    const res = await handleToolCall(
      adapter,
      'press_key',
      { app: 'Finder', key: 'cmd+q' },
      authorizedOverrides({
        grantFlags: {
          clipboardRead: false,
          clipboardWrite: false,
          systemKeyCombos: true,
        },
      }),
    )

    expect(res.isError).toBeFalsy()
    expect(lastCall()).toMatchObject({
      command: 'press_key',
      payload: { pid: 1106, key: 'cmd+q', systemKeyCombos: true },
    })
  })

  test('list_apps through dispatch returns the formatted text', async () => {
    const adapter = makeAdapter()
    nextResult = [{ bundleId: 'com.apple.finder', displayName: 'Finder' }]
    const res = await handleToolCall(adapter, 'list_apps', {}, authorizedOverrides())
    expect(res.isError).toBeFalsy()
    const textBlock = res.content.find(b => b.type === 'text')
    expect(textBlock?.text).toBe('Finder — com.apple.finder')
  })

  test('a daemon staleness error surfaces verbatim as a tool error', async () => {
    const adapter = makeAdapter()
    nextResult = new Error(
      "The user changed 'Finder'. Re-query the latest state with get_app_state before sending more actions.",
    )
    const res = await handleToolCall(
      adapter,
      'click',
      { app: 'Finder', element_index: 'g17:4' },
      authorizedOverrides(),
    )
    expect(res.isError).toBe(true)
    const textBlock = res.content.find(b => b.type === 'text')
    expect(textBlock?.text).toContain("The user changed 'Finder'")
    expect(calls.map(c => c.command)).toEqual(['resolve_app_target', 'click'])
  })
})

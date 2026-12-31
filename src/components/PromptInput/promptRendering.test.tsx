import '../../../preload.ts'
import { feature } from 'bun:bundle'
import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from 'bun:test'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import {
  type PromptOverlayData,
  useSetPromptOverlay,
  useSetPromptOverlayDialog,
} from '../../context/promptOverlayContext.js'
import * as pr from '../../hooks/usePrStatus.js'
import * as tasks from '../../hooks/useTasksV2.js'
import { Box, Text } from '../../ink.js'
import instances from '../../ink/instances.js'
import reconciler from '../../ink/reconciler.js'
import { renderSync } from '../../ink/root.js'
import * as runtime from '../../proactive/runtime.js'
import * as analytics from '../../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import * as config from '../../utils/config.js'
import * as fullscreen from '../../utils/fullscreen.js'
import { SandboxManager, SandboxViolationStore } from '../../utils/sandbox/sandbox-adapter.js'
import * as settings from '../../utils/settings/settings.js'
import { FullscreenLayout, ScrollChromeContext } from '../FullscreenLayout.js'
import { PromptInputFooterLeftSide } from './PromptInputFooterLeftSide.js'
import { SandboxPromptFooterHint } from './SandboxPromptFooterHint.js'

beforeEach(() => {
  spyOn(config, 'getGlobalConfig').mockReturnValue({
    ...config.DEFAULT_GLOBAL_CONFIG, prStatusFooterEnabled: false,
  })
  spyOn(settings, 'getInitialSettings').mockReturnValue({})
  spyOn(analytics, 'logEvent').mockImplementation(() => {})
  spyOn(pr, 'usePrStatus').mockReturnValue({ number: null, url: null, reviewState: null, lastUpdated: 0 })
  spyOn(tasks, 'useTasksV2').mockReturnValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
  mock.restore()
})

// Non-TTY output writes a complete frame. Keep the input interactive for history search.
function terminal() {
  const store = createStore(getDefaultAppState())
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  let frame = ''
  const stdout = new Writable({
    write(chunk, _encoding, done) {
      frame = Bun.stripANSI(chunk.toString()).trim()
      done()
    },
  })
  const app = renderSync(null, { stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false })
  const ink = instances.get(stdout)
  if (!ink) throw new Error('Missing Ink instance')
  return {
    stdin,
    ink,
    permissions: store.getState().toolPermissionContext,
    async render(node: React.ReactNode) {
      app.rerender(<AppStoreContext.Provider value={store}>{node}</AppStoreContext.Provider>)
      await setImmediate()
      if (!instances.has(stdout)) await app.waitUntilExit()
    },
    frame() {
      frame = ''
      ink.onRender()
      return frame
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        stdin.destroy()
        stdout.destroy()
      }
    },
  }
}

test('sandbox hints ignore old entries, reset on another violation and unsubscribe on unmount', async () => {
  const store = new SandboxViolationStore()
  const add = () => store.addViolation({ line: 'fixture', timestamp: new Date(0) })
  add()
  spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(true)
  spyOn(SandboxManager, 'getSandboxViolationStore').mockReturnValue(store)
  await using view = terminal()
  await view.render(<SandboxPromptFooterHint />)
  expect(view.frame()).toBe('')
  vi.useFakeTimers()
  reconciler.flushSyncFromReconciler(add)
  expect(view.frame()).toContain('Sandbox blocked 1 operation')
  vi.advanceTimersByTime(3000)
  store.clear()
  reconciler.flushSyncFromReconciler(add)
  expect(vi.getTimerCount()).toBe(1)
  reconciler.flushSyncFromReconciler(() => vi.advanceTimersByTime(4999))
  expect(view.frame()).toContain('Sandbox blocked 1 operation')
  reconciler.flushSyncFromReconciler(() => vi.advanceTimersByTime(1))
  expect(view.frame()).toBe('')
  reconciler.flushSyncFromReconciler(add)
  expect(vi.getTimerCount()).toBe(1)
  await view.render(null)
  add()
  expect(vi.getTimerCount()).toBe(0)
})

test('fullscreen switches sticky prompts and clears suggestion and dialog overlays independently', async () => {
  const enabled = spyOn(fullscreen, 'isFullscreenEnvEnabled').mockReturnValue(true)
  await using view = terminal()
  view.ink.setAltScreenActive(true)
  const jump = mock(() => {})
  let chrome!: React.ContextType<typeof ScrollChromeContext>
  function Transcript() {
    chrome = React.useContext(ScrollChromeContext)
    return <Text>transcript</Text>
  }
  function Overlays({ data, dialog }: { data: PromptOverlayData | null; dialog: React.ReactNode }) {
    useSetPromptOverlay(data)
    useSetPromptOverlayDialog(dialog)
    return null
  }
  const data = { suggestions: [{ id: 'one', displayText: '/first' }], selectedSuggestion: 0 }
  const dialog = <Text>confirm choice</Text>
  async function layout(content: React.ReactNode, overlay?: React.ReactNode, hideSticky = false) {
    const node = (
      <Box height={24} flexDirection="column">
        <FullscreenLayout
          scrollable={<Transcript />}
          overlay={overlay}
          hideSticky={hideSticky}
          bottom={<><Text>input</Text>{content}</>}
        />
      </Box>
    )
    // The overlay effects update their provider in a second commit, which may yield.
    const env: typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean } = globalThis
    const previous = env.IS_REACT_ACT_ENVIRONMENT
    env.IS_REACT_ACT_ENVIRONMENT = true
    try {
      await React.act(() => view.render(node))
    } finally {
      if (previous === undefined) delete env.IS_REACT_ACT_ENVIRONMENT
      else env.IS_REACT_ACT_ENVIRONMENT = previous
    }
  }
  await layout(<Overlays data={data} dialog={null} />)
  expect(view.frame()).toContain('/first')
  reconciler.flushSyncFromReconciler(() => chrome.setStickyPrompt({ text: 'older turn', scrollTo: jump }))
  expect(view.frame()).toContain('older turn')
  expect(view.ink.dispatchClick(3, 0)).toBe(true)
  expect(jump).toHaveBeenCalledTimes(1)
  reconciler.flushSyncFromReconciler(() => chrome.setStickyPrompt('clicked'))
  expect(view.frame()).not.toContain('older turn')
  reconciler.flushSyncFromReconciler(() => chrome.setStickyPrompt({ text: 'newer turn', scrollTo: jump }))
  await layout(<Overlays data={null} dialog={dialog} />, <Text>request</Text>)
  expect(view.frame()).toContain('confirm choice')
  expect(view.frame()).not.toContain('/first')
  expect(view.frame()).not.toContain('newer turn')
  await layout(null, undefined, true)
  expect(view.frame()).not.toContain('confirm choice')
  expect(view.frame()).not.toContain('newer turn')
  await layout(<Overlays data={data} dialog={null} />)
  expect(view.frame()).toContain('newer turn')
  expect(view.frame()).toContain('/first')
  expect(view.frame()).not.toContain('confirm choice')
  reconciler.flushSyncFromReconciler(() => chrome.setStickyPrompt(null))
  await layout(null)
  expect(view.frame()).not.toContain('newer turn')
  expect(view.frame()).not.toContain('/first')
  enabled.mockReturnValue(false)
  await layout(<Overlays data={data} dialog={dialog} />)
  expect(view.frame()).toMatch(/^transcript\s+input$/)
})

const footerProps = {
  exitMessage: { show: false }, mode: 'prompt', vimMode: undefined,
  suppressHint: false, isLoading: false, tasksSelected: false, teamsSelected: false,
  tmuxSelected: false, isSearching: false, historyQuery: '', setHistoryQuery: () => {},
  historyFailedMatch: false,
}

test('history search accepts input and retains paste and exit precedence without a runtime', async () => {
  await using view = terminal()
  const setHistoryQuery = mock<(value: string) => void>()
  const props = {
    ...footerProps, toolPermissionContext: view.permissions, isSearching: true,
    historyQuery: 'old', setHistoryQuery,
  }
  await view.render(<PromptInputFooterLeftSide {...props} />)
  expect(view.frame()).toContain('search prompts: old')
  expect(view.frame()).not.toContain('waiting')
  view.stdin.write('x')
  await setImmediate()
  expect(setHistoryQuery.mock.calls).toEqual([['oldx']])
  await view.render(<PromptInputFooterLeftSide {...props} historyQuery="oldx" historyFailedMatch />)
  expect(view.frame()).toContain('no matching prompt: oldx')
  await view.render(<PromptInputFooterLeftSide {...props} isPasting />)
  expect(view.frame()).toBe('Pasting text…')
  await view.render(<PromptInputFooterLeftSide {...props} isPasting exitMessage={{ show: true, key: 'Ctrl+C' }} />)
  expect(view.frame()).toBe('Press Ctrl+C again to exit')
  expect(view.stdin.listenerCount('readable')).toBe(0)
})

// Exercise the gated footer with the same Ink and React instances as the host.
async function proactiveFooter(): Promise<typeof PromptInputFooterLeftSide> {
  if (feature('PROACTIVE') || feature('KAIROS')) return PromptInputFooterLeftSide
  const { outputs } = await Bun.build({
    entrypoints: [Bun.resolveSync('./PromptInputFooterLeftSide.js', import.meta.dir)],
    target: 'bun',
    features: ['PROACTIVE'],
    plugins: [{
      name: 'footer-dependencies',
      setup(build) {
        build.onResolve({ filter: /^(?:\.|src\/|react|figures)/ }, ({ path, resolveDir }) => ({
          path: Bun.resolveSync(path, resolveDir),
          external: true,
        }))
      },
    }],
  })
  const [output] = outputs
  if (!output) throw new Error('Missing proactive footer build')
  const url = URL.createObjectURL(output)
  try {
    return (await import(url)).PromptInputFooterLeftSide
  } finally {
    URL.revokeObjectURL(url)
  }
}

test('countdown follows tick changes, clears to shortcuts and releases its interval and listeners', async () => {
  const Footer = await proactiveFooter()
  await using view = terminal()
  const footer = <Footer {...footerProps} toolPermissionContext={view.permissions} />
  vi.useFakeTimers({ now: 10_000 })
  expect(runtime.proactiveModule).toBeNull()
  await view.render(footer)
  expect(view.frame()).toContain('? for shortcuts')
  expect(vi.getTimerCount()).toBe(0)
  await view.render(null)

  const original = { ...runtime }
  const listeners = new Set<() => void>()
  let tick: number | null = null
  async function schedule(value: number | null) {
    tick = value
    reconciler.flushSyncFromReconciler(() => listeners.forEach(listener => listener()))
    await setImmediate()
  }
  const clock = {
    getNextTickAt: () => tick,
    subscribeToProactiveChanges(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  mock.module('../../proactive/runtime.js', () => ({ ...original, proactiveModule: clock }))
  try {
    await view.render(footer)
    expect(view.frame()).toContain('? for shortcuts')
    expect(vi.getTimerCount()).toBe(0)
    await schedule(Date.now() + 1500)
    expect(view.frame()).toContain('waiting 2s')
    reconciler.flushSyncFromReconciler(() => vi.advanceTimersByTime(1000))
    expect(view.frame()).toContain('waiting 1s')
    await schedule(0)
    expect(view.frame()).toContain('waiting 0s')
    expect(vi.getTimerCount()).toBe(1)
    await schedule(null)
    expect(view.frame()).toContain('? for shortcuts')
    expect(view.frame()).not.toContain('waiting')
    expect(vi.getTimerCount()).toBe(0)
    await schedule(Date.now() + 4000)
    expect(view.frame()).toContain('waiting 4s')
    await view.render(null)
    expect(vi.getTimerCount()).toBe(0)
    expect(listeners.size).toBe(0)
  } finally {
    mock.module('../../proactive/runtime.js', () => original)
  }
})

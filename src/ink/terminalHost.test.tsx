import { expect, spyOn, test, vi } from 'bun:test'
import * as fs from 'fs'
import { openSync, readSync, writeSync } from 'fs'
import { PassThrough } from 'node:stream'
import { text as readText } from 'node:stream/consumers'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import { renderTestTerminal } from '../../tests/fixtures/terminal.js'
import {
  useIsModalOverlayActive,
  useIsOverlayActive,
  useRegisterOverlay,
} from '../context/overlayContext.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import { getYogaCounters } from '../native-ts/yoga-layout/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as debug from '../utils/debug.js'
import { withTimeout } from '../utils/sleep.js'
import { renderToString } from '../utils/staticRender.js'
import {
  ContinuousEventPriority,
  DiscreteEventPriority,
  LegacyRoot,
} from 'react-reconciler/constants.js'
import Button, { type ButtonState } from './components/Button.js'
import { createNode, type DOMElement } from './dom.js'
import { KeyboardEvent } from './events/keyboard-event.js'
import { TerminalEvent } from './events/terminal-event.js'
import { FocusManager } from './focus.js'
import { emptyFrame } from './frame.js'
import useApp from './hooks/use-app.js'
import useInput from './hooks/use-input.js'
import instances from './instances.js'
import { INITIAL_STATE, parseMultipleKeypresses } from './parse-keypress.js'
import reconciler, { dispatcher } from './reconciler.js'
import * as renderer from './renderer.js'
import { renderSync } from './root.js'
import { CharPool, HyperlinkPool, StylePool } from './screen.js'
import { getTerminalFocusState, resetTerminalFocusState, setTerminalFocused } from './terminal-focus-state.js'
import { DBP, DISABLE_MOUSE_TRACKING } from './termio/dec.js'
import { CLEAR_ITERM2_PROGRESS } from './termio/osc.js'

class TTYInput extends PassThrough {
  isTTY = true
  isRaw = false
  references = 0
  ref() {
    this.references++
  }
  unref() {
    this.references--
  }
  setRawMode(enabled: boolean) {
    this.isRaw = enabled
  }
}

class TTYOutput extends PassThrough {
  isTTY = true
  columns = 80
  rows = 24

  async expectShutdown() {
    this.end()
    expect(await readText(this)).toContain(DISABLE_MOUSE_TRACKING)
  }
}

function testInjectedTTY(name: string, run: (stdin: TTYInput, stdout: TTYOutput) => Promise<void>) {
  test(name, async () => {
    // Install the guards before rendering. A React error can exit during mount.
    // Bun's Mock uses the last overload. Ink reads by offset and writes strings.
    const ttyIO: {
      readSync(fd: number, buffer: Buffer, offset: number, length: number, position: null): number
      writeSync(fd: number, sequence: string): number
    } = fs
    using open = spyOn(fs, 'openSync').mockImplementation(() => {
      throw new Error('Unexpected file open during virtual TTY cleanup')
    })
    using read = spyOn(ttyIO, 'readSync').mockReturnValue(0)
    using write = spyOn(ttyIO, 'writeSync').mockReturnValue(0)
    expect(openSync).toBe(open)
    expect<typeof ttyIO.readSync>(readSync).toBe(read)
    expect<typeof ttyIO.writeSync>(writeSync).toBe(write)
    const stdin = new TTYInput()
    const stdout = new TTYOutput()
    try {
      await run(stdin, stdout)
      expect({
        opens: open.mock.calls.map(([path]) => path),
        reads: read.mock.calls.map(([fd]) => fd),
        writes: write.mock.calls.map(([fd]) => fd),
      }).toEqual({ opens: [], reads: [], writes: [] })
    } finally {
      try {
        const ink = instances.get(stdout)
        ink?.unmount()
        await ink?.waitUntilExit()
      } finally {
        stdin.destroy()
        stdout.destroy()
      }
    }
  })
}

testInjectedTTY('injected TTY shutdown stays on the supplied streams', async (stdin, stdout) => {
  stdin.write('buffered input')
  const app = renderSync(<ink-text>done</ink-text>, { stdin, stdout, stderr: stdout, patchConsole: false })
  app.unmount()
  await app.waitUntilExit()
  expect(stdin.readableLength).toBe(0)
  expect(stdout.listenerCount('resize')).toBe(0)
  await stdout.expectShutdown()
})

testInjectedTTY('stderr preserves nested write callbacks and restores the original stream on exit', async (stdin, stdout) => {
  const stderr = process.stderr
  const original = stderr.write
  const callbacks: (Error | null | undefined)[] = []
  const written: string[] = []
  const error = new Error('fixture output closed')
  const receive = (value?: Error | null) => { callbacks.push(value) }
  let draining = true
  using log = spyOn(debug, 'logForDebugging').mockImplementation(message => {
    if (message !== '[stderr] outer') return
    draining = stderr.write('first', 'utf8', receive)
    stderr.write(Buffer.from('second'), receive)
  })
  function nested(
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | typeof receive,
    callback?: typeof receive,
  ): boolean {
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback
    written.push(chunk.toString())
    done?.(written.length === 1 ? null : error)
    return false
  }
  try {
    stderr.write = nested
    const app = renderSync(<ink-text>ready</ink-text>, { stdin, stdout, stderr: stdout, patchConsole: true })
    try {
      expect(stderr.write('outer', receive)).toBe(true)
    } finally {
      app.unmount()
      await app.waitUntilExit()
    }
    expect(stderr.write).toBe(nested)
    expect(written).toEqual(['first', 'second'])
    expect(draining).toBe(false)
    expect(callbacks).toEqual([null, error, undefined])
    expect(log).toHaveBeenCalledWith('[stderr] outer', { level: 'warn' })
  } finally {
    stderr.write = original
  }
})

testInjectedTTY('an injected TTY also isolates an exit during render', async (stdin, stdout) => {
  const error = new Error('injected TTY render failure')
  function BrokenPanel(): never {
    throw error
  }
  const app = renderSync(<BrokenPanel />, { stdin, stdout, stderr: stdout, patchConsole: false })
  await expect(withTimeout(app.waitUntilExit(), 1000, 'missing render failure')).rejects.toBe(error)
  expect(stdout.listenerCount('resize')).toBe(0)
  await stdout.expectShutdown()
})

for (const mode of ['single write', 'disconnected output', 'original exit error', 'exit from input']) {
  testInjectedTTY('TTY teardown completes despite write errors during ' + mode, async (stdin, stdout) => {
    const liveBefore = getYogaCounters().live
    const resumeListeners = process.listenerCount('SIGCONT')
    const ref = React.createRef<DOMElement>()
    const writeError = Object.assign(new Error('output unavailable'), { code: 'EBADF' })
    const laterError = new Error('subsequent reset failed')
    const original = mode === 'original exit error' || mode === 'exit from input'
      ? new Error('original failure')
      : undefined
    let disposed = 0
    function Panel() {
      const { exit } = useApp()
      useInput(input => {
        if (input === 'q') exit(original)
      })
      React.useEffect(() => () => { disposed++ }, [])
      return <ink-box ref={ref}><ink-text>active</ink-text></ink-box>
    }
    const app = renderSync(<Panel />, { stdin, stdout, stderr: stdout, patchConsole: false })
    await setImmediate()
    expect(stdin.isRaw).toBe(true)
    expect(stdin.references).toBe(1)
    expect(stdin.listenerCount('readable')).toBe(1)
    expect(ref.current).not.toBeNull()
    const ink = instances.get(stdout)
    if (!ink) throw new Error('Missing Ink instance')
    const output: { write(sequence: string): boolean } = stdout
    const send = output.write.bind(output)
    let firstFailure = true
    using writes = spyOn(output, 'write').mockImplementation(sequence => {
      if (mode === 'single write' && sequence !== DISABLE_MOUSE_TRACKING) return send(sequence)
      if (!firstFailure) throw laterError
      firstFailure = false
      throw writeError
    })
    const early = app.waitUntilExit()
    if (mode === 'exit from input') stdin.write('q')
    else if (original) ink.unmount(original)
    else app.unmount()
    const expected = original ?? writeError
    await expect(withTimeout(early, 1000, 'pending exit observer')).rejects.toBe(expected)
    await expect(withTimeout(app.waitUntilExit(), 1000, 'late exit observer')).rejects.toBe(expected)
    expect(writes).toHaveBeenCalledWith(DISABLE_MOUSE_TRACKING)
    expect(writes).toHaveBeenCalledWith(DBP)
    expect(writes).toHaveBeenCalledWith(CLEAR_ITERM2_PROGRESS)
    expect(stdin.isRaw).toBe(false)
    expect(stdin.references).toBe(0)
    expect(stdin.listenerCount('readable')).toBe(0)
    expect(stdout.listenerCount('resize')).toBe(0)
    expect(process.listenerCount('SIGCONT')).toBe(resumeListeners)
    expect(instances.has(stdout)).toBe(false)
    expect(ref.current).toBeNull()
    expect(getYogaCounters().live).toBe(liveBefore)
    const attempted = writes.mock.calls.length
    app.unmount()
    expect(writes).toHaveBeenCalledTimes(attempted)
    expect(disposed).toBe(1)
  })
}

test('late exit observers see a completed non-TTY render', async () => {
  const ttyFlags = new Set<boolean>()
  const createRenderer = renderer.default
  using observe = spyOn(renderer, 'default').mockImplementation((root, styles) => {
    const render = createRenderer(root, styles)
    return options => {
      ttyFlags.add(options.isTTY)
      return render(options)
    }
  })
  const output = new PassThrough()
  const app = renderSync(<ink-text>done</ink-text>, {
    stdout: output, stderr: output, exitOnCtrlC: false, patchConsole: false,
  })
  try {
    const pending = app.waitUntilExit()
    app.unmount()
    await withTimeout(pending, 1000, 'first exit observer timed out')
    await withTimeout(app.waitUntilExit(), 1000, 'late observer timed out')
    expect(output.read().toString()).toContain('done')
    expect([...ttyFlags]).toEqual([false])
    expect(output.listenerCount('resize')).toBe(0)
  } finally {
    app.unmount()
    output.destroy()
  }
})

test('waiting only after unmount still resolves', async () => {
  const output = new PassThrough()
  try {
    const app = renderSync(null, { stdout: output, patchConsole: false })
    app.unmount()
    await expect(withTimeout(app.waitUntilExit(), 1000, 'late observer timed out')).resolves.toBeUndefined()
  } finally {
    output.destroy()
  }
})

test('the terminal fixture surfaces render errors caught by the Ink boundary', async () => {
  const error = new Error('terminal render failed')
  function BrokenPanel(): never {
    throw error
  }
  async function run() {
    await using panel = renderTestTerminal(<BrokenPanel />)
  }
  await expect(run()).rejects.toBe(error)
  await using next = renderTestTerminal(<ink-text>ready</ink-text>)
})

test.each(['layout', 'passive'])('the terminal fixture surfaces %s cleanup errors', async phase => {
  const error = new Error('terminal cleanup failed')
  const useCleanup = phase === 'layout' ? React.useLayoutEffect : React.useEffect
  function BrokenCleanup() {
    useCleanup(() => () => { throw error }, [])
    return null
  }
  async function run() {
    await using panel = renderTestTerminal(<BrokenCleanup />)
  }
  await expect(run()).rejects.toBe(error)
  await using next = renderTestTerminal(<ink-text>ready</ink-text>)
})

test('static rendering propagates an exit error and allows a subsequent frame', async () => {
  const error = new Error('render failed')
  function FailingExport() {
    const { exit } = useApp()
    React.useLayoutEffect(() => {
      const timer = setTimeout(() => exit(error), 0)
      return () => clearTimeout(timer)
    }, [exit])
    return null
  }
  const failed = renderToString(<FailingExport />)
  await expect(withTimeout(failed, 1500, 'static render timed out')).rejects.toBe(error)
  const text = await renderToString(<ink-text>重新渲染</ink-text>, 16)
  expect(text.trim()).toBe('重新渲染')
})

test('an initial terminal frame has a visible cursor at the viewport origin', () => {
  const frame = emptyFrame(24, 80, new StylePool(), new CharPool(), new HyperlinkPool())
  expect(frame.viewport).toEqual({ width: 80, height: 24 })
  expect(frame.cursor).toEqual({ x: 0, y: 0, visible: true })
})

function mountTerminal() {
  const root = createNode('ink-root')
  root.focusManager = new FocusManager(() => false)
  const errors: unknown[] = []
  const fail = (error: unknown) => errors.push(error)
  const container = reconciler.createContainer(
    root, LegacyRoot, null, false, null, 'ink-events', fail, fail, fail, () => {}, null,
  )
  function update(element: React.ReactElement | null) {
    reconciler.updateContainerSync(element, container, null, () => {})
    reconciler.flushSyncWork()
    reconciler.flushPassiveEffects()
  }
  return {
    update,
    dispose() {
      update(null)
      root.yogaNode?.freeRecursive()
      expect(errors).toEqual([])
      expect(root.childNodes).toHaveLength(0)
    },
  }
}

test('button activation restarts the highlight and releases it on synchronous dismissal', () => {
  const view = mountTerminal()
  const target = React.createRef<DOMElement>()
  let active = false
  let actions = 0
  function press(sequence: string) {
    const [[key]] = parseMultipleKeypresses(INITIAL_STATE, sequence)
    if (!target.current || key?.kind !== 'key') throw new Error('Expected a mounted button and key')
    const handled = !dispatcher.dispatchDiscrete(target.current, new KeyboardEvent(key))
    reconciler.flushSyncWork()
    return handled
  }
  vi.useFakeTimers()
  try {
    view.update(
      <Button ref={target} onAction={() => {
        actions++
        if (actions === 3) view.update(null)
      }}>
        {(state: ButtonState) => {
          active = state.active
          return <ink-text>dismiss</ink-text>
        }}
      </Button>,
    )
    expect(press('x')).toBe(false)
    expect(actions).toBe(0)
    expect(press('\r')).toBe(true)
    expect(active).toBe(true)
    vi.advanceTimersByTime(60)
    expect(press(' ')).toBe(true)
    expect(actions).toBe(2)
    expect(vi.getTimerCount()).toBe(1)
    reconciler.flushSyncFromReconciler(() => vi.advanceTimersByTime(99))
    expect(active).toBe(true)
    reconciler.flushSyncFromReconciler(() => vi.advanceTimersByTime(1))
    expect(active).toBe(false)
    expect(press('\r')).toBe(true)
    expect(actions).toBe(3)
    expect(target.current).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
    view.dispose()
  }
})

test('overlay registrations distinguish autocomplete from modal input and release on unmount', () => {
  const store = createStore(getDefaultAppState())
  const view = mountTerminal()
  let active = false
  let modal = false
  function Overlays({ dialog }: { dialog: boolean }) {
    useRegisterOverlay('autocomplete')
    useRegisterOverlay('select', dialog)
    active = useIsOverlayActive()
    modal = useIsModalOverlayActive()
    return null
  }
  function render(dialog: boolean) {
    view.update(<AppStoreContext.Provider value={store}><Overlays dialog={dialog} /></AppStoreContext.Provider>)
    reconciler.flushSyncWork()
  }
  try {
    render(false)
    expect(store.getState().activeOverlays).toEqual(new Set(['autocomplete']))
    expect(active).toBe(true)
    expect(modal).toBe(false)
    render(true)
    expect(store.getState().activeOverlays).toEqual(new Set(['autocomplete', 'select']))
    expect(modal).toBe(true)
    render(false)
    expect(modal).toBe(false)
  } finally {
    view.dispose()
  }
  expect(store.getState().activeOverlays.size).toBe(0)
})

test('the mounted Ink host routes paste and resize to the current listeners', () => {
  const { update, dispose } = mountTerminal()
  const target = React.createRef<DOMElement>()
  const events: string[] = []
  const initialPriority = dispatcher.currentUpdatePriority
  try {
    update(
      <ink-box
        onPasteCapture={event => events.push(event.eventPhase)}
        onPaste={event => events.push(event.eventPhase)}
      >
        <ink-box ref={target} onPaste={event => {
          events.push(`${event.type} ${event.eventPhase} ${dispatcher.resolveEventPriority()}`)
          event.preventDefault()
        }}>
          <ink-text>first</ink-text>
        </ink-box>
      </ink-box>,
    )
    const node = target.current
    if (!node) throw new Error('Ink did not attach the host ref')
    const paste = new TerminalEvent('paste')
    expect(dispatcher.dispatchDiscrete(node, paste)).toBe(false)
    expect(events).toEqual(['capturing', `paste at_target ${DiscreteEventPriority}`, 'bubbling'])
    expect(paste.currentTarget).toBeNull()
    expect(dispatcher.currentUpdatePriority).toBe(initialPriority)

    update(
      <ink-box>
        <ink-box ref={target} onResize={event => {
          events.push(`${event.type} ${dispatcher.resolveEventPriority()}`)
        }}>
          <ink-text>updated</ink-text>
        </ink-box>
      </ink-box>,
    )
    expect(target.current).toBe(node)
    expect(dispatcher.dispatchDiscrete(node, new TerminalEvent('paste'))).toBe(true)
    expect(dispatcher.dispatchContinuous(node, new TerminalEvent('resize'))).toBe(true)
    expect(events).toHaveLength(4)
    expect(events.at(-1)).toBe(`resize ${ContinuousEventPriority}`)
    expect(dispatcher.currentEvent).toBeNull()
    expect(dispatcher.currentUpdatePriority).toBe(initialPriority)
  } finally {
    dispose()
  }
  expect(target.current).toBeNull()
})

test('TTY paste follows focus and preserves useInput and keydown delivery', async () => {
  const stdin = new TTYInput()
  const stdout = new PassThrough()
  const events: string[] = []
  function Fields({ active }: { active: boolean }) {
    useInput((input, _key, event) => {
      events.push(`input:${input}:${event.keypress.isPasted}`)
    }, { isActive: active })
    return (
      <ink-box
        onKeyDown={event => events.push(`keydown:${event.key}:${event.isPasted}`)}
        onPasteCapture={event => events.push(event.eventPhase)}
        onPaste={event => events.push(event.eventPhase)}
      >
        <ink-box autoFocus tabIndex={0} onPaste={event => {
          events.push(`first:${event.type}:${dispatcher.resolveEventPriority()}`)
        }} />
        <ink-box tabIndex={0} onPaste={event => {
          events.push(`second:${event.type}`)
          event.stopPropagation()
        }} />
      </ink-box>
    )
  }
  let app: ReturnType<typeof renderSync> | undefined
  try {
    app = renderSync(<Fields active={false} />, {
      stdin, stdout, stderr: stdout, patchConsole: false,
    })
    expect(stdin.listenerCount('readable')).toBe(0)
    expect(stdout.listenerCount('resize')).toBe(0)
    app.rerender(<Fields active />)
    expect(stdin.isRaw).toBe(true)
    expect(stdin.listenerCount('readable')).toBe(1)
    stdin.write('\x1b[200~fixture\x1b[201~')
    await setImmediate()
    expect(events).toEqual([
      'input:fixture:true', 'keydown:fixture:true',
      'capturing', `first:paste:${DiscreteEventPriority}`, 'bubbling',
    ])

    events.length = 0
    stdin.write('plain')
    await setImmediate()
    stdin.write('\t\x1b[200~')
    await setImmediate()
    expect(events).toEqual(['input:plain:false', 'keydown:plain:false', 'input::false', 'keydown:tab:false'])
    events.length = 0
    stdin.write('\x1b[201~')
    await setImmediate()
    expect(events).toEqual(['input::true', 'keydown::true', 'capturing', 'second:paste'])
    expect(dispatcher.currentEvent).toBeNull()
  } finally {
    try {
      app?.unmount()
      await app?.waitUntilExit()
      expect(stdin.isRaw).toBe(false)
      expect(stdin.listenerCount('readable')).toBe(0)
    } finally {
      stdin.destroy()
      stdout.destroy()
    }
  }
})

test.each(['\x1b[O', '\x1b[I', '\x03', '\x1b[123u', 'return'])(
  'bracketed paste delivers literal %j without terminal control actions',
  async text => {
    const stdin = new TTYInput()
    const stdout = new PassThrough()
    const events: string[] = []
    const focus = getTerminalFocusState()
    function Field() {
      useInput(input => events.push('input:' + input))
      return (
        <ink-box
          autoFocus
          tabIndex={0}
          onKeyDown={event => events.push('keydown:' + event.key)}
          onPaste={() => events.push('paste')}
        />
      )
    }
    let app: ReturnType<typeof renderSync> | undefined
    try {
      app = renderSync(<Field />, { stdin, stdout, stderr: stdout, patchConsole: false })
      stdin.write('\x1b[200~' + text + '\x1b[201~')
      await setImmediate()
      expect(events).toEqual(['input:' + text, 'keydown:' + text, 'paste'])
      expect(getTerminalFocusState()).toBe(focus)
      expect(stdin.isRaw).toBe(true)

      stdin.write('\x1b[O')
      await setImmediate()
      expect(getTerminalFocusState()).toBe('blurred')
      stdin.write('\x1b[I')
      await setImmediate()
      expect(getTerminalFocusState()).toBe('focused')
      stdin.write('\x03')
      await withTimeout(app.waitUntilExit(), 1000, 'Ctrl+C did not exit')
      expect(stdin.isRaw).toBe(false)
    } finally {
      try {
        app?.unmount()
        await app?.waitUntilExit()
      } finally {
        if (focus === 'unknown') resetTerminalFocusState()
        else setTerminalFocused(focus === 'focused')
        stdin.destroy()
        stdout.destroy()
      }
    }
  },
)

testInjectedTTY('TTY resize notifies mounted boxes once with the committed size, independent of focus', async (stdin, stdout) => {
  const events: string[] = []
  function Viewport() {
    const { columns, rows } = useTerminalSize()
    return (
      <ink-box onResize={event => events.push(`${event.type}:${columns}x${rows}`)}>
        {rows === 24 && (
          <ink-box onResize={event => {
            events.push(`${event.eventPhase}:${dispatcher.resolveEventPriority()}`)
          }} />
        )}
        <ink-text>{columns}</ink-text>
      </ink-box>
    )
  }
  let app: ReturnType<typeof renderSync> | undefined
  try {
    app = renderSync(<Viewport />, { stdin, stdout, stderr: stdout, patchConsole: false })
    expect(stdout.listenerCount('resize')).toBe(1)
    stdout.emit('resize')
    expect(events).toEqual([])
    stdout.columns = 100
    stdout.emit('resize')
    stdout.emit('resize')
    expect(events).toEqual(['resize:100x24', `at_target:${ContinuousEventPriority}`])

    events.length = 0
    const ink = instances.get(stdout)
    if (!ink) throw new Error('Missing Ink instance')
    ink.pause()
    stdout.rows = 30
    stdout.emit('resize')
    ink.resume()
    expect(events).toEqual([])
    stdout.rows = 32
    stdout.emit('resize')
    expect(events).toEqual(['resize:100x32'])
    expect(dispatcher.currentEvent).toBeNull()

    stdout.isTTY = false
    stdout.columns = 120
    stdout.emit('resize')
    expect(events).toEqual(['resize:100x32'])
  } finally {
    stdout.isTTY = true
    app?.unmount()
    await app?.waitUntilExit()
    expect(stdout.listenerCount('resize')).toBe(0)
    await stdout.expectShutdown()
  }
})

import '../../preload.ts'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { sep } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import * as suggestions from '../hooks/fileSuggestions.js'
import { Text } from '../ink.js'
import reconciler from '../ink/reconciler.js'
import { renderSync } from '../ink/root.js'
import { DEFAULT_BINDINGS } from '../keybindings/defaultBindings.js'
import { KeybindingProvider } from '../keybindings/KeybindingContext.js'
import { parseBindings } from '../keybindings/parser.js'
import * as analytics from '../services/analytics/index.js'
import { AppStoreContext, getDefaultAppState } from '../state/AppState.js'
import { createStore } from '../state/store.js'
import * as tools from '../tools.js'
import type { LogOption } from '../types/logs.js'
import * as editor from '../utils/editor.js'
import * as worktrees from '../utils/getWorktreePaths.js'
import * as git from '../utils/git.js'
import * as files from '../utils/readFileInRange.js'
import * as grep from '../utils/ripgrep.js'
import * as sessions from '../utils/sessionStorage.js'
import { GlobalSearchDialog, parseRipgrepLine } from './GlobalSearchDialog.js'
import * as logo from './LogoV2/LogoV2.js'
import { LogSelector } from './LogSelector.js'
import { QuickOpenDialog } from './QuickOpenDialog.js'
import { SessionPreview } from './SessionPreview.js'
import * as notices from './StatusNotices.js'

const noop = () => {}

beforeEach(() => {
  spyOn(analytics, 'logEvent').mockImplementation(noop)
  spyOn(git, 'getBranch').mockResolvedValue('main')
  spyOn(worktrees, 'getWorktreePaths').mockResolvedValue([])
  spyOn(tools, 'getAllBaseTools').mockReturnValue([])
  spyOn(logo, 'LogoV2').mockImplementation(() => <></>)
  spyOn(notices, 'StatusNotices').mockReturnValue(null)
  spyOn(editor, 'openFileInExternalEditor').mockReturnValue(false)
})
afterEach(() => mock.restore())

async function waitFor(ready: () => boolean) {
  const deadline = Date.now() + 1500
  while (!ready() && Date.now() < deadline) await Bun.sleep(5)
}

// Keep Ink's real focus, keybindings and picker mounted across async replies.
function terminal(node: React.ReactNode) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, ref: noop, unref: noop, setRawMode: noop })
  const stdout = Object.assign(new PassThrough(), { columns: 152, rows: 44, isTTY: false })
  let frame = ''
  stdout.setEncoding('utf8')
  stdout.on('data', chunk => {
    const text = Bun.stripANSI(chunk).trim()
    if (text) frame = text
  })
  const store = createStore(getDefaultAppState())
  const wrap = (child: React.ReactNode) => (
    <AppStoreContext.Provider value={store}>
      <KeybindingProvider bindings={parseBindings(DEFAULT_BINDINGS)}
        pendingChordRef={{ current: null }} pendingChord={null} setPendingChord={noop}
        activeContexts={new Set()} registerActiveContext={noop} unregisterActiveContext={noop}
        handlerRegistryRef={{ current: new Map() }}>
        {child}
      </KeybindingProvider>
    </AppStoreContext.Provider>
  )
  const app = renderSync(wrap(node), { stdin, stdout, stderr: stdout, exitOnCtrlC: false, patchConsole: false })
  return {
    update: (child: React.ReactNode) => app.rerender(wrap(child)),
    async screen(label: string) {
      await waitFor(() => frame.includes(label))
      expect(frame).toContain(label)
      return frame
    },
    async press(...keys: string[]) {
      for (const key of keys) {
        reconciler.flushSyncWork()
        reconciler.flushPassiveEffects()
        stdin.write(key)
        await Bun.sleep(0)
      }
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

function preview(content: string): files.ReadFileRangeResult {
  return { content, lineCount: 1, totalLines: 1, readBytes: content.length, totalBytes: content.length, mtimeMs: 1 }
}

function log(title: string): LogOption {
  const date = new Date('2025-01-01T12:00:00Z')
  return {
    date: date.toISOString(), created: date, modified: date, value: 0, messages: [],
    firstPrompt: title, customTitle: title, messageCount: 1, isSidechain: false, sessionId: crypto.randomUUID(),
  }
}

test('global search replaces provisional matches and ignores a previous stream after a query change', async () => {
  const old = Promise.withResolvers<void>()
  const search = spyOn(grep, 'ripGrepStream').mockImplementation(async (args, cwd, _signal, emit) => {
    if (args.at(-1) === 'a') {
      emit([cwd + '/old.ts:1:ab'])
      await old.promise
      emit([cwd + '/late.ts:2:ab'])
    } else {
      emit(['bad line', cwd + '/current.ts:6:ab'])
      emit([cwd + '/current.ts:6:ab', cwd + '/other.ts:8:ab'])
    }
  })
  spyOn(files, 'readFileInRange').mockResolvedValue(preview('context'))
  const insert = mock()
  const done = mock()
  await using view = terminal(<GlobalSearchDialog onDone={done} onInsert={insert} />)
  await view.screen('Type to search')
  await view.press('a')
  await view.screen('old.ts:1')
  await view.press('b')
  await view.screen('current.ts:6')
  expect(search.mock.calls[0]?.[2].aborted).toBe(true)
  old.resolve()
  await view.press('\t')
  expect(search).toHaveBeenCalledTimes(2)
  expect(insert.mock.calls).toEqual([['@current.ts#L6 ']])
  expect(done).toHaveBeenCalledTimes(1)
  expect(await view.screen('2 matches')).not.toMatch(/old\.ts|late\.ts/)
  expect(parseRipgrepLine('C:\\temp\\file.ts:3:a:b')).toEqual({ file: 'C:\\temp\\file.ts', line: 3, text: 'a:b' })
})

test('global search cannot open a stale row between an edit and the next paint', async () => {
  const search = spyOn(grep, 'ripGrepStream').mockImplementation(async (args, cwd, _signal, emit) => {
    if (args.at(-1) === 'a') emit([cwd + '/first.ts:5:a'])
  })
  spyOn(files, 'readFileInRange').mockResolvedValue(preview('context'))
  const done = mock()
  await using view = terminal(<GlobalSearchDialog onDone={done} onInsert={mock()} />)
  await view.screen('Global Search')
  await view.press('a')
  await view.screen('first.ts:5')
  await view.press('z', '\r', '\t')
  await waitFor(() => search.mock.calls.length === 2)
  await view.screen('No matches')
  expect(editor.openFileInExternalEditor).not.toHaveBeenCalled()
  expect(done).not.toHaveBeenCalled()
})

test('global search ignores empty selections and aborts its stream and preview when closed', async () => {
  const pending = Promise.withResolvers<void>()
  const search = spyOn(grep, 'ripGrepStream').mockResolvedValueOnce(undefined)
    .mockImplementation(async (_, cwd, _signal, emit) => {
      emit([cwd + '/result.ts:1:xy'])
      await pending.promise
      emit([cwd + '/late.ts:2:xy'])
    })
  const read = spyOn(files, 'readFileInRange').mockImplementation(async () => {
    await pending.promise
    return preview('late preview')
  })
  const insert = mock()
  const done = mock(() => view.update(<Text>Closed</Text>))
  await using view = terminal(<GlobalSearchDialog onDone={done} onInsert={insert} />)
  await view.screen('Global Search')
  await view.press('x')
  await waitFor(() => search.mock.calls.length === 1)
  await view.screen('No matches')
  await view.press('\t', '\r', 'y')
  expect(done).not.toHaveBeenCalled()
  await view.screen('result.ts')
  await view.press('\x1b')
  await view.screen('Closed')
  pending.resolve()
  expect(search.mock.calls[1]?.[2].aborted).toBe(true)
  expect(read.mock.calls[0]?.[4]?.aborted).toBe(true)
  expect(insert).not.toHaveBeenCalled()
  expect(editor.openFileInExternalEditor).not.toHaveBeenCalled()
})

test('quick open drops the last selectable path while waiting for a new query and ignores late suggestions', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof suggestions.generateFileSuggestions>>>()
  const suggest = spyOn(suggestions, 'generateFileSuggestions').mockResolvedValue([])
    .mockResolvedValueOnce([{ id: 'file-a', displayText: 'old.ts' }])
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce([{ id: 'file-abc', displayText: 'current.ts' }])
  spyOn(files, 'readFileInRange').mockResolvedValue(preview('context'))
  const done = mock()
  const insert = mock()
  await using view = terminal(<QuickOpenDialog onDone={done} onInsert={insert} />)
  await view.screen('Start typing')
  await view.press('a')
  await view.screen('old.ts')
  await view.press('b')
  expect(suggest.mock.calls.map(([q]) => q)).toEqual(['a', 'ab'])
  await view.press('\r', '\t', 'c')
  await view.screen('current.ts')
  pending.resolve([{ id: 'file-ab', displayText: 'late.ts' }])
  await view.press('\x1b[Z')
  expect(suggest.mock.calls.map(([q]) => q)).toEqual(['a', 'ab', 'abc'])
  expect(editor.openFileInExternalEditor).not.toHaveBeenCalled()
  expect(insert.mock.calls).toEqual([['current.ts ']])
  expect(done).toHaveBeenCalledTimes(1)
})

test('quick open recovers after failed suggestions and a failed preview', async () => {
  spyOn(suggestions, 'generateFileSuggestions')
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValue([{ id: 'file-now', displayText: 'now.ts' }])
  spyOn(files, 'readFileInRange').mockRejectedValue(new Error('unavailable'))
  const done = mock()
  await using view = terminal(<QuickOpenDialog onDone={done} onInsert={mock()} />)
  await view.screen('Quick Open')
  await view.press('n')
  await view.screen('No matching files')
  await view.press('\t', 'o')
  await view.screen('(preview unavailable)')
  await view.press('\r')
  expect(editor.openFileInExternalEditor).toHaveBeenCalledWith(expect.stringMatching(/[/\\]now\.ts$/))
  expect(done).toHaveBeenCalledTimes(1)
})

test('quick open shows only the focused preview, filters directories and cancels pending reads', async () => {
  spyOn(suggestions, 'generateFileSuggestions').mockResolvedValue([
    { id: 'command-x', displayText: 'unrelated' }, { id: 'file-dir', displayText: 'folder' + sep },
    { id: 'file-one', displayText: 'one.ts' }, { id: 'file-two', displayText: 'two.ts' },
  ])
  const pending = Promise.withResolvers<files.ReadFileRangeResult>()
  const read = spyOn(files, 'readFileInRange').mockResolvedValueOnce(preview('first body')).mockReturnValue(pending.promise)
  const done = mock(() => view.update(<Text>Closed</Text>))
  await using view = terminal(<QuickOpenDialog onDone={done} onInsert={mock()} />)
  await view.screen('Quick Open')
  await view.press('t')
  expect(await view.screen('first body')).not.toMatch(/folder|unrelated/)
  await view.press('\x1b[A')
  const frame = await view.screen('loading')
  expect(frame).not.toContain('first body')
  await view.press('\x1b')
  await view.screen('Closed')
  pending.resolve(preview('late body'))
  expect(read.mock.calls[1]?.[4]?.aborted).toBe(true)
  expect(done).toHaveBeenCalledTimes(1)
})

test('session preview resumes the current log even if an earlier request for the same session finishes last', async () => {
  const first = log('old')
  const second = { ...first, customTitle: 'current', fullPath: '/fixture/current' }
  const late = Promise.withResolvers<LogOption>()
  const loaded = { ...second, gitBranch: 'current-branch' }
  const load = spyOn(sessions, 'loadFullLog').mockReturnValueOnce(late.promise).mockResolvedValue(loaded)
  const select = mock()
  await using view = terminal(<SessionPreview log={first} onExit={noop} onSelect={select} />)
  await view.screen('Loading session')
  view.update(<SessionPreview log={second} onExit={noop} onSelect={select} />)
  await view.screen('current-branch')
  late.resolve({ ...first, gitBranch: 'old-branch' })
  await Bun.sleep(0)
  await view.press('\r')
  expect(load.mock.calls).toEqual([[first], [second]])
  expect(select.mock.calls).toEqual([[loaded]])
})

test('a failed session preview keeps the selected lite row available and accepts Escape', async () => {
  const row = log('fixture')
  spyOn(sessions, 'loadFullLog').mockRejectedValue(new Error('unavailable'))
  const exit = mock()
  const select = mock()
  await using view = terminal(<SessionPreview log={row} onExit={exit} onSelect={select} />)
  await view.screen('Enter to resume')
  await view.press('\x1b')
  await waitFor(() => exit.mock.calls.length === 1)
  expect(exit).toHaveBeenCalledTimes(1)
  expect(select).not.toHaveBeenCalled()
})

test('local history uses prompt metadata without searching the body or invoking agentic search', async () => {
  const row = { ...log('Release notes'), customTitle: undefined }
  const body = spyOn(sessions, 'getFirstMeaningfulUserMessageTextContent').mockReturnValue('body only')
  const search = mock(async () => [])
  const select = mock()
  await using view = terminal(<LogSelector logs={[row]} maxHeight={32} onSelect={select} onAgenticSearch={search} />)
  await view.screen('Release notes')
  await view.press('/', 'body')
  expect(await view.screen('No matching sessions found.')).not.toContain('Release notes')
  await view.press('\x1b')
  await view.screen('Release notes')
  expect(body).not.toHaveBeenCalled()
  expect(search).not.toHaveBeenCalled()
  expect(select).not.toHaveBeenCalled()
})

test('an empty history filter cannot preview or rename the previously focused log', async () => {
  const load = spyOn(sessions, 'loadFullLog').mockImplementation(async row => row)
  const search = mock(async () => [])
  const select = mock()
  const cancel = mock()
  await using view = terminal(<LogSelector logs={[log('budget')]} maxHeight={32} onSelect={select}
    onCancel={cancel} onAgenticSearch={search} />)
  await view.screen('budget')
  await view.press('/', 'z', '\x1b[B', '\x16', '\x12', '\r', '\x1b')
  await waitFor(() => cancel.mock.calls.length > 0 || load.mock.calls.length > 0)
  expect(load).not.toHaveBeenCalled()
  expect(select).not.toHaveBeenCalled()
  expect(search).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
})

test('leaving a loading preview restores the filtered list and selects the current entry', async () => {
  const logs = [log('budget'), log('rainforest')]
  const pending = Promise.withResolvers<LogOption>()
  const load = spyOn(sessions, 'loadFullLog').mockReturnValue(pending.promise)
  const select = mock()
  await using view = terminal(<LogSelector logs={logs} maxHeight={32} onSelect={select} />)
  await view.screen('budget')
  await view.press('/', 'rain', '\x1b[B', '\x16')
  await view.screen('Loading session')
  await view.press('\x1b')
  expect(await view.screen('rainforest')).not.toContain('budget')
  pending.resolve(logs[1]!)
  await view.press('\r')
  expect(load.mock.calls).toEqual([[logs[1]]])
  expect(select.mock.calls).toEqual([[logs[1]]])
})

test('history preview uses the refreshed row when its focus ID is unchanged', async () => {
  const row = log('old title')
  const updated = { ...row, customTitle: 'updated title', gitBranch: 'updated-branch' }
  const load = spyOn(sessions, 'loadFullLog').mockImplementation(async item => item)
  const select = mock()
  await using view = terminal(<LogSelector logs={[row]} maxHeight={32} onSelect={select} />)
  await view.screen('old title')
  view.update(<LogSelector logs={[updated]} maxHeight={32} onSelect={select} />)
  await view.screen('updated title')
  await view.press('\x16')
  await waitFor(() => load.mock.calls.length > 0)
  expect(load.mock.calls).toEqual([[updated]])
  await view.screen('updated-branch')
  await view.press('\r')
  expect(select.mock.calls).toEqual([[updated]])
})

test('replacing the history during preview drops the old selection and leaves the new list usable', async () => {
  const pending = Promise.withResolvers<LogOption>()
  const old = log('old project')
  const current = log('current project')
  spyOn(sessions, 'loadFullLog').mockReturnValue(pending.promise)
  const select = mock()
  await using view = terminal(<LogSelector logs={[old]} maxHeight={32} onSelect={select} />)
  await view.screen('old project')
  await view.press('\x16')
  await view.screen('Loading session')
  view.update(<LogSelector logs={[current]} maxHeight={32} onSelect={select} />)
  await view.screen('current project')
  pending.resolve(old)
  await view.press('\r')
  expect(select.mock.calls).toEqual([[current]])
})

test('empty history still accepts Escape and never selects or previews anything', async () => {
  const cancel = mock()
  const select = mock()
  const load = spyOn(sessions, 'loadFullLog').mockImplementation(async item => item)
  await using view = terminal(<LogSelector logs={[]} maxHeight={32} onSelect={select} onCancel={cancel} />)
  await view.screen('No matching sessions found.')
  await view.press('\x16', '\x12', '\r', '\x1b')
  await waitFor(() => cancel.mock.calls.length > 0)
  expect(load).not.toHaveBeenCalled()
  expect(select).not.toHaveBeenCalled()
  expect(cancel).toHaveBeenCalledTimes(1)
})

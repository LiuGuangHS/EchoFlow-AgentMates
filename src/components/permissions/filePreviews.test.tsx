import '../../../preload.ts'
import { afterAll, beforeAll, expect, mock, type Mock, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import React from 'react'
import type { z } from 'zod/v4'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { createRoot, type Root } from '../../ink/root.js'
import { type AppState, AppStoreContext, getDefaultAppState } from '../../state/AppState.js'
import { createStore } from '../../state/store.js'
import type { AnyObject, Tool } from '../../Tool.js'
import { AskUserQuestionTool } from '../../tools/AskUserQuestionTool/AskUserQuestionTool.js'
import { BashTool, type BashToolInput } from '../../tools/BashTool/BashTool.js'
import { FileEditTool } from '../../tools/FileEditTool/FileEditTool.js'
import type { FileEdit } from '../../tools/FileEditTool/types.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import { NotebookEditTool } from '../../tools/NotebookEditTool/NotebookEditTool.js'
import type { NotebookContent } from '../../types/notebook.js'
import { getCliHighlightPromise, getLanguageName } from '../../utils/cliHighlight.js'
import { createAssistantMessage } from '../../utils/messages.js'
import type { PermissionExplanation } from '../../utils/permissions/permissionExplainer.js'
import { FileEditToolDiff } from '../FileEditToolDiff.js'
import { HighlightedCode } from '../HighlightedCode.js'
import { expectColorDiff, expectColorFile } from '../StructuredDiff/colorDiff.js'
import { PermissionExplainerContent } from './PermissionExplanation.js'
import { PermissionRequest, type PermissionRequestProps, type ToolUseConfirm } from './PermissionRequest.js'

const columns = 140
let home: string
const previous = {
  HOME: process.env.HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_CODE_SYNTAX_HIGHLIGHT: process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT,
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'file-previews-'))
  process.env.HOME = home
  process.env.CLAUDE_CONFIG_DIR = join(home, '.claude')
  // Use the CLI fallback even on machines with native syntax highlighting.
  process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT = '0'
})

afterAll(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(home, { recursive: true, force: true })
})

// Stop before Bun's test timeout so a missing frame or decision still unmounts Ink.
async function waitForUpdate(ready: () => boolean) {
  const deadline = Date.now() + 2000
  while (!ready() && Date.now() < deadline) await Bun.sleep(10)
}

// Ink writes complete frames to non-TTY output. Keep the root mounted while
// Suspense resolves, but never mix a placeholder into the resolved frame.
async function terminal() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(enabled: boolean) { this.isRaw = enabled },
  })
  const output = Object.assign(new PassThrough(), { columns, rows: 48, isTTY: false })
  const state = getDefaultAppState()
  const store = createStore<AppState>({ ...state, settings: { ...state.settings, syntaxHighlightingDisabled: false } })
  let app: Root
  try {
    app = await createRoot({
      stdin: input, stdout: output, stderr: output, exitOnCtrlC: false, patchConsole: false,
    })
  } catch (error) {
    input.destroy()
    output.destroy()
    throw error
  }
  let frame = ''
  output.setEncoding('utf8')
  output.on('data', (chunk: string) => {
    const text = Bun.stripANSI(chunk).trimEnd()
    if (text) frame = text
  })
  return {
    render(node: React.ReactNode) {
      app.render(<AppStoreContext.Provider value={store}>{node}</AppStoreContext.Provider>)
    },
    async screen(label: string) {
      await waitForUpdate(() => frame.includes(label))
      expect(frame).toContain(label)
      return frame
    },
    async press(key: string) {
      // Select registers its keyboard listener in a passive effect.
      await setImmediate()
      input.write(key)
    },
    async choose(key: string, onDone: Mock<() => void>) {
      await this.press(key)
      await waitForUpdate(() => onDone.mock.calls.length > 0)
      expect(onDone).toHaveBeenCalledTimes(1)
    },
    async [Symbol.asyncDispose]() {
      try {
        app.unmount()
        await app.waitUntilExit()
      } finally {
        input.destroy()
        output.destroy()
      }
    },
  }
}

function permission<Input extends AnyObject>(tool: Tool<Input>, input: z.infer<NoInfer<Input>>) {
  const toolUseContext = createToolUseContext(getDefaultAppState(), {
    tools: [tool], isNonInteractiveSession: false,
  })
  const toolUseID = 'preview-edit'
  const assistantMessage = createAssistantMessage({
    content: [{ type: 'tool_use', caller: { type: 'direct' }, id: toolUseID, name: tool.name, input }],
  })
  const onAllow = mock<ToolUseConfirm<Input>['onAllow']>()
  const onReject = mock<ToolUseConfirm<Input>['onReject']>()
  const props = {
    toolUseConfirm: {
      tool, input, toolUseContext, toolUseID, assistantMessage,
      description: 'Review edits',
      permissionResult: { behavior: 'ask', message: 'Approval required' },
      permissionPromptStartTimeMs: Date.now(),
      onAllow, onReject, onAbort: mock(), onUserInteraction: mock(),
      recheckPermission: async () => {},
    },
    toolUseContext,
    onDone: mock<() => void>(),
    onReject: mock(),
    verbose: true,
    workerBadge: undefined,
  } satisfies PermissionRequestProps<Input>
  return { node: <PermissionRequest {...props} />, confirm: props.toolUseConfirm, onAllow, onReject, onDone: props.onDone }
}

test('preview cleanup reports the original render failure from Ink', async () => {
  const failure = new Error('preview failed to render')
  function BrokenPreview(): never {
    throw failure
  }
  async function renderPreview() {
    await using view = await terminal()
    view.render(<BrokenPreview />)
  }
  await expect(renderPreview()).rejects.toBe(failure)
})

test('moving focus updates the question preview and submits only the selected annotation', async () => {
  const question = 'Which layout?'
  const choices = [
    { label: 'List', description: 'List view', preview: 'Compact rows' },
    { label: 'Grid', description: 'Grid view', preview: 'Wide columns 中文\nSecond row' },
  ]
  const request = permission(AskUserQuestionTool, {
    questions: [{ header: 'Layout', question, options: choices, multiSelect: false }],
  })
  await using view = await terminal()
  view.render(request.node)
  expect(await view.screen('Compact rows')).not.toContain('Second row')
  await view.press('\x1b[B')
  const preview = await view.screen('Second row')
  expect(preview).toContain('Wide columns 中文')
  expect(preview).not.toContain('Compact rows')
  expect(request.onAllow).not.toHaveBeenCalled()
  await view.choose('\r', request.onDone)
  expect(request.onAllow).toHaveBeenCalledTimes(1)
  expect(request.onAllow.mock.calls[0][0]).toMatchObject({
    answers: { [question]: 'Grid' },
    annotations: { [question]: { preview: choices[1].preview } },
  })
  expect(request.onReject).not.toHaveBeenCalled()
})

test('a rejected overwrite replaces the create preview with a diff against the file on disk', async () => {
  const path = join(home, 'status.txt')
  const original = 'header\nsaved status\n'
  await writeFile(path, original)
  await using view = await terminal()
  view.render(FileWriteTool.renderToolUseRejectedMessage(
    { file_path: path, content: 'header\nproposed status\n' }, { verbose: true },
  ))
  const frame = await view.screen('saved status')
  expect(frame).toContain('User rejected update to ' + path)
  expect(frame).not.toContain('User rejected write')
  expect(frame).toMatch(/2\s+-\s*saved status/)
  expect(frame).toMatch(/2\s+\+\s*proposed status/)
  expect(await readFile(path, 'utf8')).toBe(original)
})

test('a rejected replace-all preserves line numbers and both matches in its context window', async () => {
  const path = join(home, 'colors.txt')
  const original = 'outside window\r\n2\r\n3\r\n4\r\nheading\r\nred one\r\nred two\r\nend\r\n'
  await writeFile(path, original)
  await using view = await terminal()
  view.render(FileEditTool.renderToolUseRejectedMessage(
    { file_path: path, old_string: 'red', new_string: 'blue', replace_all: true },
    { columns, theme: 'dark', messages: [], tools: [FileEditTool], progressMessagesForMessage: [], verbose: true },
  ))
  const frame = await view.screen('blue two')
  expect(frame).toContain('User rejected update to ' + path)
  expect(frame).toContain('heading')
  expect(frame).not.toContain('outside window')
  expect(frame).toMatch(/6\s+-\s*red one/)
  expect(frame).toMatch(/7\s+-\s*red two/)
  expect(frame).toMatch(/6\s+\+\s*blue one/)
  expect(frame).toMatch(/7\s+\+\s*blue two/)
  expect(await readFile(path, 'utf8')).toBe(original)
})

test('a multi-edit preview applies edits in sequence and shows only their net effect', async () => {
  const path = join(home, 'review.txt')
  const original = 'version history\ndraft\n'
  await writeFile(path, original)
  const edits: FileEdit[] = [
    { old_string: 'draft', new_string: 'in review', replace_all: false },
    { old_string: 'in review', new_string: 'published', replace_all: false },
  ]
  await using view = await terminal()
  view.render(<FileEditToolDiff file_path={path} edits={edits} />)
  const frame = await view.screen('published')
  expect(frame).toContain('version history')
  expect(frame).toMatch(/2\s+-\s*draft/)
  expect(frame).toMatch(/2\s+\+\s*published/)
  expect(frame).not.toContain('in review')
  expect(await readFile(path, 'utf8')).toBe(original)
})

test('code and diff renderers keep source, gutters and wide text with the installed highlighter', async () => {
  const previous = process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT
  try {
    process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT = '1'
    const File = expectColorFile()
    const Diff = expectColorDiff()
    if (!File || !Diff) throw new Error('Missing color renderer')
    const source = 'const title = "中文"'
    const lines = new File(source, 'example.ts').render('dark', 80, false)
    if (!lines) throw new Error('Missing file preview')
    expect(lines).toHaveLength(1)
    expect(Bun.stripANSI(lines[0])).toBe(' 1 ' + source)
    expect(lines[0]).not.toEqual(new File(source, 'example.unknown').render('dark', 80, false)?.[0])
    const diff = new Diff({
      oldStart: 11, newStart: 11, oldLines: 1, newLines: 1,
      lines: ['-const title = "old"', '+' + source],
    }, null, 'example.ts').render('dark', 80, false)
    expect(diff?.map(line => Bun.stripANSI(line).trimEnd())).toEqual([' 11 -const title = "old"', ' 11 +' + source])
    await using view = await terminal()
    view.render(<HighlightedCode filePath="example.ts" width={80} code={source} />)
    expect(await view.screen('中文')).toContain(source)
    process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT = '0'
    expect(expectColorDiff()).toBeNull()
    expect(expectColorFile()).toBeNull()
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT
    else process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT = previous
  }
})

test('the shared CLI grammar registry preserves code fences and falls back for unknown languages', async () => {
  expect(await getCliHighlightPromise()).toBeNull()
  const previous = process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT
  try {
    process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT = '1'
    const highlighter = await getCliHighlightPromise()
    if (!highlighter) throw new Error('Missing CLI highlighter')
    expect(highlighter.supportsLanguage('ts')).toBe(true)
    const code = 'const a = "<&>"\n  return a\n'
    const highlighted = highlighter.highlight(code, { language: 'ts' })
    expect(Bun.stripANSI(highlighted)).toBe(code)
    expect(highlighter.supportsLanguage('missing-language')).toBe(false)
    expect(highlighter.highlight(code, { language: 'missing-language' })).toBe(code)
    expect(await getLanguageName('example.ts')).toBe('TypeScript')
    expect(await getLanguageName('example.missing-language')).toBe('unknown')
    expect(await getLanguageName('Makefile')).toBe('unknown')
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT
    else process.env.CLAUDE_CODE_SYNTAX_HIGHLIGHT = previous
  }
})

test('code preview preserves indentation and updates after the CLI highlighter settles', async () => {
  await using view = await terminal()
  view.render(<HighlightedCode filePath="example.ts" code={'if (ready) {\n\tstart()\n}'} />)
  expect(await view.screen('start()')).toContain('if (ready) {\n  start()\n}')
  await getCliHighlightPromise()
  view.render(<HighlightedCode filePath="example.ts" code={'while (queued) {\n\t\tflush()\n}'} />)
  const frame = await view.screen('flush()')
  expect(frame).toContain('while (queued) {\n    flush()\n}')
  expect(frame).not.toContain('start()')
})

test('notebook replacement locates the named cell and joins its source lines', async () => {
  const path = join(home, 'report.ipynb')
  const notebook: NotebookContent = {
    nbformat: 4, nbformat_minor: 5, metadata: {},
    cells: [
      { cell_type: 'markdown', id: 'intro', metadata: {}, source: 'unrelated cell' },
      {
        cell_type: 'code', id: 'report', metadata: {}, execution_count: null, outputs: [],
        source: ['total = 12\n', 'print(total)\n'],
      },
    ],
  }
  await writeFile(path, JSON.stringify(notebook))
  const request = permission(NotebookEditTool, NotebookEditTool.inputSchema.parse({
    notebook_path: path, cell_id: 'report', cell_type: 'code', new_source: 'total = 12\nprint(total * 2)\n',
  }))
  await using view = await terminal()
  view.render(request.node)
  const frame = await view.screen('print(total * 2)')
  expect(frame).toContain('Replace cell contents for cell report (code)')
  expect(frame).toContain('total = 12')
  expect(frame).toMatch(/2\s+-\s*print\(total\)/)
  expect(frame).toMatch(/2\s+\+\s*print\(total \* 2\)/)
  expect(frame).not.toContain('unrelated cell')
  expect(request.onAllow).not.toHaveBeenCalled()
})

test('notebook deletion previews the original source of a legacy positional cell', async () => {
  const path = join(home, 'legacy.ipynb')
  const notebook: NotebookContent = {
    nbformat: 4, nbformat_minor: 4, metadata: {},
    cells: [
      { cell_type: 'markdown', metadata: {}, source: 'keep this cell' },
      { cell_type: 'markdown', metadata: {}, source: 'remove this cell' },
    ],
  }
  await writeFile(path, JSON.stringify(notebook))
  const request = permission(NotebookEditTool, NotebookEditTool.inputSchema.parse({
    notebook_path: path, cell_id: 'cell-1', edit_mode: 'delete', new_source: '',
  }))
  await using view = await terminal()
  view.render(request.node)
  const frame = await view.screen('remove this cell')
  expect(frame).toContain('Delete cell for cell cell-1')
  expect(frame).toContain('Do you want to delete this cell from legacy.ipynb?')
  expect(frame).not.toContain('keep this cell')
  expect(request.onAllow).not.toHaveBeenCalled()
})

function sedInput(path: string) {
  return BashTool.inputSchema.parse({ command: "sed -i 's/draft/final/g' '" + path + "'" })
}

test.each(['once', 'session'])('sed approval (%s) passes the displayed substitution without executing it', async scope => {
  const path = join(home, 'release notes.txt')
  const original = 'draft and draft\r\nunchanged\r\n'
  await writeFile(path, original)
  const input = sedInput(path)
  const request = permission(BashTool, input)
  if (scope === 'session') delete request.confirm.assistantMessage.message.id
  await using view = await terminal()
  view.render(request.node)
  const frame = await view.screen('final and final')
  expect(frame).toContain('Do you want to make this edit to release notes.txt?')
  expect(frame).toMatch(/1\s+-\s*draft and draft/)
  expect(frame).toMatch(/1\s+\+\s*final and final/)
  expect(request.onAllow).not.toHaveBeenCalled()
  await view.choose(scope === 'session' ? '2' : '1', request.onDone)
  expect(request.onReject).not.toHaveBeenCalled()
  const approved = {
    ...input,
    _simulatedSedEdit: { filePath: path, newContent: 'final and final\nunchanged\n' },
  } satisfies BashToolInput
  if (scope === 'session') {
    expect(request.onAllow).toHaveBeenCalledTimes(1)
    expect(request.onAllow.mock.calls[0][0]).toStrictEqual(approved)
    expect(request.onAllow.mock.calls[0][1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ destination: 'session' }),
    ]))
  } else {
    expect(request.onAllow.mock.calls).toStrictEqual([[approved, [], undefined]])
  }
  expect(request.confirm.onAllow).toBe(request.onAllow)
  expect(request.confirm.input).toBe(input)
  expect(BashTool.inputSchema.safeParse(approved).success).toBe(false)
  expect(input).not.toHaveProperty('_simulatedSedEdit')
  expect(await readFile(path, 'utf8')).toBe(original)
})

test.each([
  { name: 'missing.txt', message: 'File does not exist', content: undefined },
  { name: 'unchanged.txt', message: 'Pattern did not match any content', content: 'already final\n' },
])('sed distinguishes $name and allows rejection without granting access', async ({ name, message, content }) => {
  const path = join(home, name)
  if (content !== undefined) await writeFile(path, content)
  const request = permission(BashTool, sedInput(path))
  await using view = await terminal()
  view.render(request.node)
  const frame = await view.screen(message)
  expect(frame).toContain('Do you want to make this edit to ' + name + '?')
  await view.choose('3', request.onDone)
  expect(request.onReject).toHaveBeenCalledTimes(1)
  expect(request.onAllow).not.toHaveBeenCalled()
  expect(request.confirm.onAllow).toBe(request.onAllow)
  if (content === undefined) expect(await Bun.file(path).exists()).toBe(false)
  else expect(await readFile(path, 'utf8')).toBe(content)
})

test('a pending explanation resolves to the risk and reasoning, then clears on an unavailable result', async () => {
  const explanation = Promise.withResolvers<PermissionExplanation | null>()
  await using view = await terminal()
  view.render(<PermissionExplainerContent visible promise={explanation.promise} />)
  await view.screen('Loading explanation…')
  explanation.resolve({
    riskLevel: 'HIGH', explanation: 'Overwrite saved changes.', reasoning: 'The file already exists.',
    risk: 'Local edits could be lost.',
  })
  const frame = await view.screen('High risk: Local edits could be lost.')
  expect(frame).toContain('Overwrite saved changes.')
  expect(frame).toContain('The file already exists.')
  expect(frame).not.toContain('Loading explanation')
  view.render(<PermissionExplainerContent visible promise={Promise.resolve(null)} />)
  const unavailable = await view.screen('Explanation unavailable')
  expect(unavailable).not.toContain('High risk')
  expect(unavailable).not.toContain('Overwrite saved changes.')
})

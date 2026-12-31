import { expect, mock, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createStore } from '../../state/store.js'
import type { ToolUseContext } from '../../Tool.js'
import type { NotebookCell, NotebookContent } from '../../types/notebook.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { createAssistantMessage } from '../../utils/messages.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { NotebookEditTool } from './NotebookEditTool.js'

function notebookContext(): ToolUseContext {
  const store = createStore(getDefaultAppState())
  return {
    options: {
      mainLoopModel: 'test-model',
      agentDefinitions: store.getState().agentDefinitions,
      commands: [],
      tools: [FileReadTool, NotebookEditTool],
      mcpClients: [],
      mcpResources: {},
      thinkingConfig: { type: 'disabled' },
      isNonInteractiveSession: true,
      debug: false,
      verbose: false,
    },
    readFileState: createFileStateCacheWithSizeLimit(),
    abortController: new AbortController(),
    messages: [],
    getAppState: store.getState,
    setAppState: store.setState,
    setInProgressToolUseIDs: mock<ToolUseContext['setInProgressToolUseIDs']>(),
    setResponseLength: mock<ToolUseContext['setResponseLength']>(),
    updateFileHistoryState: mock<ToolUseContext['updateFileHistoryState']>(),
    updateAttributionState: mock<ToolUseContext['updateAttributionState']>(),
  }
}

function editNotebook(input: Parameters<typeof NotebookEditTool.call>[0], context: ToolUseContext) {
  const toolUseId = crypto.randomUUID()
  const parent = createAssistantMessage({
    content: [{ type: 'tool_use', id: toolUseId, name: NotebookEditTool.name, input }],
  })
  return NotebookEditTool.call(input, { ...context, toolUseId }, hasPermissionsToUseTool, parent)
}

async function withNotebook(run: (path: string, context: ToolUseContext) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'notebook-edit-'))
  const previous = process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = '1'
  try {
    await run(join(root, 'sample.ipynb'), notebookContext())
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
    else process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = previous
    await rm(root, { recursive: true, force: true })
  }
}

async function replaceCell(
  original: NotebookCell,
  expected: NotebookCell,
  cellType?: 'code' | 'markdown',
) {
  await withNotebook(async (path, context) => {
    const neighbor: NotebookCell = {
      id: 'next', cell_type: 'code', source: ['print(1)'], metadata: {},
      execution_count: 7, outputs: [{ output_type: 'stream', text: ['1'] }],
    }
    const notebook: NotebookContent = {
      nbformat: 4,
      nbformat_minor: original.id ? 5 : 4,
      metadata: { language_info: { name: 'julia' }, extension: { enabled: true } },
      cells: [original, neighbor],
    }
    const content = JSON.stringify(notebook)
    await writeFile(path, content)
    const read = { file_path: path }
    const edit = NotebookEditTool.inputSchema.parse({
      notebook_path: path,
      cell_id: original.id ?? 'cell-0',
      edit_mode: 'replace',
      cell_type: cellType,
      new_source: expected.source,
    })
    expect(await NotebookEditTool.validateInput(edit, context)).toMatchObject({ result: false, errorCode: 9 })
    await FileReadTool.call(read, context)
    expect(await NotebookEditTool.validateInput(edit, context)).toEqual({ result: true })
    const { data } = await editNotebook(edit, context)
    expect(data.error).toBe('')
    expect(data.language).toBe('julia')
    expect(data.original_file).toBe(content)
    expect(data.updated_file).toBe(await readFile(path, 'utf8'))
    expect(JSON.parse(data.updated_file)).toEqual({ ...notebook, cells: [expected, neighbor] })
    expect(data.cell_id).toBe(edit.cell_id)
    expect(data.cell_type).toBe(expected.cell_type)
    expect(NotebookEditTool.outputSchema.safeParse(data).success).toBe(true)
    const reread = await FileReadTool.call(read, context)
    expect(reread.data).toMatchObject({
      type: 'notebook',
      file: { cells: [
        { cell_id: edit.cell_id, cellType: expected.cell_type, source: expected.source },
        { cell_id: 'next', execution_count: 7 },
      ] },
    })
  })
}

const legacy = { metadata: { tags: ['keep'] }, extension: { value: 42 } }
const identified = { ...legacy, id: 'stable-id' }

test.each([
  { missing: 'metadata', header: {} },
  { missing: 'language name', header: { metadata: { language_info: { vendor: 'keep' } } } },
])('editing with no $missing defaults to Python and preserves CRLF and extension fields', async ({ header }) => {
  await withNotebook(async (path, context) => {
    const cell: NotebookCell = {
      ...identified, cell_type: 'code', source: 'old', execution_count: 7,
      outputs: [{ output_type: 'stream', text: 'old output' }],
    }
    const neighbor: NotebookCell = { id: 'next', cell_type: 'raw', source: ['keep'], metadata: { custom: true } }
    const notebook = {
      nbformat: 4, nbformat_minor: 5, ...header, extension: { custom: true }, cells: [cell, neighbor],
    }
    const content = JSON.stringify(notebook, null, 1)
    await writeFile(path, content.replaceAll('\n', '\r\n'))
    const edit = NotebookEditTool.inputSchema.parse({
      notebook_path: path, cell_id: cell.id, edit_mode: 'replace', new_source: 'x = 1',
    })
    expect(await NotebookEditTool.validateInput(edit, context)).toMatchObject({ result: false, errorCode: 9 })
    await FileReadTool.call({ file_path: path }, context)
    expect(await NotebookEditTool.validateInput(edit, context)).toEqual({ result: true })
    const { data } = await editNotebook(edit, context)
    expect(data.error).toBe('')
    expect(data.language).toBe('python')
    expect(data.original_file).toBe(content)
    expect(JSON.parse(data.updated_file)).toEqual({
      ...notebook,
      cells: [{ ...cell, source: 'x = 1', execution_count: null, outputs: [] }, neighbor],
    })
    expect(await readFile(path, 'utf8')).toBe(data.updated_file.replaceAll('\n', '\r\n'))
    const reread = await FileReadTool.call({ file_path: path }, context)
    expect(reread.data).toMatchObject({
      type: 'notebook',
      file: { cells: [{ cell_id: cell.id, source: 'x = 1', language: 'python' }, { cell_id: 'next' }] },
    })
  })
})

test('reading a notebook without metadata keeps an explicit Edit denial in force', async () => {
  await withNotebook(async (path, context) => {
    const source = JSON.stringify({ nbformat: 4, nbformat_minor: 4, cells: [] })
    await writeFile(path, source)
    await FileReadTool.call({ file_path: path }, context)
    context.setAppState(state => ({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { session: ['Edit(//**/sample.ipynb)'] },
      },
    }))
    const edit = NotebookEditTool.inputSchema.parse({
      notebook_path: path, cell_type: 'code', edit_mode: 'insert', new_source: 'x = 1',
    })
    expect(await NotebookEditTool.checkPermissions(edit, context)).toMatchObject({
      behavior: 'deny', decisionReason: { type: 'rule' },
    })
    expect(await readFile(path, 'utf8')).toBe(source)
  })
})

test('conversion fails without rewriting a notebook if the target ID disappeared after validation', async () => {
  await withNotebook(async (path, context) => {
    const notebook: NotebookContent = {
      nbformat: 4, nbformat_minor: 5, metadata: {},
      cells: [{ ...identified, cell_type: 'markdown', source: '# Original' }],
    }
    await writeFile(path, JSON.stringify(notebook))
    await FileReadTool.call({ file_path: path }, context)
    const edit = NotebookEditTool.inputSchema.parse({
      notebook_path: path, cell_id: identified.id, edit_mode: 'replace', cell_type: 'code', new_source: 'x = 1',
    })
    expect(await NotebookEditTool.validateInput(edit, context)).toEqual({ result: true })
    const revised = JSON.stringify({ ...notebook, cells: [] })
    await writeFile(path, revised)
    const { data } = await editNotebook(edit, context)
    expect(data.error).toContain(identified.id)
    expect(await readFile(path, 'utf8')).toBe(revised)
  })
})

test('markdown to code initializes execution state and preserves the cell identity and extensions', async () => {
  const note = { ...identified, attachments: { 'plot.png': { 'image/png': 'aGVsbG8=' } } }
  await replaceCell(
    { ...note, cell_type: 'markdown', source: ['# Notes'] },
    { ...note, cell_type: 'code', source: 'x = 1', execution_count: null, outputs: [] },
    'code',
  )
})

test('code to markdown removes execution fields without assigning an ID to a legacy cell', async () => {
  await replaceCell(
    {
      ...legacy, cell_type: 'code', source: 'x', execution_count: 2,
      outputs: [{ output_type: 'stream', text: 'old' }],
    },
    { ...legacy, cell_type: 'markdown', source: '# Result' },
    'markdown',
  )
})

test('editing code saved by an older conversion repairs its missing execution state', async () => {
  await replaceCell(
    { ...legacy, cell_type: 'code', source: 'x' },
    { ...legacy, cell_type: 'code', source: 'y', execution_count: null, outputs: [] },
  )
})

test('omitting the cell type retains markdown and its attachments in the file and result', async () => {
  const note = { ...identified, attachments: { 'plot.png': { 'image/png': 'aGVsbG8=' } } }
  await replaceCell(
    { ...note, cell_type: 'markdown', source: '# Original' },
    { ...note, cell_type: 'markdown', source: '# Revised' },
  )
})

test('editing a legacy markdown conversion clears its stale execution fields', async () => {
  await replaceCell(
    { ...legacy, cell_type: 'markdown', source: 'old', execution_count: null, outputs: [] },
    { ...legacy, cell_type: 'markdown', source: 'new' },
  )
})

test('existing raw cells remain raw on source edits but are not an insert option', async () => {
  expect(NotebookEditTool.inputSchema.safeParse({
    notebook_path: '/tmp/example.ipynb', edit_mode: 'insert', cell_type: 'raw', new_source: 'raw',
  }).success).toBe(false)
  await replaceCell(
    { ...identified, cell_type: 'raw', source: 'old' },
    { ...identified, cell_type: 'raw', source: 'new' },
  )
})

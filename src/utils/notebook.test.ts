import { afterEach, beforeEach, expect, expectTypeOf, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../state/AppStateStore.js'
import { FileReadTool } from '../tools/FileReadTool/FileReadTool.js'
import type {
  NotebookCell,
  NotebookCellOutput,
  NotebookContent,
} from '../types/notebook.js'
import { mapNotebookCellsToToolResult, readNotebook } from './notebook.js'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'notebook-read-'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

async function writeNotebook(cells: NotebookCell[]) {
  const path = join(directory, 'sample.ipynb')
  const notebook: NotebookContent = {
    nbformat: 4,
    nbformat_minor: 4,
    metadata: { language_info: { name: 'julia' } },
    cells,
  }
  await writeFile(path, JSON.stringify(notebook))
  return path
}

test('notebook reads normalize multiline sources and keep output order across image blocks', async () => {
  type ErrorOutput = Extract<NotebookCellOutput, { output_type: 'error' }>
  expectTypeOf<Omit<ErrorOutput, 'traceback'>>().not.toExtend<NotebookCellOutput>()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const path = await writeNotebook([
    { cell_type: 'markdown', metadata: {}, source: ['# ', 'Plot'] },
    { cell_type: 'raw', metadata: {}, source: 'notes' },
    {
      id: 'plot',
      cell_type: 'code',
      metadata: {},
      source: ['x = 1\n', 'plot(x)'],
      execution_count: 3,
      outputs: [
        { output_type: 'stream', name: 'stdout', text: ['o', 'k'] },
        {
          output_type: 'execute_result',
          execution_count: 3,
          metadata: {},
          data: { 'text/plain': ['x=', '1'] },
        },
        {
          output_type: 'display_data',
          metadata: {},
          data: { 'image/png': `${png.slice(0, 32)}\n${png.slice(32)}` },
        },
        { output_type: 'error', ename: 'Error', evalue: 'failed', traceback: ['one', 'two'] },
      ],
    },
  ])
  const cells = await readNotebook(path)
  expect(cells.map(cell => cell.cell_id)).toEqual(['cell-0', 'cell-1', 'plot'])
  expect(cells[0]?.source).toBe('# Plot')
  expect(cells[1]?.language).toBeUndefined()
  expect(cells[2]).toMatchObject({ source: 'x = 1\nplot(x)', language: 'julia', execution_count: 3 })
  const result = mapNotebookCellsToToolResult(cells, 'read-plot')
  expect(result.tool_use_id).toBe('read-plot')
  expect(result.content).toEqual([
    { type: 'text', text: expect.stringContaining('ok\n\nx=1') },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } },
    { type: 'text', text: '\nError: failed\none\ntwo' },
  ])
})

test('a notebook without metadata uses Python for both full and targeted reads', async () => {
  const path = join(directory, 'legacy.ipynb')
  const source = JSON.stringify({
    nbformat: 4,
    nbformat_minor: 5,
    cells: [{ id: 'run', cell_type: 'code', metadata: { custom: true }, source: 'x = 1' }],
  })
  await writeFile(path, source)
  const original = { ...process.env }
  try {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, createSandboxedTestEnvironment(directory, {
      PATH: original.PATH ?? '',
      CLAUDE_CODE_SIMPLE: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
    }, original))
    const context = createToolUseContext(getDefaultAppState())
    const { data } = await FileReadTool.call({ file_path: path }, context)
    const cells = await readNotebook(path, 'run')
    expect(cells).toMatchObject([{ cell_id: 'run', language: 'python' }])
    expect(data).toMatchObject({ type: 'notebook', file: { cells } })
    expect(FileReadTool.mapToolResultToToolResultBlockParam(data, 'read').content).toEqual([
      { type: 'text', text: '<cell id="run">x = 1</cell id="run">' },
    ])
    expect(await readFile(path, 'utf8')).toBe(source)
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env, original)
  }
})

test('a missing notebook still reports the filesystem error', async () => {
  await expect(readNotebook(join(directory, 'missing.ipynb'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('rendering cells without a language omits the optional tag and keeps cell order', () => {
  expect(mapNotebookCellsToToolResult([], 'empty').content).toEqual([])
  const result = mapNotebookCellsToToolResult([
    { cell_id: 'intro', cellType: 'markdown', source: 'Notes' },
    { cell_id: 'run', cellType: 'code', source: 'x = 1' },
    { cell_id: 'plot', cellType: 'code', language: 'julia', source: 'plot(x)' },
  ], 'read')
  expect(result.content).toEqual([{
    type: 'text',
    text: '<cell id="intro"><cell_type>markdown</cell_type>Notes</cell id="intro">\n' +
      '<cell id="run">x = 1</cell id="run">\n' +
      '<cell id="plot"><language>julia</language>plot(x)</cell id="plot">',
  }])
})

test('reads code cells saved without execution state after conversion from markdown', async () => {
  const path = await writeNotebook([
    { cell_type: 'code', source: 'y = 3', metadata: {} },
  ])
  const [cell] = await readNotebook(path)
  expect(cell).toMatchObject({ cellType: 'code', cell_id: 'cell-0', source: 'y = 3', language: 'julia' })
  expect(cell?.execution_count).toBeUndefined()
  expect(cell?.outputs).toBeUndefined()
})

test('only a targeted read includes oversized output and requires an existing cell ID', async () => {
  const text = 'x'.repeat(10_001)
  const path = await writeNotebook([
    {
      id: 'long',
      cell_type: 'code',
      metadata: {},
      source: 'print(x)',
      execution_count: null,
      outputs: [{ output_type: 'stream', name: 'stdout', text }],
    },
  ])
  const [summary] = await readNotebook(path)
  const [target] = await readNotebook(path, 'long')
  expect(summary?.outputs?.[0]?.text).toContain('Outputs are too large')
  expect(target?.outputs?.[0]?.text).toBe(text)
  await expect(readNotebook(path, 'missing')).rejects.toThrow('Cell with ID "missing" not found')
})

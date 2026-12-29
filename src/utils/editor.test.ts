import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Ink from '../ink/ink.js'
import instances from '../ink/instances.js'
import {
  buildEditorCommand,
  classifyGuiEditor,
  getExternalEditor,
  openFileInExternalEditor,
} from './editor.js'

test('getExternalEditor finds an executable on PATH without Bun.which or a shell lookup tool', () => {
  const directory = mkdtempSync(join(tmpdir(), '编辑器 bin-'))
  try {
    writeFileSync(join(directory, 'vi'), '', { mode: 0o700 })
    const child = Bun.spawnSync({
      cmd: [process.execPath, '--no-env-file', '--no-install', '-e', `
        Object.defineProperty(Bun, 'which', { value: undefined })
        const { getExternalEditor } = await import('./editor.ts')
        console.log(getExternalEditor())
      `],
      cwd: import.meta.dir,
      env: {
        ...process.env,
        HOME: directory,
        CLAUDE_CONFIG_DIR: join(directory, '.claude'),
        PATH: directory,
        VISUAL: '',
        EDITOR: '',
      },
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    expect(child.stdout.toString().trim()).toBe(
      process.platform === 'win32' ? 'start /wait notepad' : 'vi',
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('classifyGuiEditor uses the executable basename, including quoted Windows paths', () => {
  expect(classifyGuiEditor('"C:\\Program Files\\编辑器\\Code.exe" --wait')).toBe('code')
  expect(classifyGuiEditor('"/opt/code tools/nvim" --clean')).toBeUndefined()
  expect(classifyGuiEditor('start /wait notepad')).toBeUndefined()
})

test('an existing absolute editor path can include a literal apostrophe without whitespace', () => {
  const directory = mkdtempSync(join(tmpdir(), "O'Connor-"))
  try {
    const editor = makeEditor(directory, 'nvim')
    expect(buildEditorCommand(editor, 'a b.txt', 42)).toEqual({ file: editor, args: ['+42', 'a b.txt'] })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('buildEditorCommand keeps the prompt wait flag and the file as separate arguments', () => {
  expect(buildEditorCommand('code -w', '中文 文件.txt')).toEqual({
    file: 'code',
    args: ['-w', '中文 文件.txt'],
  })
  expect(buildEditorCommand('subl --wait', '中文 文件.txt', 42)).toEqual({
    file: 'subl',
    args: ['--wait', '中文 文件.txt:42'],
  })
  expect(buildEditorCommand('"unfinished editor', 'file')).toBeUndefined()
})

test('Windows editor paths keep backslashes, a quoted profile and line arguments', () => {
  const file = 'C:\\项目 目录\\计划 (草稿).txt'
  expect(buildEditorCommand('"C:\\Program Files\\工具\\Code.cmd" --profile "日常 工作"', file, 12))
    .toEqual({
      file: 'C:\\Program Files\\工具\\Code.cmd',
      args: ['--profile', '日常 工作', '-g', `${file}:12`],
    })
  expect(buildEditorCommand('"C:\\Program Files\\工具\\Vim.exe" -R', file, 12))
    .toEqual({
      file: 'C:\\Program Files\\工具\\Vim.exe',
      args: ['-R', '+12', file],
    })
})

test.if(process.platform === 'win32')('Windows default waits for Notepad without adding a line number', () => {
  expect(buildEditorCommand('start /wait notepad', '中文 文件.txt', 42)).toEqual({
    file: 'notepad.exe',
    args: ['中文 文件.txt'],
  })
})

function makeEditor(directory: string, name: string) {
  const windows = process.platform === 'win32'
  const executable = join(directory, windows ? `${name}.cmd` : name)
  const script = windows
    ? `@"${process.execPath}" --no-env-file --no-install "%~f0.js" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" --no-env-file --no-install "$0.js" "$@"\n`
  writeFileSync(executable, script, { mode: 0o700 })
  writeFileSync(`${executable}.js`, `
    import { renameSync, writeFileSync } from 'node:fs'
    const args = process.argv.slice(2)
    const output = process.argv[1] + '.json'
    writeFileSync(output + '.tmp', JSON.stringify(args))
    renameSync(output + '.tmp', output)
    if (args.includes('--cancel')) process.exit(7)
  `)
  return executable
}

function openWith(editor: string, file: string) {
  const previous = getExternalEditor.cache
  try {
    getExternalEditor.cache = new Map([[undefined, editor]])
    return openFileInExternalEditor(file, 12)
  } finally {
    getExternalEditor.cache = previous
  }
}

test('GUI editor receives the original executable, flags and a single goto target', async () => {
  const directory = mkdtempSync(join(tmpdir(), '编辑器 bin-'))
  try {
    const editor = makeEditor(directory, 'code-insiders')
    const file = join(directory, '项目 草稿.txt')
    expect(openWith(`"${editor}"  --wait --profile="日常 工作"`, file)).toBe(true)
    const output = `${editor}.js.json`
    const deadline = Date.now() + 3000
    while (!existsSync(output) && Date.now() < deadline) await Bun.sleep(10)
    expect(JSON.parse(readFileSync(output, 'utf8'))).toEqual([
      '--wait', '--profile=日常 工作', '-g', `${file}:12`,
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a missing GUI executable does not report a successful launch', () => {
  const directory = mkdtempSync(join(tmpdir(), 'missing-editor-'))
  try {
    expect(openWith(join(directory, 'code'), join(directory, 'file'))).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('terminal editor keeps quoted arguments and restores Ink on exit and cancellation', () => {
  const directory = mkdtempSync(join(tmpdir(), '编辑器 bin-'))
  const previous = instances.get(process.stdout)
  const screens: string[] = []
  try {
    const editor = makeEditor(directory, 'nvim')
    const file = join(directory, '中文 文件.txt')
    instances.set(process.stdout, {
      enterAlternateScreen() { screens.push('enter') },
      exitAlternateScreen() { screens.push('exit') },
    } as Ink)
    expect(openWith(`"${editor}" -c 'set number'`, file)).toBe(true)
    expect(JSON.parse(readFileSync(`${editor}.js.json`, 'utf8'))).toEqual([
      '-c', 'set number', '+12', file,
    ])
    expect(openWith(`"${editor}" --cancel`, file)).toBe(false)
    expect(openWith(editor, file)).toBe(true)
    expect(screens).toEqual(['enter', 'exit', 'enter', 'exit', 'enter', 'exit'])
  } finally {
    if (previous) instances.set(process.stdout, previous)
    else instances.delete(process.stdout)
    rmSync(directory, { recursive: true, force: true })
  }
})

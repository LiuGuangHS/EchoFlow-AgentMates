import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Ink from '../ink/ink.js'
import instances from '../ink/instances.js'
import { getExternalEditor } from './editor.js'
import { editFileInEditor } from './promptEditor.js'

function withPromptEditor(run: (root: string, file: string, calls: string[]) => void) {
  const root = mkdtempSync(join(tmpdir(), 'prompt editor-'))
  const previousInk = instances.get(process.stdout)
  const previousCache = getExternalEditor.cache
  const previousPath = process.env.PATH
  try {
    const calls: string[] = []
    instances.set(process.stdout, {
      enterAlternateScreen() { calls.push('enter') },
      exitAlternateScreen() { calls.push('exit') },
      pause() { calls.push('pause') },
      suspendStdin() { calls.push('suspend') },
      resumeStdin() { calls.push('stdin') },
      resume() { calls.push('resume') },
    } as Ink)
    const file = join(root, '计划 $HOME (草稿).txt')
    writeFileSync(file, 'original')
    run(root, file, calls)
  } finally {
    getExternalEditor.cache = previousCache
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
    if (previousInk) instances.set(process.stdout, previousInk)
    else instances.delete(process.stdout)
    rmSync(root, { recursive: true, force: true })
  }
}

test('prompt editor reads back the exact file and restores Ink on cancellation', () => {
  withPromptEditor((root, file, calls) => {
    const script = join(root, 'edit file.js')
    writeFileSync(script, `
      const [action, target] = process.argv.slice(2)
      if (action === 'cancel') process.exit(7)
      await Bun.write(target, action)
    `)
    const command = `"${process.execPath}" --no-env-file --no-install "${script}"`
    getExternalEditor.cache = new Map([[undefined, command + ' "保存 文本"']])
    expect(editFileInEditor(file)).toEqual({ content: '保存 文本' })
    getExternalEditor.cache = new Map([[undefined, command + ' cancel']])
    const result = editFileInEditor(file)
    expect(result.content).toBeNull()
    expect(result.error).toEndWith('exited with code 7')
    expect(calls).toEqual(['enter', 'exit', 'enter', 'exit'])
  })
})

function makeGuiEditor(root: string, editor: string) {
  const windows = process.platform === 'win32'
  const executable = join(root, windows ? editor + '.cmd' : editor)
  const script = join(root, 'gui.js')
  writeFileSync(script, `
    const args = process.argv.slice(2)
    const target = args.pop()
    if (args.includes('--cancel')) process.exit(7)
    if (args.includes('-w') || args.includes('--wait')) {
      await Bun.write(target, args.join('\\n'))
    }
  `)
  writeFileSync(executable, windows
    ? `@"${process.execPath}" --no-env-file --no-install "${script}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" --no-env-file --no-install "${script}" "$@"\n`,
  { mode: 0o700 })
  return executable
}

test('prompt GUI editors receive their wait flags before resuming Ink', () => {
  withPromptEditor((root, file, calls) => {
    process.env.PATH = root
    for (const [editor, flag] of [['code', '-w'], ['subl', '--wait']] as const) {
      makeGuiEditor(root, editor)
      getExternalEditor.cache = new Map([[undefined, editor]])
      expect(editFileInEditor(file)).toEqual({ content: flag })
      expect(calls.splice(0)).toEqual(['pause', 'suspend', 'stdin', 'resume'])
    }
  })
})

test('prompt editor waits once for a quoted GUI path with a profile', () => {
  withPromptEditor((root, file, calls) => {
    const executable = makeGuiEditor(root, 'code')
    const editor = `"${executable}" --profile "日常 工作"`
    getExternalEditor.cache = new Map([[undefined, editor]])
    expect(editFileInEditor(file)).toEqual({ content: '-w\n--profile\n日常 工作' })
    expect(calls.splice(0)).toEqual(['pause', 'suspend', 'stdin', 'resume'])
    getExternalEditor.cache = new Map([[undefined, editor + ' --wait']])
    expect(editFileInEditor(file)).toEqual({ content: '--profile\n日常 工作\n--wait' })
    expect(calls).toEqual(['pause', 'suspend', 'stdin', 'resume'])
  })
})

test('prompt editor reports the executable name and restores Ink on GUI cancellation', () => {
  withPromptEditor((root, file, calls) => {
    const executable = makeGuiEditor(root, 'code')
    getExternalEditor.cache = new Map([[undefined, `"${executable}" --cancel`]])
    expect(editFileInEditor(file)).toEqual({ content: null, error: 'VS Code exited with code 7' })
    expect(calls).toEqual(['pause', 'suspend', 'stdin', 'resume'])
  })
})

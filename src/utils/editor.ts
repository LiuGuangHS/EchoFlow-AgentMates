import { execa } from 'execa'
import { accessSync, constants, statSync } from 'fs'
import memoize from 'lodash-es/memoize.js'
import { delimiter, isAbsolute, join, win32 } from 'path'
import instances from '../ink/instances.js'
import { hasMalformedTokens, tryParseShellCommand } from './bash/shellQuote.js'
import { logForDebugging } from './debug.js'
import { execSync_DEPRECATED } from './execSyncWrapper.js'

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function isCommandAvailable(command: string): boolean {
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function') {
    return !!Bun.which(command)
  }
  const directories = (process.env.PATH ?? '/usr/bin:/bin').split(delimiter)
  return directories.some(directory => isExecutableFile(join(directory, command)))
}

// GUI editors that open in a separate window and can be spawned detached
// without fighting the TUI for stdin. VS Code forks (cursor, windsurf, codium)
// are listed explicitly since none contain 'code' as a substring.
const GUI_EDITORS = [
  'code',
  'cursor',
  'windsurf',
  'codium',
  'subl',
  'atom',
  'gedit',
  'notepad++',
  'notepad',
]

// Editors that accept +N as a goto-line argument. The Windows default
// ('start /wait notepad') does not — notepad treats +42 as a filename.
const PLUS_N_EDITORS = /\b(vi|vim|nvim|nano|emacs|pico|micro|helix|hx)\b/i

// VS Code and forks use -g file:line. subl uses bare file:line (no -g).
const VSCODE_FAMILY = new Set(['code', 'cursor', 'windsurf', 'codium'])
const WINDOWS_EDITOR = 'start /wait notepad'

function editorArguments(editor: string): string[] {
  if (isAbsolute(editor) && /\s/.test(editor) && isExecutableFile(editor)) {
    return [editor]
  }
  const command =
    process.platform === 'win32' ? editor.replaceAll('\\', '\\\\') : editor
  const parsed = tryParseShellCommand(command, key => `$${key}`)
  if (
    !parsed.success ||
    !parsed.tokens.every((token): token is string => typeof token === 'string') ||
    hasMalformedTokens(command, parsed.tokens)
  ) {
    return []
  }
  return parsed.tokens
}

function guiFamilyForBinary(binary: string): string | undefined {
  const base = win32.basename(binary).toLowerCase()
  return GUI_EDITORS.find(family => base.includes(family))
}

/**
 * Classify the editor as GUI or not. Returns the matched GUI family name
 * for goto-line argv selection, or undefined for terminal editors.
 * Note: this is classification only — spawn the user's actual binary, not
 * this return value, so `code-insiders` / absolute paths are preserved.
 *
 * Uses basename so /home/alice/code/bin/nvim doesn't match 'code' via the
 * directory component. code-insiders → still matches 'code', /usr/bin/code →
 * 'code' → matches.
 */
export function classifyGuiEditor(editor: string): string | undefined {
  return guiFamilyForBinary(editorArguments(editor)[0] ?? '')
}

/**
 * Build goto-line argv for a GUI editor. VS Code family uses -g file:line;
 * subl uses bare file:line; others don't support goto-line.
 */
function guiGotoArgv(
  guiFamily: string,
  filePath: string,
  line: number | undefined,
): string[] {
  if (!line) return [filePath]
  if (VSCODE_FAMILY.has(guiFamily)) return ['-g', `${filePath}:${line}`]
  if (guiFamily === 'subl') return [`${filePath}:${line}`]
  return [filePath]
}

export function buildEditorCommand(
  editor: string,
  filePath: string,
  line?: number,
): { file: string; args: string[] } | undefined {
  if (!editor || editor.includes('\0') || !filePath || filePath.includes('\0')) {
    return undefined
  }
  if (process.platform === 'win32' && editor === WINDOWS_EDITOR) {
    return { file: 'notepad.exe', args: [filePath] }
  }
  const [file, ...args] = editorArguments(editor)
  if (!file) return undefined
  const guiFamily = guiFamilyForBinary(file)
  if (guiFamily) {
    args.push(...guiGotoArgv(guiFamily, filePath, line))
  } else {
    if (line && PLUS_N_EDITORS.test(win32.basename(file))) args.push(`+${line}`)
    args.push(filePath)
  }
  return { file, args }
}

/**
 * Launch a file in the user's external editor.
 *
 * For GUI editors (code, subl, etc.): spawns detached — the editor opens
 * in a separate window and Claude Code stays interactive.
 *
 * For terminal editors (vim, nvim, nano, etc.): blocks via Ink's alt-screen
 * handoff until the editor exits. This is the same dance as editFileInEditor()
 * in promptEditor.ts, minus the read-back.
 *
 * Returns true if the editor was launched, false if no editor is available.
 */
export function openFileInExternalEditor(
  filePath: string,
  line?: number,
): boolean {
  const editor = getExternalEditor()
  if (!editor) return false
  const command = buildEditorCommand(editor, filePath, line)
  if (!command) return false

  if (editor !== WINDOWS_EDITOR && guiFamilyForBinary(command.file)) {
    try {
      const child = execa(command.file, command.args, {
        detached: true,
        shell: false,
        stdio: 'ignore',
        windowsHide: false,
      })
      void child.catch(error =>
        logForDebugging(`editor spawn failed: ${error}`, { level: 'error' }),
      )
      if (!child.pid) return false
      child.unref()
      return true
    } catch (error) {
      logForDebugging(`editor spawn failed: ${error}`, { level: 'error' })
      return false
    }
  }

  // Terminal editor — needs alt-screen handoff since it takes over the
  // terminal. Blocks until the editor exits.
  const inkInstance = instances.get(process.stdout)
  if (!inkInstance) return false
  inkInstance.enterAlternateScreen()
  try {
    execSync_DEPRECATED(command.file, command.args, { stdio: 'inherit' })
    return true
  } catch (error) {
    logForDebugging(`editor spawn failed: ${error}`, { level: 'error' })
    return false
  } finally {
    inkInstance.exitAlternateScreen()
  }
}

export const getExternalEditor = memoize((): string | undefined => {
  // Prioritize environment variables
  if (process.env.VISUAL?.trim()) {
    return process.env.VISUAL.trim()
  }

  if (process.env.EDITOR?.trim()) {
    return process.env.EDITOR.trim()
  }

  if (process.platform === 'win32') {
    return WINDOWS_EDITOR
  }

  // Search for available editors in order of preference
  const editors = ['code', 'vi', 'nano']
  return editors.find(command => isCommandAvailable(command))
})

import { normalizeGraphPath } from './module-graph'

export function parseGitPaths(bytes: Uint8Array) {
  let content: string
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error('Invalid NUL-delimited Git paths: expected a readable UTF-8 file.')
  }
  if (content === '') return []
  if (!content.endsWith('\0')) throw new Error('Invalid NUL-delimited Git paths: missing final NUL.')
  const files = content.slice(0, -1).split('\0')
  // Reject legal POSIX filenames that the module graph would silently rewrite.
  if (files.some(file => !file || normalizeGraphPath(file) !== file)) {
    throw new Error('Invalid NUL-delimited Git paths: normalization would lose a filename.')
  }
  return files
}

async function git(args: string[], allowMissingRef = false) {
  const proc = Bun.spawn(['git', ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (code !== 0 && !(allowMissingRef && code === 1)) {
    throw new Error(`git ${args.join(' ')} failed: ${stderr.trim()}`)
  }
  return stdout
}

async function resolveCommit(ref: string, optional = false) {
  const bytes = await git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], optional)
  return new TextDecoder().decode(bytes).trim()
}

async function diff(...args: string[]) {
  return parseGitPaths(await git(['diff', '--no-renames', '--name-only', '-z', ...args, '--']))
}

function unique(files: string[]) {
  return [...new Set(files.filter(Boolean))]
}

export async function localChangedFiles() {
  const staged = await diff('--cached')
  const unstaged = await diff()
  const untracked = parseGitPaths(await git(['ls-files', '-z', '--others', '--exclude-standard']))
  return unique([...staged, ...unstaged, ...untracked])
}

export async function changedFilesForLocalPrCheck(explicitFiles: string[] = []) {
  if (explicitFiles.length > 0) {
    return unique(explicitFiles)
  }

  const localFiles = await localChangedFiles()
  const explicitBase = process.env.PR_BASE_REF?.trim()
  if (!explicitBase) {
    const branch = await git(['branch', '--show-current'])
    if (!branch.length && localFiles.length > 0) return localFiles
    if (!await resolveCommit('HEAD', true)) return localFiles
  }

  const base = explicitBase
    ? await resolveCommit(explicitBase)
    : await resolveCommit('origin/main', true) || await resolveCommit('main')
  const committed = await diff(`${base}...HEAD`)
  return unique([...committed, ...localFiles])
}

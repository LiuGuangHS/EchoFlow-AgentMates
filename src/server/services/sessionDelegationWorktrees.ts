import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { DelegationWorktree } from '../../shared/sessionDelegation.js'
import { ApiError } from '../middleware/errorHandler.js'
import { gitPathKey, readWorkspaceGit, readWorkspaceGitHead } from './workspaceGit.js'

async function checkout(directory: string) {
  const result = await readWorkspaceGit(directory, [
    'rev-parse', '--show-toplevel', '--absolute-git-dir', '--path-format=absolute', '--git-common-dir',
  ])
  if (result.code || result.truncated) return null
  const paths = result.stdout.trimEnd().split(/\r?\n/)
  if (paths.length !== 3 || !paths.every(isAbsolute)) return null
  const [root, gitDir, common] = await Promise.all(paths.map(path => realpath(path)))
  return { root: root!, gitDir: gitDir!, common: gitPathKey(common!) }
}

function contains(root: string, directory: string) {
  const path = relative(root, directory)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

async function inspectWorktree(path: string, common: string, occupied: string[]): Promise<DelegationWorktree> {
  const unavailable = { path, branch: null, available: false, reason: 'unavailable' } as const
  const target = await checkout(path)
  if (!target || target.common !== common || gitPathKey(target.root) !== gitPathKey(path) ||
      gitPathKey(dirname(target.gitDir)) !== gitPathKey(join(common, 'worktrees'))) return unavailable
  const owned = await lstat(join(target.gitDir, 'echoflow-session')).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  const head = await readWorkspaceGitHead(path)
  if (head.state !== 'ok') return unavailable
  const info = { path, branch: head.branch, revision: head.revision }
  if (owned || occupied.some(directory => contains(path, directory))) {
    return { ...info, available: false, reason: 'occupied' }
  }
  const status = await readWorkspaceGit(path, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'])
  if (status.code || status.truncated) return unavailable
  if (status.stdout) return { ...info, available: false, reason: 'dirty' }
  return { ...info, available: true }
}

export async function delegationWorktrees(source: string, occupied: string[], selected?: string, proposedDir?: string) {
  const caller = await checkout(source)
  if (!caller) return []
  if (proposedDir && (await checkout(proposedDir))?.common !== caller.common) return []
  const list = await readWorkspaceGit(source, ['worktree', 'list', '--porcelain', '-z'], 2_000_000)
  if (list.code || list.truncated) throw ApiError.conflict('Cannot verify repository worktrees')
  const worktrees: DelegationWorktree[] = []
  for (const record of list.stdout.split('\0\0')) {
    const [location, ...fields] = record.split('\0')
    if (!location?.startsWith('worktree ')) continue
    const path = location.slice('worktree '.length)
    if (!isAbsolute(path) || (selected && path !== selected) || gitPathKey(path) === gitPathKey(caller.root) ||
        gitPathKey(join(path, '.git')) === caller.common || fields.includes('bare')) continue
    if (fields.some(field => field === 'locked' || field.startsWith('locked '))) {
      worktrees.push({ path, branch: null, available: false, reason: 'locked' })
      continue
    }
    try {
      worktrees.push(await inspectWorktree(path, caller.common, occupied))
    } catch {
      worktrees.push({ path, branch: null, available: false, reason: 'unavailable' })
    }
  }
  return worktrees
}

export function requireDelegationWorktree(worktrees: DelegationWorktree[], path: string, revision?: string) {
  const candidate = worktrees.find(item => item.path === path)
  if (!candidate?.available || !candidate.revision) {
    throw ApiError.conflict('Cannot reuse this worktree: ' + (candidate?.reason ?? 'unavailable'))
  }
  if (revision !== undefined && candidate.revision !== revision) throw ApiError.conflict('The selected worktree changed')
  return { worktreePath: candidate.path, worktreeRevision: candidate.revision }
}

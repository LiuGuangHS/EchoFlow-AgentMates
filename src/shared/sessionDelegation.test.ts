import { expect, test } from 'bun:test'
import { resolveWorktreeSelection } from './sessionDelegation'

test('a detached worktree keeps the exact path and revision reviewed before the next scan', () => {
  const path = '/repo/评审 A'
  const revision = 'a'.repeat(64)
  const tree = { path, branch: null, available: true, revision }
  const choice = resolveWorktreeSelection(tree)
  tree.revision = 'b'.repeat(64)
  expect(choice).toStrictEqual({ selection: { worktreePath: path, worktreeRevision: revision } })
})

test('an unavailable checkout keeps its refusal reason even when a revision is known', () => {
  const tree = { path: '/repo/task', branch: 'feature', available: false, revision: 'a'.repeat(64) }
  for (const reason of ['locked', 'occupied', 'dirty'] as const) {
    expect(resolveWorktreeSelection({ ...tree, reason })).toStrictEqual({ reason })
  }
  expect(resolveWorktreeSelection({ ...tree, available: true, revision: '' })).toStrictEqual({ reason: 'unavailable' })
})

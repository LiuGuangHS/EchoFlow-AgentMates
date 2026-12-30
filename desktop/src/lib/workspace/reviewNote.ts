import { parseWorkspaceDiff, type WorkspaceDiffRow } from '@/components/workspace/workspaceDiffModel'
import { reviewSourceKey, type WorkspaceReviewSource } from '@/lib/workspace/types'
import type { WorkspaceChatReference } from '@/stores/workspaceChatContextStore'
import type { WorkspaceReviewEntry } from '@/stores/workspaceReviewStore'

export type ReviewNoteStatus =
  | 'draft' | 'queued' | 'sending' | 'delivered' | 'unknown' | 'failed'
  | 'pending' | 'resolved' | 'stale'

export type ReviewLocation = {
  snapshot: string
  hunkId: string
  lineStart: number
  lineEnd: number
}

export type ReviewReference = WorkspaceChatReference & ReviewLocation & {
  kind: 'code-comment'
  version: number
  source: WorkspaceReviewSource
  diffSide: 'old' | 'new'
  quote: string
  note: string
}

export type WorkspaceReviewNote = ReviewReference & {
  status: ReviewNoteStatus
  updatedAt: number
  queueId?: string
  deliveryId?: string
  messageUuid?: string
  // A whole CLI batch may be consumed before the first active status.
  startingBatch?: ReadonlySet<string>
  // A late input receipt can prove delivery after a stop or a socket gap,
  // but a future, unrelated completion must never verify that turn.
  turnOutcome?: 'failed' | 'unknown'
  // The submitted snapshot and range above never change. A refreshed diff
  // can supply a different, verified location, or no unique match.
  location?: ReviewLocation | null
  checkedSnapshot?: string
  previous?: WorkspaceReviewNote
}

export function isReviewReference(ref: WorkspaceChatReference): ref is ReviewReference {
  return ref.kind === 'code-comment' && !!ref.source && !!ref.snapshot && !!ref.version &&
    !!ref.diffSide && !!ref.hunkId && !!ref.lineStart && !!ref.lineEnd &&
    typeof ref.quote === 'string' && !!ref.note
}

export function needsReview(note: WorkspaceReviewNote) {
  return note.status === 'pending' || note.status === 'stale'
}

export function deliveredReviewNote(note: WorkspaceReviewNote): WorkspaceReviewNote {
  return {
    ...note, status: note.turnOutcome === 'failed' ? 'failed' : 'delivered',
    queueId: undefined, previous: undefined, updatedAt: Date.now(),
  }
}

export function reviewLocation(note: WorkspaceReviewNote) {
  return note.location === undefined ? note : note.location
}

// Match whole lines on the original side, including unchanged lines available
// on the left in split mode. Hunk ordinals alone are not stable across edits.
export function relocateReviewNote(
  note: ReviewReference,
  rows: WorkspaceDiffRow[],
  snapshot: string,
): ReviewLocation | null {
  if (!note.quote.trim()) return null
  const lines = note.quote.split('\n')
  if (lines.length !== note.lineEnd - note.lineStart + 1) return null
  const coordinate = note.diffSide === 'old' ? 'oldLine' : 'newLine'
  const side = rows.filter(row => row.selectable && row[coordinate] !== null)
  let match: ReviewLocation | null = null
  for (const [index, row] of side.entries()) {
    const start = row[coordinate]
    if (start === null || !row.hunkId || row.text !== lines[0]) continue
    if (!lines.every((text, offset) => {
      const next = side[index + offset]
      return next?.hunkId === row.hunkId && next[coordinate] === start + offset && next.text === text
    })) continue
    if (match) return null
    match = {
      snapshot, lineStart: start, lineEnd: start + lines.length - 1,
      hunkId: `${reviewSourceKey(note.source)}:${row.hunkId}`,
    }
  }
  return match
}

export function refreshReviewLocation(
  note: WorkspaceReviewNote,
  entry: WorkspaceReviewEntry,
): WorkspaceReviewNote {
  const status = entry.status
  if (!status || entry.loading || entry.error || entry.stale || status.state !== 'ok') return note
  // Cancelling a draft or its queued send restores the original submission.
  if (note.previous) {
    const previous = refreshReviewLocation(note.previous, entry)
    if (previous !== note.previous) note = { ...note, previous }
  }
  if (note.status === 'resolved' || note.checkedSnapshot === status.snapshot) return note
  const snapshot = status.snapshot
  const file = status.files.find(item => item.path === note.path &&
    !(item.status === 'deleted' && note.diffSide === 'new'))
  const diff = entry.diffsByPath[note.path]
  let location: ReviewLocation | null | undefined
  if (snapshot !== note.snapshot) {
    if (file && !file.binary && !file.conflicted && !file.statsTruncated && !diff) return note
    location = null
    if (file && file.oldPath === note.oldPath && !file.binary && !file.conflicted && !file.statsTruncated &&
        diff?.state === 'ok' && diff.path === note.path && diff.snapshot === snapshot &&
        reviewSourceKey(diff.source) === reviewSourceKey(note.source) &&
        !diff.binary && !diff.partial && !diff.truncated && diff.diff) {
      const files = parseWorkspaceDiff(diff.diff)
      if (files.length === 1) location = relocateReviewNote(note, files[0]!.rows, snapshot)
    }
  }
  return {
    ...note, location, checkedSnapshot: snapshot,
    status: needsReview(note) ? (location === null ? 'stale' : 'pending') : note.status,
  }
}

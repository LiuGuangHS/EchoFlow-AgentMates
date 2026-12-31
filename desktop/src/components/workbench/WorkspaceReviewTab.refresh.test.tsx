import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { reviewApi, type ReviewDiffResult, type ReviewStatusResult } from '@/api/review'
import { sessionsApi } from '@/api/sessions'
import { useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'
import { useWorkspaceReviewStore } from '@/stores/workspaceReviewStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { WorkspaceReviewTab } from './WorkspaceReviewTab'

const sessionId = 'review-refresh'
const path = 'src/feature.ts'
const source = { kind: 'unstaged' } as const
const diff = `--- a/${path}\n+++ b/${path}\n@@ -4 +7 @@\n-before\n+after\n`
const status: ReviewStatusResult = {
  state: 'ok', source, snapshot: 'v1', untracked: [],
  files: [{ path, status: 'modified', additions: 1, deletions: 1, binary: false, staged: false, unstaged: true, conflicted: false }],
  totals: { additions: 1, deletions: 1, files: 1 },
}
const original: ReviewDiffResult = { state: 'ok', source, path, diff, snapshot: 'v1' }
const editor = () => screen.queryByRole('textbox', { name: 'Review comment' })

beforeEach(() => {
  vi.spyOn(reviewApi, 'getRevision').mockRejectedValue(new Error('Offline revision probe'))
  useWorkspaceStore.setState({ bySession: {} })
  useWorkspaceReviewStore.setState({ byKey: {} })
  useWorkspaceChatContextStore.setState(useWorkspaceChatContextStore.getInitialState(), true)
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const pairedId = 'f9678a7f-08ee-42df-a83e-b1c652868df9'
const fileTab = { kind: 'file', id: 'phone-file', path: '', dock: 'side', preview: true, createdAt: 0 } as const

it('opens only the selected paired patch with line numbers and no Git, PR or comment actions', async () => {
  vi.stubEnv('MODE', 'phone-workspace')
  useWorkspaceChatContextStore.getState().addReference(pairedId, {
    kind: 'code-comment', source, snapshot: 'v1', path, name: 'feature.ts', hunkId: 'unstaged:file-0-hunk-0',
    lineStart: 4, lineEnd: 4, diffSide: 'old', quote: 'before', note: 'existing draft',
  })
  const other = 'src/second.ts'
  const file = status.files[0]!
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValue({
    ...status, readOnly: false,
    git: { state: 'ok', headSha: 'abcdef012345', branch: 'topic', repository: 'example/repo', revision: 'git-1' },
    files: [file, { ...file, path: other }, { ...file, path: '../outside' }, { ...file, oldPath: '/tmp/other', path: 'rename' }],
  })
  const read = vi.spyOn(reviewApi, 'getDiff').mockImplementation(async (_id, _source, target) => ({
    ...original, path: target, diff: diff.replaceAll(path, target),
  }))
  const view = render(<WorkspaceReviewTab sessionId={pairedId} tab={fileTab} isPhoneCurrent={() => true} />)
  const first = await screen.findByRole('button', { name: path + ' diff' })
  expect(screen.getByText('topic')).toBeVisible()
  expect(screen.queryByText('existing draft')).toBeNull()
  expect(screen.queryByRole('button', { name: /Pull request|Check PR|Stage file|Discard changes|Stage all/i })).toBeNull()
  expect(screen.queryByRole('tree')).toBeNull()
  expect(screen.queryByText('../outside')).toBeNull()
  expect(screen.queryByText('rename')).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent(/outside the workspace/i)
  expect(read).not.toHaveBeenCalled()
  fireEvent.click(first)
  const patch = await screen.findByRole('grid', { name: path + ' diff' })
  expect(patch).toHaveTextContent('before')
  expect(patch.querySelector('[data-row-text="after"]')?.closest('[role="row"]')?.querySelector('[data-diff-line-number="new"]'))
    .toHaveTextContent('7')
  expect(patch.querySelector('button')).toBeNull()
  fireEvent.click(screen.getAllByRole('button', { name: 'Mark as viewed' })[0]!)
  expect(first).toHaveAttribute('aria-expanded', 'true')
  fireEvent.click(screen.getByRole('button', { name: other + ' diff' }))
  await screen.findByRole('grid', { name: other + ' diff' })
  expect(screen.queryByRole('grid', { name: path + ' diff' })).toBeNull()
  expect(read.mock.calls.map(call => call[2])).toEqual([path, other])
  expect(useWorkspaceStore.getState().bySession[pairedId]).toBeUndefined()
  view.unmount()
  expect(useWorkspaceChatContextStore.getState().referencesBySession[pairedId]).toMatchObject([{ note: 'existing draft' }])
  expect(read.mock.calls[0]![4]?.signal?.aborted).toBe(true)
  expect(useWorkspaceReviewStore.getState().getEntry(pairedId, source).status).toBeNull()
})

it('keeps the last paired patch visible while offline and hides it after access is withdrawn', async () => {
  vi.stubEnv('MODE', 'phone-workspace')
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status)
    .mockRejectedValueOnce(new Error('Host unavailable')).mockRejectedValueOnce(new ApiError(403, {}))
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValue(original)
  render(<WorkspaceReviewTab sessionId={pairedId} tab={fileTab} isPhoneCurrent={() => true} />)
  fireEvent.click(await screen.findByRole('button', { name: path + ' diff' }))
  expect(await screen.findByRole('grid')).toHaveTextContent('before')
  const refresh = screen.getByTestId('workspace-review-refresh')
  fireEvent.click(refresh)
  expect(await screen.findByRole('alert')).toHaveTextContent(/refresh failed/i)
  expect(screen.getByRole('grid')).toHaveTextContent('before')
  expect(screen.getByRole('button', { name: 'Copy path' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Mark as viewed' })).toBeDisabled()
  fireEvent.click(refresh)
  await waitFor(() => expect(screen.queryByRole('grid')).toBeNull())
  expect(screen.queryByText(path)).toBeNull()
  expect(screen.getByRole('alert')).toHaveTextContent('Unable to load this comparison.')
})

it('keeps a paired comparison editable during IME selection and allows ordinary Escape', async () => {
  vi.stubEnv('MODE', 'phone-workspace')
  const read = vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status)
    .mockResolvedValue({ ...status, source: { kind: 'commit', commit: 'abc1234' } })
  render(<WorkspaceReviewTab sessionId={pairedId} tab={fileTab} isPhoneCurrent={() => true} />)
  await screen.findByRole('button', { name: path + ' diff' })
  const trigger = screen.getByTestId('workspace-review-source')
  const edit = () => {
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitem', { name: 'View commit…' }))
    return screen.getByRole('textbox', { name: 'Commit reference' })
  }
  const field = edit()
  field.focus()
  fireEvent.compositionStart(field)
  fireEvent.change(field, { target: { value: 'abc1234' } })
  fireEvent.keyDown(field, { key: 'Escape' })
  expect(field).toHaveFocus()
  fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
  fireEvent.keyDown(field, { key: 'Enter' })
  fireEvent.compositionEnd(field)
  fireEvent.keyDown(field, { key: 'Escape', keyCode: 229 })
  fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 })
  expect(field).toBeVisible()
  expect(read).toHaveBeenCalledOnce()
  fireEvent.keyDown(field, { key: 'Enter' })
  await waitFor(() => expect(field).not.toBeInTheDocument())
  expect(read).toHaveBeenCalledTimes(2)
  expect(read.mock.calls[1]?.[1]).toEqual({ kind: 'commit', commit: 'abc1234' })
  fireEvent.keyDown(edit(), { key: 'Escape' })
  expect(trigger).toHaveFocus()
  expect(screen.queryByRole('textbox', { name: 'Commit reference' })).toBeNull()
})

it('describes a paired diff error only while its failed preview is expanded', async () => {
  vi.stubEnv('MODE', 'phone-workspace')
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValue(status)
  const read = vi.spyOn(reviewApi, 'getDiff').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(original)
  render(<WorkspaceReviewTab sessionId={pairedId} tab={fileTab} isPhoneCurrent={() => true} />)
  const toggle = await screen.findByRole('button', { name: path + ' diff' })
  fireEvent.click(toggle)
  const alert = await screen.findByRole('alert')
  toggle.focus()
  expect(toggle).toHaveFocus()
  expect(toggle).toHaveAttribute('aria-describedby', alert.id)
  expect(toggle).toHaveAccessibleDescription('Unable to load this comparison.')
  fireEvent.click(toggle)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(toggle).not.toHaveAttribute('aria-describedby')
  fireEvent.click(toggle)
  expect(toggle).toHaveAccessibleDescription('Unable to load this comparison.')
  fireEvent.click(screen.getByTestId('workspace-review-refresh'))
  expect(await screen.findByRole('grid')).toHaveTextContent('after')
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: path + ' diff' })).not.toHaveAttribute('aria-describedby')
})

it('limits paired commit lookups to object IDs and drops the old lookup on comparison change', async () => {
  vi.stubEnv('MODE', 'phone-workspace')
  const read = vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status)
  render(<WorkspaceReviewTab sessionId={pairedId} tab={fileTab} isPhoneCurrent={() => true} />)
  await screen.findByRole('button', { name: path + ' diff' })
  fireEvent.click(screen.getByTestId('workspace-review-source'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'View commit…' }))
  const field = screen.getByRole('textbox', { name: 'Commit reference' })
  fireEvent.change(field, { target: { value: 'HEAD~1' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(read).toHaveBeenCalledTimes(1)
  expect(field).toHaveAttribute('aria-invalid', 'true')
  let finish!: (result: ReviewStatusResult) => void
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce({ ...status, source: { kind: 'staged' } })
  fireEvent.change(field, { target: { value: 'abc1234' } })
  fireEvent.keyDown(field, { key: 'Enter' })
  expect(read).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByTestId('workspace-review-source'))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Staged' }))
  await act(async () => finish({ ...status, source: { kind: 'commit', commit: 'abc1234fff' } }))
  expect(read.mock.calls[1]![2]?.signal?.aborted).toBe(true)
  expect(screen.getByTestId('workspace-review-source')).toHaveTextContent('Staged')
  expect(screen.queryByRole('textbox', { name: 'Commit reference' })).toBeNull()
  expect(useWorkspaceReviewStore.getState().getEntry(pairedId, { kind: 'commit', commit: 'abc1234' }).status).toBeNull()
})

function review(session: string, kind: 'git' | 'turn') {
  const target = kind === 'git' ? source : { kind: 'turn' as const, turnKey: 'm1', userMessageIndex: 0 }
  const id = useWorkspaceStore.getState().openTarget(session, { kind: 'review', source: target, path })!
  const tab = useWorkspaceStore.getState().getTab(session, id)
  if (tab?.kind !== 'review') throw new Error('Expected a review tab')
  return <WorkspaceReviewTab sessionId={session} tab={tab} />
}

async function startComment(kind: 'git' | 'turn') {
  render(review(sessionId, kind))
  fireEvent.click(await screen.findByRole('button', { name: `Comment on ${path} old line 4` }))
  fireEvent.change(editor()!, { target: { value: 'pending note' } })
  await act(async () => { fireEvent.click(screen.getByTestId('workspace-review-refresh')) })
}

async function submitReviewNote() {
  render(review(sessionId, 'git'))
  fireEvent.click(await screen.findByRole('button', { name: `Comment on ${path} old line 4` }))
  fireEvent.change(editor()!, { target: { value: 'Please explain this removal' } })
  fireEvent.keyDown(editor()!, { key: 'Enter', ctrlKey: true })
  expect(screen.getByText('Draft')).toBeVisible()
  const context = useWorkspaceChatContextStore.getState()
  const submitted = context.referencesBySession[sessionId]!
  expect(submitted[0]).toMatchObject({ version: 1, snapshot: 'v1', source, quote: 'before' })
  act(() => {
    context.submitReferences(sessionId, submitted, { deliveryId: 'send-1' })
    context.confirmReviewDelivery(sessionId, 'send-1')
  })
  expect(screen.getByText('Delivered')).toBeVisible()
  act(() => context.completeReviewTurn(sessionId))
  expect(screen.getByText('Ready to verify')).toBeVisible()
  return context
}

it('reopens the matching collapsed review from the inbox and reveals the original row', async () => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValue(status)
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValue(original)
  const context = await submitReviewNote()
  const summary = screen.getByText('Review comments (1)')
  fireEvent.click(summary)
  const row = screen.getByRole('button', { name: `Comment on ${path} old line 4` }).closest('[data-diff-row-id]')!
  const scroll = vi.fn()
  Object.defineProperty(row, 'scrollIntoView', { value: scroll })
  act(() => { context.openPendingReview(sessionId) })
  expect(summary.closest('details')).toHaveAttribute('open')
  expect(scroll).toHaveBeenCalledWith({ block: 'center' })
})

it('keeps matching review comments distinguishable and restores focus within the resolved row', async () => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValue(status)
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValue(original)
  const context = useWorkspaceChatContextStore.getState()
  for (const snapshot of ['same-prefix-aaa', 'same-prefix-bbb']) {
    context.addReference(sessionId, {
      kind: 'code-comment', path, name: 'feature.ts', source, snapshot, hunkId: 'hunk-1',
      diffSide: 'old', lineStart: 4, lineEnd: 4, note: 'Please explain this removal', quote: 'before',
    })
  }
  context.submitReferences(sessionId, useWorkspaceChatContextStore.getState().referencesBySession[sessionId]!, { deliveryId: 'send-1' })
  context.confirmReviewDelivery(sessionId, 'send-1')
  context.completeReviewTurn(sessionId)
  render(review(sessionId, 'git'))
  await screen.findByRole('button', { name: `Comment on ${path} old line 4` })
  expect(screen.getByText(/Snapshot same-prefix-aaa/)).toBeVisible()
  expect(screen.getByText(/Snapshot same-prefix-bbb/)).toBeVisible()
  const resolve = screen.getAllByRole('button', { name: 'Mark resolved' })[1]!
  resolve.focus()
  fireEvent.click(resolve)
  expect(screen.getAllByRole('button', { name: `${path} · old L4` })[1]).toHaveFocus()
  expect(context.getPendingReviewCount(sessionId)).toBe(1)
})

it('reveals the whole follow-up form and returns focus to its trigger when cancelled', async () => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValue(status)
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValue(original)
  await submitReviewNote()
  const followUp = screen.getByRole('button', { name: 'Follow up' })
  const scroll = vi.fn()
  const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
  try {
    fireEvent.click(followUp)
    const question = screen.getByRole('textbox', { name: 'Follow-up question' })
    const submit = screen.getByRole('button', { name: 'Add to chat draft' })
    expect(question).toHaveFocus()
    expect(scroll.mock.contexts.some(element =>
      element instanceof HTMLElement && element.contains(question) && element.contains(submit),
    )).toBe(true)
    scroll.mockClear()
    fireEvent.change(question, { target: { value: 'Check again' } })
    expect(scroll).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(followUp).toHaveFocus()
    fireEvent.click(followUp)
    expect(screen.getByRole('textbox', { name: 'Follow-up question' })).toHaveValue('')
  } finally {
    if (previous) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previous)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})

it('relocates a unique old-side quote and adds the follow-up to the chat as a new version', async () => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status).mockResolvedValue({ ...status, snapshot: 'v2' })
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValueOnce(original).mockResolvedValue({
    ...original, snapshot: 'v2', diff: diff.replace('-4', '-12'),
  })
  const context = await submitReviewNote()
  fireEvent.click(screen.getByTestId('workspace-review-refresh'))
  const link = await screen.findByRole('button', { name: `${path} · old L12` })
  const expectedRow = screen.getByRole('button', { name: `Comment on ${path} old line 12` }).closest('[data-diff-row-id]')!
  const scroll = vi.fn()
  Object.defineProperty(expectedRow, 'scrollIntoView', { value: scroll })
  fireEvent.click(link)
  expect(scroll).toHaveBeenCalledWith({ block: 'center' })
  expect(screen.getByText(/Original quote/)).toHaveTextContent('old L4')
  fireEvent.click(screen.getByRole('button', { name: 'Follow up' }))
  const add = screen.getByRole('button', { name: 'Add to chat draft' })
  expect(add).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox', { name: 'Follow-up question' }), { target: { value: 'What about the caller?' } })
  add.focus()
  fireEvent.click(add)
  expect(screen.getByRole('button', { name: `${path} · old L12` })).toHaveFocus()
  expect(context.getPendingReviewCount(sessionId)).toBe(0)
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toMatchObject([{
    note: 'What about the caller?', source, snapshot: 'v2', version: 2, lineStart: 12, quote: 'before',
  }])
  expect(screen.getByText('Draft')).toBeVisible()
})

it.each(['ambiguous', 'absent', 'partial'] as const)('keeps the original quote for manual acceptance when the new diff is %s', async kind => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status).mockResolvedValue({
    ...status, snapshot: 'v2', files: kind === 'absent' ? [] : status.files,
  })
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValueOnce(original).mockResolvedValue({
    ...original, snapshot: 'v2', partial: kind === 'partial',
    diff: kind === 'ambiguous' ? diff + '@@ -9 +10 @@\n-before\n+other\n' : diff,
  })
  const context = await submitReviewNote()
  fireEvent.click(screen.getByTestId('workspace-review-refresh'))
  expect(await screen.findByText('Outdated location')).toBeVisible()
  expect(screen.getByRole('button', { name: `${path} · old L4` })).toBeDisabled()
  expect(context.getPendingReviewCount(sessionId)).toBe(1)
  fireEvent.click(screen.getByText(/Original quote/))
  expect(screen.getByText('before', { selector: 'pre' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Mark resolved' }))
  expect(screen.getByText('Resolved')).toBeVisible()
  expect(screen.getByText(/Original quote/)).toHaveFocus()
  expect(context.getPendingReviewCount(sessionId)).toBe(0)
})

it.each(['same text', 'new lines'])('retains only the text of an old-side draft across snapshots with %s', async change => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status).mockResolvedValue({ ...status, snapshot: 'v2' })
  let finish!: (diff: ReviewDiffResult) => void
  const pending = new Promise<ReviewDiffResult>(resolve => { finish = resolve })
  const read = vi.spyOn(reviewApi, 'getDiff').mockResolvedValueOnce(original).mockReturnValue(pending)
  await startComment('git')
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  expect(editor()).toBeNull()
  expect(screen.queryByRole('button', { name: `Comment on ${path} old line 4` })).toBeNull()
  const line = change === 'same text' ? 4 : 9
  await act(async () => finish({ ...original, snapshot: 'v2', diff: diff.replace('-4', `-${line}`) }))
  expect(editor()).toBeNull()
  expect(screen.getByText('Diff changed. Select lines again to submit this comment.')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: `Comment on ${path} old line ${line}` }))
  expect(editor()).toHaveValue('pending note')
  fireEvent.keyDown(editor()!, { key: 'Enter', ctrlKey: true })
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toEqual([
    expect.objectContaining({ path, diffSide: 'old', lineStart: line, lineEnd: line, quote: 'before', note: 'pending note' }),
  ])
})

it('isolates the same path and snapshot across sessions when the tab is reused', async () => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValue(status)
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValue(original)
  const { rerender } = render(review(sessionId, 'git'))
  const line = () => screen.findByRole('button', { name: `Comment on ${path} old line 4` })
  fireEvent.click(await line())
  fireEvent.change(editor()!, { target: { value: 'private draft' } })
  rerender(review('another-session', 'git'))
  fireEvent.click(await line())
  expect(editor()).toHaveValue('')
  expect(useWorkspaceChatContextStore.getState().referencesBySession).toEqual({})
})

it('stages the exact second visible hunk when a changed line contains a header after CR', async () => {
  const header = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`
  const first = '@@ -1 +1 @@\n-old\n+example\r@@ -42 +42 @@\n'
  const second = '@@ -9,2 +9 @@ function\n-old A\r\n-old B\r\n+final\n\\ No newline at end of file'
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValue({ ...status, writeSnapshot: 'write-v1' })
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValue({ ...original, diff: header + first + second })
  const stage = vi.spyOn(reviewApi, 'stageHunk').mockResolvedValue({ state: 'ok', snapshot: 'v2', results: [] })
  render(review(sessionId, 'git'))
  const actions = await screen.findAllByRole('button', { name: 'Stage hunk' })
  expect(actions).toHaveLength(2)
  expect(actions[1]!.closest('[data-diff-hunk-separator]')).toHaveTextContent('9–10 → 9 function')
  await act(async () => { fireEvent.click(actions[1]!) })
  expect(stage).toHaveBeenCalledWith(sessionId, { source, snapshot: 'write-v1', patch: header + second })
})

it('keeps the original line and draft after retrying the same recorded turn', async () => {
  vi.spyOn(sessionsApi, 'getTurnCheckpoints').mockResolvedValue({ checkpoints: [{
    target: { targetUserMessageId: 'm1', userMessageIndex: 0, userMessageCount: 1 },
    code: { available: true, filesChanged: [path], insertions: 1, deletions: 1 },
  }] })
  const read = vi.spyOn(sessionsApi, 'getTurnCheckpointDiff')
    .mockResolvedValue({ state: 'ok', path, diff })
  await startComment('turn')
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
  expect(editor()).toHaveValue('pending note')
  fireEvent.keyDown(editor()!, { key: 'Enter', ctrlKey: true })
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toEqual([
    expect.objectContaining({ path, messageId: 'm1', diffSide: 'old', lineStart: 4, lineEnd: 4, quote: 'before', note: 'pending note' }),
  ])
})

it('recovers the same draft on a successful status retry and forgets it after sending', async () => {
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status)
    .mockRejectedValueOnce(new Error('offline fixture')).mockResolvedValue(status)
  vi.spyOn(reviewApi, 'getDiff').mockResolvedValue(original)
  await startComment('git')
  expect(await screen.findByText('offline fixture')).toBeVisible()
  expect(editor()).toBeNull()
  fireEvent.click(screen.getByTestId('workspace-review-refresh'))
  await waitFor(() => expect(editor()).toHaveValue('pending note'))
  fireEvent.keyDown(editor()!, { key: 'Enter', ctrlKey: true })
  const toggle = screen.getByTestId(`workspace-review-section-${path}`).querySelector('header button[aria-expanded]')!
  fireEvent.click(toggle)
  await act(async () => { fireEvent.click(toggle) })
  fireEvent.click(screen.getByRole('button', { name: `Comment on ${path} old line 4` }))
  expect(editor()).toHaveValue('')
  expect(useWorkspaceChatContextStore.getState().referencesBySession[sessionId]).toHaveLength(1)
})

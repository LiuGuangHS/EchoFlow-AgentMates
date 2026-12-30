import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { reviewApi, type GitHead } from '@/api/review'
import { endConnection } from '@/api/connectionLifetime'
import * as clipboard from '@/lib/clipboard'
import * as phone from '@/lib/phoneWorkspace'
import { useWorkspaceReviewStore } from '@/stores/workspaceReviewStore'
import { GitReviewStatus, SidebarGitStatus } from './GitReviewStatus'

vi.mock('@/i18n', () => ({
  useTranslation: () => (key: string, params: Record<string, string> = {}) =>
    [key.replace('workspace.review.git.', ''), ...Object.values(params)].join(' '),
}))

const first: GitHead = {
  state: 'ok', branch: 'feature/one', headSha: 'a'.repeat(40), revision: 'rev-a', repository: 'org/repo',
}
const second: GitHead = { ...first, branch: 'feature/two', headSha: 'b'.repeat(40), revision: 'rev-b' }
const pr = {
  state: 'ok', number: 2, merge: 'conflicts', review: 'approved',
  checks: { passed: 12, failed: 1, pending: 3, unknown: 0 },
} as const
const logUrl = 'https://ci.test/log/1'
const prWithDetails = { ...pr, checkDetails: [{ name: 'linux', status: 'failed', url: logUrl }] }

afterEach(() => {
  cleanup()
  useWorkspaceReviewStore.getState().clearSession('s')
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('reads the sidebar HEAD before PR checks, preserves long branch names and never polls', async () => {
  const head = { ...first, branch: 'feature/' + 'long'.repeat(32) }
  const fetchStatus = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json(head))
    .mockResolvedValueOnce(Response.json({ ...head, pr: prWithDetails }))
    .mockResolvedValueOnce(Response.json({ state: 'not_git_repo' }))
  render(<SidebarGitStatus sessionId="s" />)
  const query = screen.getByRole('button', { name: 'query' })
  vi.useFakeTimers()
  await act(async () => { fireEvent.click(query) })
  expect(String(fetchStatus.mock.calls[0]![0])).toMatch(/\/workspace\/git$/)
  expect(String(fetchStatus.mock.calls[1]![0])).toMatch(/\/workspace\/git\?pr=rev-a$/)
  expect(screen.getByText(/feature\//)).toHaveTextContent(head.branch)
  expect(screen.getByRole('status')).toHaveTextContent('pr 2 approved')
  expect(screen.getByRole('status')).toHaveTextContent('checks 12 1 3 0')
  expect(screen.queryByText('details 1')).not.toBeInTheDocument()
  for (const label of ['conflicts', 'checks 12 1 3 0']) {
    expect(screen.getByText(label)).toHaveClass('max-w-full')
    expect(screen.getByText(label)).not.toHaveClass('whitespace-nowrap')
  }
  await act(async () => { await vi.advanceTimersByTimeAsync(180_000) })
  expect(fetchStatus).toHaveBeenCalledTimes(2)
  await act(async () => { fireEvent.click(query) })
  expect(screen.getByRole('status')).toHaveTextContent('workspace.review.notGitRepo')
  expect(screen.queryByText(/feature\//)).not.toBeInTheDocument()
  expect(fetchStatus).toHaveBeenCalledTimes(3)
})

it('shows CI details in the paired sidebar and opens a log through the native browser only on tap', async () => {
  const post = vi.fn()
  const workspace = new phone.PhoneWorkspace({ postMessage: post })
  workspace.connected = true
  vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
  vi.spyOn(phone, 'getPhoneTransport').mockReturnValue(workspace)
  const browser = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected browser request'))
  const id = 'feded000-7777-4000-8000-456789abcdef'
  const head = { ...first, revision: 'c'.repeat(64) }
  const query = vi.spyOn(workspace, 'request')
    .mockResolvedValueOnce(Response.json(head))
    .mockResolvedValueOnce(Response.json({ ...head, pr: prWithDetails }))
  render(<SidebarGitStatus sessionId={id} />)
  expect(query).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'query' }))
  fireEvent.click(await screen.findByText('details 1'))
  expect(screen.getByRole('listitem')).toHaveTextContent(/linux.*checkFailed/)
  expect(post).not.toHaveBeenCalled()
  expect(fireEvent.click(screen.getByRole('link', { name: 'log' }))).toBe(false)
  expect(post).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: 'external', url: logUrl }))
  const gitPath = '/api/sessions/' + id + '/workspace/git'
  expect(query.mock.calls.map(([method, path]) => [method, path])).toEqual([
    ['GET', gitPath], ['GET', gitPath + '?pr=' + head.revision],
  ])
  expect(browser).not.toHaveBeenCalled()
  act(() => endConnection())
  expect(screen.queryByText('details 1')).not.toBeInTheDocument()
})

it('discards sidebar results on same-SHA checkout, workspace invalidation and host changes', async () => {
  const get = vi.spyOn(reviewApi, 'getGitStatus')
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...first, branch: 'different', pr })
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...first, pr })
  render(<SidebarGitStatus sessionId="s" />)
  const query = screen.getByRole('button', { name: 'query' })
  fireEvent.click(query)
  expect(await screen.findByRole('status')).toHaveTextContent('failed')
  expect(screen.queryByText(/pr 2/)).not.toBeInTheDocument()
  fireEvent.click(query)
  await screen.findByText('pr 2 approved')
  act(() => useWorkspaceReviewStore.getState().invalidateSession('s'))
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  let finish!: (value: GitHead & { pr: typeof pr }) => void
  get.mockResolvedValueOnce(first).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  fireEvent.click(query)
  await waitFor(() => expect(get).toHaveBeenCalledTimes(6))
  act(() => endConnection())
  expect(get.mock.calls[5]![2]!.signal!.aborted).toBe(true)
  await act(async () => { finish({ ...first, pr }) })
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('clears the visible sidebar snapshot when a review observes a new branch on the same commit', async () => {
  const get = vi.spyOn(reviewApi, 'getGitStatus')
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...first, pr })
  render(<SidebarGitStatus sessionId="s" />)
  fireEvent.click(screen.getByRole('button', { name: 'query' }))
  await screen.findByText('pr 2 approved')
  const source = { kind: 'unstaged' } as const
  const status = {
    state: 'ok' as const, source, git: first, snapshot: 'tree',
    files: [], untracked: [], totals: { files: 0, additions: 0, deletions: 0 },
  }
  vi.spyOn(reviewApi, 'getStatus').mockResolvedValueOnce(status)
    .mockResolvedValueOnce({ ...status, git: { ...first, branch: 'new' } })
  const store = useWorkspaceReviewStore.getState()
  await act(async () => { await store.load('s', source) })
  expect(screen.getByText('pr 2 approved')).toBeInTheDocument()
  await act(async () => { await store.load('s', source, { force: true }) })
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.queryByText(/feature\//)).not.toBeInTheDocument()
  expect(get).toHaveBeenCalledTimes(2)
})

it('shows individual results, opens only safe logs and copies a draft on demand', async () => {
  const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
  const detailed = { ...pr, checkDetails: [
    { name: 'linux', status: 'failed', url: 'https://ci.test/log/1' },
    { name: 'windows', status: 'passed', url: 'javascript:alert(1)' },
    { name: 'mac', status: 'pending', url: 'https://user:secret@ci.test' },
    { name: 'docs', status: 'skipped' },
  ] }
  const fetchStatus = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ...first, pr: detailed }))
  render(<GitReviewStatus sessionId="s" head={first} active />)
  fireEvent.click(screen.getByRole('button', { name: 'query' }))
  fireEvent.click(await screen.findByText('details 4'))
  const rows = screen.getAllByRole('listitem')
  expect(rows[0]).toHaveTextContent(/linux.*checkFailed/)
  expect(rows[1]).toHaveTextContent(/windows.*checkPassed/)
  expect(rows[2]).toHaveTextContent(/mac.*checkPending/)
  expect(rows[3]).toHaveTextContent(/docs.*checkSkipped/)
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://ci.test/log/1')
  expect(copy).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'copyTask' }))
  await screen.findByText('common.copied')
  expect(copy).toHaveBeenCalledWith('task 2 ' + first.headSha)
  expect(fetchStatus).toHaveBeenCalledTimes(1)
  expect(String(fetchStatus.mock.calls[0]![0])).toContain('/api/sessions/s/workspace/git?pr=rev-a')
  expect(fetchStatus.mock.calls[0]![1]?.method).toBe('GET')
})

it('aborts hidden queries and lets the user stop polling and retry', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  const get = vi.spyOn(reviewApi, 'getGitStatus').mockImplementation(() => new Promise(() => {}))
  render(<GitReviewStatus sessionId="s" head={first} active />)
  fireEvent.click(screen.getByRole('button', { name: 'query' }))
  visibility.mockReturnValue('hidden')
  fireEvent(document, new Event('visibilitychange'))
  expect(get.mock.calls[0]![2]!.signal!.aborted).toBe(true)
  visibility.mockReturnValue('visible')
  fireEvent(document, new Event('visibilitychange'))
  fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))
  expect(get.mock.calls[1]![2]!.signal!.aborted).toBe(true)
  get.mockResolvedValueOnce({ ...first, pr })
  fireEvent.click(screen.getByRole('button', { name: 'query' }))
  await screen.findByRole('status')
  expect(screen.queryByRole('list')).not.toBeInTheDocument()
})

it('requests PR and CI only on demand and discards a late PR after a branch switch', async () => {
  let finish!: (value: GitHead & { pr: typeof pr }) => void
  const pending = new Promise<GitHead & { pr: typeof pr }>(resolve => { finish = resolve })
  const get = vi.spyOn(reviewApi, 'getGitStatus')
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce({ ...second, pr: { ...pr, number: 3 } })
  const view = render(<GitReviewStatus sessionId="s" head={first} active />)
  expect(screen.getByText('feature/one')).toBeInTheDocument()
  expect(screen.getByTitle(first.headSha!)).toHaveTextContent('aaaaaaaaaa')
  expect(get).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'query' }))
  const signal = get.mock.calls[0]![2]!.signal!
  expect(get.mock.calls[0]!.slice(0, 2)).toEqual(['s', 'rev-a'])
  view.rerender(<GitReviewStatus sessionId="s" head={second} active />)
  expect(signal.aborted).toBe(true)
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('pr 3 approved'))
  expect(screen.getByRole('status')).toHaveTextContent('conflicts')
  expect(screen.getByRole('status')).toHaveTextContent('checks 12 1 3 0')
  await act(async () => { finish({ ...first, pr }); await pending })
  expect(screen.getByRole('status')).toHaveTextContent('pr 3 approved')
  expect(screen.queryByText('feature/one')).not.toBeInTheDocument()
  view.unmount()
  expect(get.mock.calls[1]![2]!.signal!.aborted).toBe(true)
})

it('invalidates the review when the server observes a different SHA during the request', async () => {
  const invalidate = vi.spyOn(useWorkspaceReviewStore.getState(), 'invalidateSession')
  vi.spyOn(reviewApi, 'getGitStatus').mockResolvedValue({ ...first, headSha: second.headSha, pr })
  render(<GitReviewStatus sessionId="s" head={first} active />)
  fireEvent.click(screen.getByRole('button', { name: 'query' }))
  await waitFor(() => expect(invalidate).toHaveBeenCalledWith('s'))
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

it('stops checking inactive reviews and reports offline status on return', async () => {
  vi.useFakeTimers()
  const get = vi.spyOn(reviewApi, 'getGitStatus')
    .mockResolvedValueOnce({ ...first, pr: { state: 'none' } })
    .mockResolvedValue({ ...first, pr: { state: 'offline' } })
  const view = render(<GitReviewStatus sessionId="s" head={first} active />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'query' })) })
  expect(screen.getByRole('status')).toHaveTextContent('noPr')
  view.rerender(<GitReviewStatus sessionId="s" head={first} active={false} />)
  await act(async () => vi.advanceTimersByTimeAsync(120_000))
  expect(get).toHaveBeenCalledTimes(1)
  await act(async () => { view.rerender(<GitReviewStatus sessionId="s" head={first} active />) })
  expect(screen.getByRole('alert')).toHaveTextContent('offline')
  await act(async () => vi.advanceTimersByTimeAsync(60_000))
  expect(get).toHaveBeenCalledTimes(3)
})

it.each([{ branch: null }, { headSha: null }, { repository: null }])('keeps the head local for %o', override => {
  const get = vi.spyOn(reviewApi, 'getGitStatus')
  render(<GitReviewStatus sessionId="s" head={{ ...first, ...override }} active />)
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  expect(get).not.toHaveBeenCalled()
})

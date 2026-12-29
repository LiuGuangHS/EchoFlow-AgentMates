import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionsApi, type WorkspaceChangedFile } from '@/api/sessions'
import { WorkspaceChangesFallback } from '@/components/chat/WorkspaceChangesFallback'
import * as phoneWorkspace from '@/lib/phoneWorkspace'
import { workspaceOpen } from '@/lib/workspace/openTarget'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'

vi.mock('@/lib/workspace/openTarget', () => ({
  workspaceOpen: { file: vi.fn(), review: vi.fn() },
}))

beforeEach(() => {
  vi.clearAllMocks()
  useSettingsStore.setState({ locale: 'en' })
})

describe('WorkspaceChangesFallback', () => {
  describe('in the embedded phone workspace', () => {
    const sessionId = '073b8670-9249-4ea5-8241-93295d30d2e6'
    const messages: unknown[] = []

    beforeEach(() => {
      vi.stubEnv('MODE', 'phone-workspace')
      const phone = new phoneWorkspace.PhoneWorkspace({ postMessage: data => messages.push(JSON.parse(data)) })
      phone.connected = true
      vi.spyOn(phoneWorkspace, 'getPhoneWorkspace').mockReturnValue(phone)
    })

    afterEach(() => {
      vi.restoreAllMocks()
      vi.unstubAllEnvs()
      messages.length = 0
      useUIStore.setState({ toasts: [] })
    })

    it('opens the literal workspace filename in the session shown after switching chats', () => {
      const path = '输出/README #1%2F'
      const files: WorkspaceChangedFile[] = [{ path, status: 'added', additions: 1, deletions: 0 }]
      const { rerender } = render(<WorkspaceChangesFallback sessionId="d799a0c2-de22-422b-baf5-d83d5ddd624b" files={files} />)
      rerender(<WorkspaceChangesFallback sessionId={sessionId} files={files} />)
      fireEvent.click(screen.getByRole('button', { name: 'Show 1 changed files' }))
      fireEvent.click(screen.getByRole('button', { name: 'Open current content of ' + path }))
      expect(messages).toEqual([{ type: 'file', sessionId, path }])
      expect(workspaceOpen.file).not.toHaveBeenCalled()
      expect(workspaceOpen.review).not.toHaveBeenCalled()
    })

    it('opens the cumulative patch separately from current content on this phone', async () => {
      phoneWorkspace.getPhoneWorkspace()!.projectRoot = '/phone'
      const path = 'notes/任务 #1%2F.md'
      const files: WorkspaceChangedFile[] = [{ path, status: 'modified', additions: 1, deletions: 1 }]
      const status = vi.spyOn(sessionsApi, 'getWorkspaceStatus').mockRejectedValue(new Error('status already loaded'))
      const turn = vi.spyOn(sessionsApi, 'getTurnCheckpointDiff').mockRejectedValue(new Error('no turn snapshot'))
      const diff = vi.spyOn(sessionsApi, 'getWorkspaceDiff').mockResolvedValue({
        state: 'ok', path, diff: '@@ -1 +1 @@\n-before\n+after',
      })
      render(<WorkspaceChangesFallback sessionId={sessionId} files={files} />)
      const disclosure = screen.getByRole('button', { name: 'Show 1 changed files' })
      expect(disclosure).toHaveClass('min-h-11')
      fireEvent.click(disclosure)
      const file = screen.getByRole('button', { name: 'Open current content of ' + path })
      expect(file).toHaveClass('h-11')
      const changes = screen.getByRole('button', { name: path + ' diff' })
      expect(changes).toHaveClass('min-h-11', 'min-w-11')
      expect(diff).not.toHaveBeenCalled()
      fireEvent.click(changes)
      expect(await screen.findByRole('grid', { name: path + ' diff' })).toHaveTextContent('after')
      expect(changes).toHaveAttribute('aria-expanded', 'true')
      expect(diff).toHaveBeenCalledExactlyOnceWith(sessionId, path)
      expect(status).not.toHaveBeenCalled()
      expect(turn).not.toHaveBeenCalled()
      expect(messages).toEqual([])
      fireEvent.click(changes)
      expect(screen.queryByRole('grid')).toBeNull()
      fireEvent.click(file)
      expect(messages).toEqual([{ type: 'file', sessionId, path }])
      expect(workspaceOpen.review).not.toHaveBeenCalled()
    })

    it('forgets the open patch when the conversation changes, including late reads for the same path', async () => {
      phoneWorkspace.getPhoneWorkspace()!.projectRoot = '/phone'
      const path = 'tasks.md'
      const files: WorkspaceChangedFile[] = [{ path, status: 'added', additions: 1, deletions: 0 }]
      let finish!: (result: Awaited<ReturnType<typeof sessionsApi.getWorkspaceDiff>>) => void
      const diff = vi.spyOn(sessionsApi, 'getWorkspaceDiff')
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
        .mockResolvedValue({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+second' })
      const { rerender } = render(<WorkspaceChangesFallback sessionId={sessionId} files={files} />)
      fireEvent.click(screen.getByRole('button', { name: 'Show 1 changed files' }))
      fireEvent.click(screen.getByRole('button', { name: 'tasks.md diff' }))
      const next = 'd799a0c2-de22-422b-baf5-d83d5ddd624b'
      rerender(<WorkspaceChangesFallback sessionId={next} files={files} />)
      expect(diff).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'tasks.md diff' }))
      expect(await screen.findByRole('grid')).toHaveTextContent('second')
      await act(async () => { finish({ state: 'ok', path, diff: '@@ -0,0 +1 @@\n+first' }) })
      expect(screen.getByRole('grid')).toHaveTextContent('second')
      expect(diff).toHaveBeenLastCalledWith(next, path)
    })

    it.each([undefined, '/phone'])('reports a rejected path without opening a desktop tab (root %s)', projectRoot => {
      phoneWorkspace.getPhoneWorkspace()!.projectRoot = projectRoot
      const path = '../outside.md'
      render(<WorkspaceChangesFallback sessionId={sessionId} files={[{ path, status: 'modified', additions: 1, deletions: 0 }]} />)
      fireEvent.click(screen.getByRole('button', { name: 'Show 1 changed files' }))
      expect(screen.queryByRole('button', { name: path + ' diff' })).toBeNull()
      fireEvent.click(screen.getByTitle(path))
      expect(useUIStore.getState().toasts.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('outside.md') })
      expect(messages).toEqual([])
      expect(workspaceOpen.file).not.toHaveBeenCalled()
    })
  })

  it('opens current workspace file content without attributing changes to a turn or offering undo', () => {
    const files: WorkspaceChangedFile[] = [
      { path: 'src/retained.ts', status: 'modified', additions: 1, deletions: 0 },
    ]
    render(<WorkspaceChangesFallback sessionId="long-session" files={files} />)
    const region = screen.getByRole('region', { name: 'Workspace changed files' })
    expect(within(region).getByText(/may include changes from other turns or outside this conversation/)).toBeInTheDocument()
    const disclosure = within(region).getByRole('button', { name: 'Show 1 changed files' })
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    expect(within(region).queryByRole('button', { name: 'Open current content of src/retained.ts' })).not.toBeInTheDocument()
    fireEvent.click(disclosure)
    const opener = within(region).getByRole('button', { name: 'Open current content of src/retained.ts' })
    expect(opener).toHaveClass('focus-visible:ring-2')
    fireEvent.click(opener)
    expect(workspaceOpen.file).toHaveBeenCalledWith('long-session', 'src/retained.ts')
    expect(workspaceOpen.review).not.toHaveBeenCalled()
    expect(within(region).getAllByRole('button')).toHaveLength(2)
  })

  it('offers a bounded initial list with access to every verified workspace file', () => {
    const files: WorkspaceChangedFile[] = Array.from({ length: 101 }, (_, index) => ({
      path: `file-${index}.txt`, status: 'added', additions: 1, deletions: 0,
    }))
    render(<WorkspaceChangesFallback sessionId="long-session" files={files} />)
    expect(screen.queryByRole('button', { name: 'Open current content of file-0.txt' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show 101 changed files' }))
    expect(screen.queryByRole('button', { name: 'Open current content of file-100.txt' })).not.toBeInTheDocument()
    const showMore = screen.getByRole('button', { name: 'Show 96 more files' })
    expect(showMore).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(showMore)
    fireEvent.click(screen.getByRole('button', { name: 'Open current content of file-100.txt' }))
    expect(workspaceOpen.file).toHaveBeenCalledWith('long-session', 'file-100.txt')
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(screen.queryByRole('button', { name: 'Open current content of file-100.txt' })).not.toBeInTheDocument()
  })

  it('keeps cumulative changes collapsed across later non-editing turns and honors manual disclosure', () => {
    const files: WorkspaceChangedFile[] = [
      { path: 'src/earlier.ts', status: 'modified', additions: 1, deletions: 0 },
    ]
    const { rerender } = render(<WorkspaceChangesFallback sessionId="long-session" files={files} />)
    rerender(<WorkspaceChangesFallback sessionId="long-session" files={[...files]} />)
    expect(screen.queryByRole('button', { name: 'Open current content of src/earlier.ts' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show 1 changed files' }))
    rerender(<WorkspaceChangesFallback sessionId="long-session" files={[...files]} />)
    expect(screen.getByRole('button', { name: 'Open current content of src/earlier.ts' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Hide changed files' }))
    expect(screen.queryByRole('button', { name: 'Open current content of src/earlier.ts' })).not.toBeInTheDocument()
  })

  it('keeps the budget explanation visible for a verified empty workspace', () => {
    render(<WorkspaceChangesFallback sessionId="long-session" files={[]} />)
    expect(screen.getByText(/too long for turn previews or file undo/)).toBeInTheDocument()
    expect(screen.getByText('No current workspace changes were found.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('announces unavailable evidence without rendering files or rollback actions', () => {
    render(<WorkspaceChangesFallback sessionId="long-session" files={null} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Current workspace changes could not be verified')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })
})

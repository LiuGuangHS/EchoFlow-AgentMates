import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'

import { MemorySettings } from '../pages/MemorySettings'
import { ApiError } from '../api/client'
import * as phone from '../lib/phoneWorkspace'
import { useMemoryStore } from '../stores/memoryStore'
import { useSessionStore } from '../stores/sessionStore'
import { useSettingsStore } from '../stores/settingsStore'
import { useUIStore } from '../stores/uiStore'
import type { PreviewLinkTarget } from '@/lib/previewLinkRouter'

const { memoryApiMock } = vi.hoisted(() => ({
  memoryApiMock: {
    listProjects: vi.fn(),
    listFiles: vi.fn(),
    readFile: vi.fn(),
    saveFile: vi.fn(),
  },
}))

vi.mock('../api/memory', () => ({
  memoryApi: memoryApiMock,
}))

vi.mock('../components/markdown/MarkdownRenderer', async () => {
  const { classifyPreviewLink } = await import('@/lib/previewLinkRouter')
  return {
    MarkdownRenderer: ({ content, onLinkClick }: { content: string; onLinkClick?: (href: PreviewLinkTarget) => boolean | void }) => {
      const match = content.match(/\[([^\]]+)\]\(([^)]+)\)/)
      const linkText = match?.[1]
      const linkHref = match?.[2]
      return (
        <div data-testid="markdown-preview">
          {content}
          {linkText && linkHref ? (
            <a
              href={linkHref}
              onClick={(event) => {
                const parsed = classifyPreviewLink(linkHref)
                if (onLinkClick?.(parsed.path ? { path: parsed.path } : linkHref)) {
                  event.preventDefault()
                }
              }}
            >
              {linkText}
            </a>
          ) : null}
        </div>
      )
    },
  }
})

async function openLegacyMemory() {
  render(<MemorySettings />)
  const row = await screen.findByTestId('memory-project-row')
  await act(async () => { fireEvent.click(row) })
}

async function editDraft() {
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
  const editor = screen.getByLabelText('Editor')
  fireEvent.change(editor, { target: { value: 'keep my draft' } })
  return editor
}

function discardDialog() {
  const dialog = screen.getByRole('dialog', { name: 'Discard unsaved memory changes?' })
  expect(dialog).toHaveTextContent('/workspace/demo')
  expect(dialog).toHaveTextContent('MEMORY.md')
  expect(window.confirm).not.toHaveBeenCalled()
  return dialog
}

function answerDiscard(name: 'Cancel' | 'Discard') {
  const dialog = discardDialog()
  fireEvent.click(within(dialog).getByRole('button', { name }))
  expect(dialog).not.toBeInTheDocument()
  expect(window.confirm).not.toHaveBeenCalled()
}

describe('MemorySettings', () => {
  beforeEach(() => {
    for (const method of Object.values(memoryApiMock)) method.mockReset()
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    useSettingsStore.setState({ locale: 'en' })
    useSessionStore.setState({
      sessions: [
        {
          id: 'session-1',
          title: 'Active session',
          createdAt: '2026-05-01T00:00:00.000Z',
          modifiedAt: '2026-05-01T00:00:00.000Z',
          messageCount: 1,
          projectPath: '/workspace/demo',
          workDir: '/workspace/demo',
          workDirExists: true,
        },
      ],
      activeSessionId: 'session-1',
    })
    useMemoryStore.setState({
      projects: [],
      projectCwd: undefined,
      selectedAutomatically: false,
      files: [],
      selectedProjectId: null,
      selectedFile: null,
      draftContent: '',
      isLoadingProjects: false,
      isLoadingFiles: false,
      isLoadingFile: false,
      isSaving: false,
      error: null,
      lastSavedAt: null,
    })
    useUIStore.setState({ activeSettingsTab: 'providers', pendingMemoryPath: null, pendingSettingsTab: null })

    memoryApiMock.listProjects.mockResolvedValue({
      projects: [
        {
          id: '-workspace-demo',
          label: '/workspace/demo',
          memoryDir: '/tmp/claude/projects/-workspace-demo/memory',
          exists: true,
          fileCount: 1,
          isCurrent: true,
        },
      ],
    })
    memoryApiMock.listFiles.mockResolvedValue({
      files: [
        {
          path: 'MEMORY.md',
          name: 'MEMORY.md',
          title: 'MEMORY.md',
          bytes: 18,
          updatedAt: '2026-05-01T00:00:00.000Z',
          type: 'project',
          description: 'Project conventions.',
          isIndex: true,
        },
      ],
    })
    memoryApiMock.readFile.mockResolvedValue({
      file: {
        path: 'MEMORY.md',
        content: '# Project Memory\n',
        updatedAt: '2026-05-01T00:00:00.000Z',
        bytes: 18,
      },
    })
    memoryApiMock.saveFile.mockResolvedValue({
      ok: true,
      file: {
        path: 'MEMORY.md',
        updatedAt: '2026-05-01T00:01:00.000Z',
        bytes: 28,
      },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('phone workspace', () => {
    const projectId = (name: string) => 'memory~' + (name === 'demo' ? 'a' : 'b').repeat(32) + '~v2-' + 'c'.repeat(24)
    const project = (name: string, cwd?: string) => ({
      id: projectId(name),
      label: `/workspace/${name}`,
      memoryDir: `/tmp/claude/projects/${projectId(name)}/memory`,
      exists: true,
      fileCount: 1,
      isCurrent: cwd === `/workspace/${name}`,
    })

    beforeEach(() => {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.projectRoot = '/workspace'
      vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
      memoryApiMock.listProjects.mockImplementation(async (cwd: string) => ({
        projects: [project('demo', cwd), project('other', cwd)],
      }))
      memoryApiMock.readFile.mockImplementation(async (id: string, path: string) => ({
        file: { path, content: id, bytes: 15, updatedAt: '2026-05-01T00:00:00.000Z', revision: 'r1' },
      }))
    })

    function changeProject(name: string) {
      act(() => useSessionStore.setState(state => ({
        sessions: state.sessions.map(session => ({ ...session, workDir: `/workspace/${name}` })),
      })))
    }

    it('keeps the scoped memory directory folded under the selected project name on phones', async () => {
      render(<MemorySettings />)
      await screen.findByTestId('markdown-preview')
      const directory = screen.getByText(project('demo').memoryDir)
      expect(directory).not.toBeVisible()
      const summary = screen.getByText('demo', { selector: 'summary' })
      expect(summary).toHaveClass('min-h-11', 'truncate')
      fireEvent.click(summary)
      expect(directory).toBeVisible()
      expect(directory).toHaveClass('select-text', '[overflow-wrap:anywhere]')
      fireEvent.click(summary)
      expect(directory).not.toBeVisible()
      expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)

      fireEvent.click(summary)
      fireEvent.click(screen.getByRole('button', { name: 'Toggle workspace/other' }))
      await waitFor(() => expect(screen.getByTestId('markdown-preview')).toHaveTextContent(projectId('other')))
      expect(directory).not.toBeInTheDocument()
      const next = screen.getByText(project('other').memoryDir)
      expect(next).not.toBeVisible()
      fireEvent.click(screen.getByText('other', { selector: 'summary' }))
      expect(next).toBeVisible()
    })

    it('gives tree, search and edit controls touch targets with space for long paths and a short viewport', async () => {
      const memoryDir = `/workspace/${'directory'.repeat(18)}/memory`
      const title = `${'preferences'.repeat(8)}.md`
      const path = `notes/a/b/c/d/e/f/g/h/i/${title}`
      memoryApiMock.listProjects.mockResolvedValue({ projects: [{ ...project('demo', '/workspace/demo'), memoryDir }] })
      memoryApiMock.listFiles.mockResolvedValue({
        files: [{ path, name: title, title, bytes: 15, updatedAt: '2026-05-01T00:00:00.000Z', isIndex: false }],
      })
      render(<MemorySettings />)
      const edit = await screen.findByRole('button', { name: 'Edit' })
      const search = screen.getByRole('searchbox')
      expect(search).toHaveClass('h-11')
      expect(search.closest('aside')).toHaveClass('max-h-[clamp(12rem,38dvh,18rem)]')
      fireEvent.change(search, { target: { value: 'notes' } })
      const clear = screen.getByRole('button', { name: 'Clear search' })
      expect(clear.closest('[class*="button]:min-h-11"]')).not.toBeNull()
      fireEvent.click(clear)
      expect(search).toHaveValue('')
      const treeRows = ['Toggle workspace/demo', 'Toggle notes', 'Toggle i', title]
      for (const name of ['Refresh', ...treeRows, 'Edit']) {
        expect(screen.getByRole('button', { name })).toHaveClass('min-h-11')
      }
      expect(screen.getByTitle(memoryDir)).toHaveClass('[overflow-wrap:anywhere]')
      expect(screen.getByRole('heading', { name: title })).not.toHaveClass('truncate')
      expect(parseInt(screen.getByRole('button', { name: title }).style.paddingLeft)).toBeLessThan(64)
      fireEvent.click(edit)
      for (const name of ['Save', 'Revert', 'Cancel']) {
        expect(screen.getByRole('button', { name })).toHaveClass('min-h-11', 'min-w-11')
      }
      const editor = screen.getByLabelText('Editor')
      expect(editor).toHaveClass('overflow-auto')
      expect(editor.className).toContain('--touch-h5-viewport-height')
      expect(editor.closest('.min-h-\\[520px\\]')).toBeNull()
      expect(screen.getByRole('button', { name: 'Save' }).closest('.sticky')).toHaveClass('top-0', 'flex-wrap')

      let failSave!: (reason: Error) => void
      memoryApiMock.saveFile.mockReturnValueOnce(new Promise((_, reject) => { failSave = reject }))
      fireEvent.change(editor, { target: { value: 'keep this edit' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      for (const name of treeRows) expect(screen.getByRole('button', { name })).toBeDisabled()
      await act(async () => { failSave(new Error('save failed')) })
      expect(editor).toHaveValue('keep this edit')
      for (const name of treeRows) expect(screen.getByRole('button', { name })).toBeEnabled()
    })

    it('follows a changed current project even when the previous project still exists, preserving manual refresh', async () => {
      render(<MemorySettings />)
      expect(await screen.findByTestId('markdown-preview')).toHaveTextContent(projectId('demo'))
      changeProject('other')
      await waitFor(() => expect(screen.getByTestId('markdown-preview')).toHaveTextContent(projectId('other')))
      expect(memoryApiMock.listProjects).toHaveBeenLastCalledWith('/workspace/other')
      expect(screen.getByRole('button', { name: 'Toggle workspace/other' })).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(screen.getByRole('button', { name: 'Toggle workspace/demo' }))
      await waitFor(() => expect(screen.getByTestId('markdown-preview')).toHaveTextContent(projectId('demo')))
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled())
      expect(memoryApiMock.readFile).toHaveBeenLastCalledWith(projectId('demo'), 'MEMORY.md')
      expect(useMemoryStore.getState().selectedProjectId).toBe(projectId('demo'))
    })

    it('keeps the draft and revision after 409, cancelled refresh and failed reread, then saves the refreshed revision', async () => {
      memoryApiMock.saveFile.mockRejectedValueOnce(new ApiError(409, { error: 'CONFLICT' }))
      render(<MemorySettings />)
      const editor = await editDraft()
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Refresh and try again.')
      expect(editor).toHaveAccessibleDescription(/Refresh and try again/)
      expect(editor).toHaveValue('keep my draft')
      expect(memoryApiMock.saveFile).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 'r1' }))
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      fireEvent.keyDown(document, { key: 's', ctrlKey: true })
      answerDiscard('Cancel')
      expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(1)
      expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
      expect(memoryApiMock.listProjects).toHaveBeenCalledTimes(1)
      expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(1)
      memoryApiMock.readFile.mockRejectedValueOnce(new ApiError(404, { error: 'NOT_FOUND' }))
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      answerDiscard('Discard')
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('File not found.'))
      expect(editor).toHaveValue('keep my draft')
      expect(useMemoryStore.getState().selectedFile?.revision).toBe('r1')
      memoryApiMock.readFile.mockResolvedValueOnce({
        file: { path: 'MEMORY.md', content: 'disk', bytes: 4, updatedAt: '2026-05-01T00:01:00.000Z', revision: 'r2' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      answerDiscard('Discard')
      await waitFor(() => expect(editor).toHaveValue('disk'))
      fireEvent.change(editor, { target: { value: 'merged' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('merged')
      expect(memoryApiMock.saveFile).toHaveBeenLastCalledWith(expect.objectContaining({ expectedRevision: 'r2', content: 'merged' }))
    })

    it('restores a dirty editor on return, and only switches projects after an explicit discard', async () => {
      const view = render(<MemorySettings />)
      await editDraft()
      view.unmount()
      changeProject('other')
      render(<MemorySettings />)
      await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled())
      expect(screen.getByLabelText('Editor')).toHaveValue('keep my draft')
      expect(useMemoryStore.getState().selectedProjectId).toBe(projectId('demo'))
      const other = screen.getByRole('button', { name: 'Toggle workspace/other' })
      fireEvent.click(other)
      answerDiscard('Cancel')
      expect(screen.getByLabelText('Editor')).toHaveValue('keep my draft')
      expect(other).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(other)
      answerDiscard('Discard')
      expect(await screen.findByTestId('markdown-preview')).toHaveTextContent(projectId('other'))
      expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
    })

    it('retires a pending discard when the active workspace changes under a draft', async () => {
      render(<MemorySettings />)
      const editor = await editDraft()
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      const dialog = discardDialog()
      changeProject('other')
      await waitFor(() => expect(useMemoryStore.getState().isLoadingProjects).toBe(false))
      expect(dialog).not.toBeInTheDocument()
      expect(editor).toHaveValue('keep my draft')
      expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
      expect(useMemoryStore.getState().selectedProjectId).toBe(projectId('demo'))
    })

    it('ignores a confirmed refresh lookup that finishes after switching away and back', async () => {
      render(<MemorySettings />)
      const editor = await editDraft()
      let finishLookup!: () => void
      memoryApiMock.listProjects.mockReturnValueOnce(new Promise(resolve => {
        finishLookup = () => resolve({ projects: [project('demo', '/workspace/demo')] })
      }))
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      answerDiscard('Discard')
      expect(useMemoryStore.getState().isLoadingProjects).toBe(true)
      changeProject('other')
      await waitFor(() => expect(useMemoryStore.getState().isLoadingProjects).toBe(false))
      changeProject('demo')
      await waitFor(() => expect(useMemoryStore.getState().isLoadingProjects).toBe(false))
      await act(async () => finishLookup())
      expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
      expect(editor).toHaveValue('keep my draft')
    })

    it('guards chat links, file reloads and edits made after the discard dialog opened', async () => {
      render(<MemorySettings />)
      const editor = await editDraft()
      act(() => useUIStore.getState().setPendingMemoryPath(`${project('other').memoryDir}/MEMORY.md`))
      answerDiscard('Cancel')
      expect(useUIStore.getState().pendingMemoryPath).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'MEMORY.md' }))
      act(() => useMemoryStore.getState().updateDraft('newer draft'))
      answerDiscard('Discard')
      expect(editor).toHaveValue('newer draft')
      expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: 'Revert' }))
      answerDiscard('Cancel')
      expect(editor).toHaveValue('newer draft')
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      answerDiscard('Discard')
      expect(screen.getByTestId('markdown-preview')).toHaveTextContent(projectId('demo'))
    })
  })

  it('shows legacy project metadata without opening the body until the user selects it', async () => {
    render(<MemorySettings />)
    const row = await screen.findByTestId('memory-project-row')
    expect(row).toHaveTextContent('workspace/demo')
    expect(memoryApiMock.listFiles).not.toHaveBeenCalled()
    expect(memoryApiMock.readFile).not.toHaveBeenCalled()
    fireEvent.click(row)
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2))
    expect(useMemoryStore.getState().selectedProjectId).toBe('-workspace-demo')
  })

  const recovered = {
    id: '-workspace-demo', label: '/workspace/demo', memoryDir: '/tmp/claude/projects/-workspace-demo/memory',
    exists: true, fileCount: 1, isCurrent: true, isExplicitlySelected: true,
  }

  it.each(['Refresh', 'remount'])('drops an explicitly recovered legacy folder on %s after a CLI reset', async action => {
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [recovered] })
    const view = render(<MemorySettings />)
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    expect(memoryApiMock.listFiles).toHaveBeenCalledWith(recovered.id)
    expect(memoryApiMock.readFile).toHaveBeenCalledWith(recovered.id, 'MEMORY.md')

    if (action === 'remount') view.unmount()
    let finishLookup!: () => void
    memoryApiMock.listProjects.mockReturnValueOnce(new Promise(resolve => {
      finishLookup = () => resolve({ projects: [{ ...recovered, isExplicitlySelected: false }] })
    }))
    if (action === 'remount') render(<MemorySettings />)
    else fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(memoryApiMock.listProjects).toHaveBeenCalledTimes(2)
    expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    await act(async () => finishLookup())
    expect(useMemoryStore.getState().selectedProjectId).toBeNull()
    expect(screen.queryByTestId('markdown-preview')).toBeNull()
    expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
  })

  it('keeps a recovered draft with its original owner without reloading the reset folder', async () => {
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [recovered] })
    const view = render(<MemorySettings />)
    await editDraft()
    view.unmount()
    render(<MemorySettings />)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled())
    expect(useMemoryStore.getState()).toMatchObject({
      selectedProjectId: recovered.id, draftContent: 'keep my draft', selectedFile: { path: 'MEMORY.md' },
    })
    expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
  })

  it('waits for a fresh project lookup before reopening a cached file list after a failed read', async () => {
    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [recovered] })
    memoryApiMock.readFile.mockRejectedValueOnce(new Error('read failed'))
    const view = render(<MemorySettings />)
    expect(await screen.findByRole('alert')).toHaveTextContent('read failed')
    view.unmount()
    memoryApiMock.listProjects.mockRejectedValueOnce(new Error('lookup failed'))
    render(<MemorySettings />)
    expect(await screen.findByRole('alert')).toHaveTextContent('lookup failed')
    expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)

    memoryApiMock.listProjects.mockResolvedValueOnce({ projects: [recovered] })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(2)
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
  })

  it('opens the active checkout automatically when the server returns a scoped memory id', async () => {
    const id = 'memory~' + 'a'.repeat(32) + '~v2-' + 'b'.repeat(24)
    memoryApiMock.listProjects.mockResolvedValue({ projects: [{
      id, label: '/workspace/demo', memoryDir: '/tmp/claude/projects/' + id + '/memory',
      exists: true, fileCount: 1, isCurrent: true,
    }] })
    render(<MemorySettings />)
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    expect(memoryApiMock.readFile).toHaveBeenCalledWith(id, 'MEMORY.md')
    expect(screen.getByTitle('/tmp/claude/projects/' + id + '/memory')).toBeVisible()
  })

  it('opens memory files in preview mode, edits on demand, and returns to preview after save', async () => {
    await openLegacyMemory()

    expect(await screen.findByText('Project Memory')).toBeInTheDocument()
    expect(memoryApiMock.listProjects).toHaveBeenCalledWith('/workspace/demo')
    expect(await screen.findAllByText('workspace/demo')).not.toHaveLength(0)
    expect(await screen.findAllByText('MEMORY.md')).not.toHaveLength(0)
    expect(screen.queryByText('Project conventions.')).not.toBeInTheDocument()
    expect(screen.queryByText('Index')).not.toBeInTheDocument()
    expect(screen.queryByPlaceholderText('MEMORY.md or notes/project.md')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /create memory file/i })).not.toBeInTheDocument()

    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    const editor = await screen.findByLabelText('Editor')
    expect(editor).toHaveValue('# Project Memory\n')

    fireEvent.change(editor, {
      target: { value: '# Project Memory\n\n- Prefer small diffs.\n' },
    })
    expect(screen.getByText('Unsaved')).toBeInTheDocument()
    expect(screen.queryByTestId('markdown-preview')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    await waitFor(() => {
      expect(memoryApiMock.saveFile).toHaveBeenCalledWith({
        projectId: '-workspace-demo',
        path: 'MEMORY.md',
        content: '# Project Memory\n\n- Prefer small diffs.\n',
        expectedUpdatedAt: '2026-05-01T00:00:00.000Z',
        expectedBytes: 18,
      })
    })
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Prefer small diffs')
  })

  it('does not select a missing current project with no memory files', async () => {
    memoryApiMock.listProjects.mockResolvedValue({
      projects: [
        {
          id: '-programs-claude-code',
          label: 'C:\\Programs\\claude-code',
          memoryDir: 'C:\\Users\\HUAWEI\\.claude\\projects\\-programs-claude-code\\memory',
          exists: false,
          fileCount: 0,
          isCurrent: true,
        },
      ],
    })

    render(<MemorySettings />)

    await waitFor(() => {
      expect(screen.getAllByText('Programs/claude-code')).toHaveLength(1)
    })
    expect(screen.getByText('Missing')).toBeInTheDocument()
    expect(screen.getAllByText('No file selected').length).toBeGreaterThan(0)
    expect(screen.getByText('Select a project.')).toBeInTheDocument()
    expect(screen.queryByText(/HUAWEI/)).not.toBeInTheDocument()
    expect(memoryApiMock.listFiles).not.toHaveBeenCalled()
    expect(useMemoryStore.getState().selectedProjectId).toBeNull()
  })

  it.each(['Refresh', 'MEMORY.md'])('reloads the current body and revision on %s', async (button) => {
    await openLegacyMemory()
    await screen.findByTestId('markdown-preview')
    const file = {
      path: 'MEMORY.md', content: '# Edited on disk', updatedAt: '2026-05-01T01:00:00.000Z',
      bytes: 16, revision: 'disk-revision',
    }
    memoryApiMock.readFile.mockResolvedValueOnce({ file })
    fireEvent.click(screen.getByRole('button', { name: button }))
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.getByTestId('markdown-preview')).toHaveTextContent('Edited on disk'))
    expect(useMemoryStore.getState().selectedFile).toEqual(file)
    if (button === 'Refresh') {
      expect(memoryApiMock.listProjects).toHaveBeenCalledTimes(2)
      expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(2)
    }
  })

  it.each(['Refresh', 'MEMORY.md'])('discards a draft only after confirmation and a successful %s read', async button => {
    await openLegacyMemory()
    const editor = await editDraft()
    fireEvent.click(screen.getByRole('button', { name: button }))
    answerDiscard('Cancel')
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.listProjects).toHaveBeenCalledTimes(1)
    expect(editor).toHaveValue('keep my draft')

    memoryApiMock.readFile.mockRejectedValueOnce(new ApiError(404, { error: 'NOT_FOUND' }))
    fireEvent.click(screen.getByRole('button', { name: button }))
    answerDiscard('Discard')
    expect(await screen.findByRole('alert')).toHaveTextContent('File not found.')
    expect(editor).toHaveValue('keep my draft')
    fireEvent.click(screen.getByRole('button', { name: button }))
    answerDiscard('Discard')
    await waitFor(() => expect(screen.queryByText('Unsaved')).not.toBeInTheDocument())
    expect(editor).toHaveValue('# Project Memory\n')
    expect(useMemoryStore.getState().draftContent).toBe('# Project Memory\n')
    expect(memoryApiMock.saveFile).not.toHaveBeenCalled()
  })

  it('leaves an initial missing file visible as an error until a manual retry', async () => {
    memoryApiMock.readFile.mockRejectedValueOnce(new ApiError(404, { error: 'NOT_FOUND' }))
    await openLegacyMemory()
    expect(await screen.findByRole('alert')).toHaveTextContent('File not found.')
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
  })

  it('honors a chat request to reread the current file and protects a draft from a second request', async () => {
    const path = '/tmp/claude/projects/-workspace-demo/memory/MEMORY.md'
    await openLegacyMemory()
    await screen.findByTestId('markdown-preview')
    memoryApiMock.readFile.mockResolvedValueOnce({
      file: { path: 'MEMORY.md', content: '# From chat', bytes: 11, updatedAt: '2026-05-01T01:00:00.000Z' },
    })
    await act(async () => useUIStore.getState().setPendingMemoryPath(path))
    expect(screen.getByTestId('markdown-preview')).toHaveTextContent('From chat')
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
    const editor = await editDraft()
    await act(async () => useUIStore.getState().setPendingMemoryPath(path))
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    answerDiscard('Cancel')
    expect(useUIStore.getState().pendingMemoryPath).toBeNull()
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
    expect(editor).toHaveValue('keep my draft')
  })

  it('does not apply an old confirmation to a newer draft or a replaced file snapshot', async () => {
    await openLegacyMemory()
    const editor = await editDraft()
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    fireEvent.click(refresh)
    act(() => useMemoryStore.getState().updateDraft('newer draft'))
    answerDiscard('Discard')
    expect(editor).toHaveValue('newer draft')

    fireEvent.click(refresh)
    act(() => useMemoryStore.setState({
      selectedFile: { path: 'MEMORY.md', content: 'another version', bytes: 15, updatedAt: '2026-05-01T02:00:00.000Z' },
    }))
    answerDiscard('Discard')
    expect(editor).toHaveValue('newer draft')
    expect(memoryApiMock.listProjects).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
  })

  it('keeps the source draft if the target project disappears while confirming a switch', async () => {
    await openLegacyMemory()
    const editor = await editDraft()
    const { projects } = useMemoryStore.getState()
    const other = { ...projects[0]!, id: '-workspace-other', label: '/workspace/other', memoryDir: '/tmp/other/memory' }
    act(() => useMemoryStore.setState({ projects: [...projects, other] }))
    fireEvent.click(screen.getByRole('button', { name: 'Toggle workspace/other' }))
    act(() => useMemoryStore.setState({ projects }))
    answerDiscard('Discard')
    expect(useMemoryStore.getState().selectedProjectId).toBe('-workspace-demo')
    expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(1)
    expect(editor).toHaveValue('keep my draft')
  })

  it('keeps a draft when a pending file switch is removed from the resource list', async () => {
    await openLegacyMemory()
    const editor = await editDraft()
    const { files } = useMemoryStore.getState()
    const other = { ...files[0]!, path: 'manual.md', name: 'manual.md', title: 'Manual', isIndex: false }
    act(() => useMemoryStore.setState({ files: [...files, other] }))
    fireEvent.click(screen.getByRole('button', { name: 'Manual' }))
    act(() => useMemoryStore.setState({ files }))
    answerDiscard('Discard')
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    expect(editor).toHaveValue('keep my draft')
  })

  it('requires a fresh decision when a newer chat link supersedes the pending target', async () => {
    await openLegacyMemory()
    const editor = await editDraft()
    const openFromChat = useUIStore.getState().setPendingMemoryPath
    act(() => openFromChat('/tmp/claude/projects/-workspace-demo/memory/first.md'))
    const firstDialog = discardDialog()
    act(() => openFromChat('/tmp/claude/projects/-workspace-demo/memory/second.md'))
    fireEvent.click(within(firstDialog).getByRole('button', { name: 'Discard' }))
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    answerDiscard('Cancel')
    expect(useUIStore.getState().pendingMemoryPath).toBeNull()
    expect(editor).toHaveValue('keep my draft')
  })

  it('keeps the newly opened file when a refresh of the previous body completes late', async () => {
    const base = { bytes: 18, updatedAt: '2026-05-01T00:00:00.000Z' }
    memoryApiMock.listFiles.mockResolvedValue({ files: [
      { ...base, path: 'MEMORY.md', name: 'MEMORY.md', title: 'MEMORY.md', isIndex: true },
      { ...base, path: 'manual.md', name: 'manual.md', title: 'Manual', isIndex: false },
    ] })
    await openLegacyMemory()
    await screen.findByTestId('markdown-preview')
    let finish!: () => void
    memoryApiMock.readFile.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ file: { ...base, path: 'MEMORY.md', content: 'late reply' } })
    })).mockResolvedValueOnce({ file: { ...base, path: 'manual.md', content: '# New selection' } })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
    fireEvent.click(await screen.findByRole('button', { name: 'Manual' }))
    await waitFor(() => expect(screen.getByTestId('markdown-preview')).toHaveTextContent('New selection'))
    await act(async () => finish())
    expect(screen.getByTestId('markdown-preview')).toHaveTextContent('New selection')
    expect(useMemoryStore.getState().selectedFile?.path).toBe('manual.md')
  })

  it('lets the markdown editor fill the remaining detail pane height', async () => {
    await openLegacyMemory()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))

    const editor = await screen.findByLabelText('Editor')
    expect(editor).toHaveClass('min-h-0', 'flex-1', 'resize-none')
    expect(editor.parentElement).toHaveClass('flex', 'min-h-0', 'flex-1', 'flex-col')
  })

  it('keeps deep files identifiable and the desktop tree and preview independently scrollable', async () => {
    const name = `${'long-file-name'.repeat(6)}.md`
    const path = `notes/a/b/c/d/e/f/g/h/i/${name}`
    const updatedAt = '2026-05-01T00:00:00.000Z'
    memoryApiMock.listFiles.mockResolvedValue({ files: [
      { path, name, title: 'Nested note', bytes: 14, updatedAt, isIndex: false },
    ] })
    memoryApiMock.readFile.mockResolvedValue({ file: { path, content: '# Nested note\n', bytes: 14, updatedAt } })
    await openLegacyMemory()
    const tree = screen.getByRole('complementary', { name: 'Resource manager' })
    const file = within(tree).getByRole('button', { name: 'Nested note', current: true })
    expect(file).toHaveAttribute('title', path)
    expect(parseInt(file.style.paddingLeft)).toBeLessThan(64)
    expect(file.closest('.overflow-y-auto')).toHaveClass('min-h-0', 'flex-1')
    expect(screen.getByRole('heading', { name })).toHaveAttribute('title', path)
    const preview = screen.getByRole('region', { name: 'Preview' })
    expect(preview).toHaveClass('min-h-0', 'overflow-auto')
    expect(preview).toHaveAttribute('tabindex', '0')
    expect(preview).toHaveTextContent('Nested note')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('textbox', { name: 'Editor' })).toHaveFocus()
    expect(screen.queryByRole('region', { name: 'Preview' })).not.toBeInTheDocument()
    expect(file).toHaveAttribute('aria-current', 'true')
  })

  it('cancels edit mode by discarding the unsaved draft', async () => {
    await openLegacyMemory()

    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    const editor = await screen.findByLabelText('Editor')
    fireEvent.change(editor, {
      target: { value: '# Changed Memory\n' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(memoryApiMock.saveFile).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    expect(screen.queryByText('Changed Memory')).not.toBeInTheDocument()
  })

  it('keeps the desktop draft on Cancel and Escape and switches files only on Discard', async () => {
    memoryApiMock.listFiles.mockResolvedValue({
      files: [
        {
          path: 'MEMORY.md',
          name: 'MEMORY.md',
          title: 'MEMORY.md',
          bytes: 18,
          updatedAt: '2026-05-01T00:00:00.000Z',
          type: 'project',
          description: 'Project conventions.',
          isIndex: true,
        },
        {
          path: 'notes/manual.md',
          name: 'manual.md',
          title: 'Manual',
          bytes: 42,
          updatedAt: '2026-05-01T00:02:00.000Z',
          type: 'guidance',
          description: 'Operator workflow.',
          isIndex: false,
        },
      ],
    })
    memoryApiMock.readFile.mockImplementation((_projectId: string, path: string) => Promise.resolve({
      file: {
        path,
        content: path === 'notes/manual.md' ? '# Manual\n' : '# Project Memory\n',
        updatedAt: '2026-05-01T00:00:00.000Z',
        bytes: 18,
      },
    }))

    await openLegacyMemory()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const editor = await screen.findByLabelText('Editor')
    fireEvent.change(editor, {
      target: { value: '# Unsaved Memory\n' },
    })

    const manual = screen.getByRole('button', { name: 'Manual' })
    manual.focus()
    fireEvent.click(manual)
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    answerDiscard('Cancel')
    expect(manual).toHaveFocus()
    expect(memoryApiMock.saveFile).not.toHaveBeenCalled()
    expect(memoryApiMock.readFile).not.toHaveBeenCalledWith('-workspace-demo', 'notes/manual.md')
    expect(screen.getByLabelText('Editor')).toHaveValue('# Unsaved Memory\n')

    fireEvent.click(manual)
    const dialog = discardDialog()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(dialog).not.toBeInTheDocument()
    expect(manual).toHaveFocus()
    expect(editor).toHaveValue('# Unsaved Memory\n')
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)

    fireEvent.click(manual)
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(1)
    answerDiscard('Discard')
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Manual')
    expect(memoryApiMock.readFile).toHaveBeenCalledTimes(2)
    expect(memoryApiMock.readFile).toHaveBeenLastCalledWith('-workspace-demo', 'notes/manual.md')
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()
    expect(screen.queryByText('Unsaved')).not.toBeInTheDocument()
  })

  it('keeps edits made during a save in the editor until they are saved', async () => {
    memoryApiMock.listFiles.mockResolvedValue({
      files: [
        {
          path: 'MEMORY.md',
          name: 'MEMORY.md',
          title: 'MEMORY.md',
          bytes: 18,
          updatedAt: '2026-05-01T00:00:00.000Z',
          isIndex: true,
        },
        {
          path: 'notes/manual.md',
          name: 'manual.md',
          title: 'Manual',
          bytes: 18,
          updatedAt: '2026-05-01T00:00:00.000Z',
          isIndex: false,
        },
      ],
    })
    memoryApiMock.readFile.mockImplementation((_projectId: string, path: string) => Promise.resolve({
      file: {
        path,
        content: path === 'MEMORY.md' ? '# Project Memory\n' : '# Manual\n',
        updatedAt: '2026-05-01T00:00:00.000Z',
        bytes: 18,
      },
    }))
    let resolveFirstSave!: (value: { ok: true; file: { path: string; updatedAt: string; bytes: number } }) => void
    memoryApiMock.saveFile.mockReturnValueOnce(new Promise((resolve) => { resolveFirstSave = resolve }))

    await openLegacyMemory()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByLabelText('Editor'), { target: { value: '# First edit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(1))
    expect(memoryApiMock.saveFile).toHaveBeenCalledWith({
      projectId: '-workspace-demo',
      path: 'MEMORY.md',
      content: '# First edit',
      expectedUpdatedAt: '2026-05-01T00:00:00.000Z',
      expectedBytes: 18,
    })
    expect(screen.getByRole('status')).toHaveTextContent('Saving')
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true')
    for (const name of ['Save', 'Cancel', 'Revert', 'Refresh', 'Toggle workspace/demo', 'Manual']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect(screen.getByLabelText('Editor')).toBeEnabled()
    fireEvent.change(screen.getByLabelText('Editor'), { target: { value: '# Project Memory\n' } })
    fireEvent.keyDown(document, { key: 's', ctrlKey: true })
    expect(screen.getByLabelText('Editor')).toHaveValue('# Project Memory\n')
    fireEvent.change(screen.getByLabelText('Editor'), { target: { value: '# First edit\nContinued typing' } })
    fireEvent.keyDown(document, { key: 's', metaKey: true })
    expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(1)
    expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirstSave({
        ok: true,
        file: { path: 'MEMORY.md', updatedAt: '2026-05-01T00:01:00.000Z', bytes: 12 },
      })
    })

    expect(screen.getByLabelText('Editor')).toHaveValue('# First edit\nContinued typing')
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved')
    expect(screen.getByRole('button', { name: 'Manual' })).toBeEnabled()
    fireEvent.click(screen.getByText('Manual'))
    answerDiscard('Cancel')
    expect(memoryApiMock.readFile).not.toHaveBeenCalledWith('-workspace-demo', 'notes/manual.md')
    expect(useMemoryStore.getState().draftContent).toBe('# First edit\nContinued typing')

    memoryApiMock.readFile.mockResolvedValueOnce({ file: useMemoryStore.getState().selectedFile })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(memoryApiMock.saveFile).toHaveBeenLastCalledWith({
      projectId: '-workspace-demo',
      path: 'MEMORY.md',
      content: '# First edit\nContinued typing',
      expectedUpdatedAt: '2026-05-01T00:01:00.000Z',
      expectedBytes: 12,
    }))
    expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument())
    expect(screen.queryByText('Unsaved')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Saved')
    expect(screen.getByTestId('markdown-preview')).toHaveTextContent('Continued typing')
  })

  it('waits for a pending write before asking about a chat link and keeps the draft on a failed write', async () => {
    let rejectSave!: (error: Error) => void
    memoryApiMock.saveFile.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectSave = reject }))
    await openLegacyMemory()
    const editor = await editDraft()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const path = '/tmp/claude/projects/-workspace-demo/memory/other.md'
    act(() => useUIStore.getState().setPendingMemoryPath(path))
    expect(useUIStore.getState().pendingMemoryPath).toBe(path)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.change(editor, { target: { value: 'newer draft' } })
    await act(async () => rejectSave(new Error('write failed')))
    answerDiscard('Cancel')
    expect(useUIStore.getState().pendingMemoryPath).toBeNull()
    expect(editor).toHaveAccessibleDescription('write failed')
    expect(editor).toHaveValue('newer draft')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(memoryApiMock.readFile.mock.calls).toEqual([
      ['-workspace-demo', 'MEMORY.md'],
      ['-workspace-demo', 'MEMORY.md'],
    ])
    expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(1)
  })

  it('keeps editing when an earlier list refresh finishes during a second write', async () => {
    await openLegacyMemory()
    const editor = await editDraft()
    const { files } = useMemoryStore.getState()
    let finishRefresh!: () => void
    memoryApiMock.listFiles.mockReturnValueOnce(new Promise(resolve => {
      finishRefresh = () => resolve({ files })
    }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(memoryApiMock.listFiles).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('status')).toHaveTextContent('Saved')

    let finishWrite!: () => void
    memoryApiMock.saveFile.mockReturnValueOnce(new Promise(resolve => {
      finishWrite = () => resolve({
        ok: true,
        file: { path: 'MEMORY.md', bytes: 12, updatedAt: '2026-05-01T00:02:00.000Z' },
      })
    }))
    memoryApiMock.readFile.mockResolvedValueOnce({ file: useMemoryStore.getState().selectedFile })
    fireEvent.change(editor, { target: { value: 'second write' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.change(editor, { target: { value: 'keep my draft' } })
    await act(async () => finishRefresh())
    expect(screen.getByRole('status')).toHaveTextContent('Saving')
    expect(screen.getByLabelText('Editor')).toHaveValue('keep my draft')
    await act(async () => finishWrite())
    expect(screen.getByLabelText('Editor')).toHaveValue('keep my draft')
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved')
    expect(memoryApiMock.saveFile).toHaveBeenCalledTimes(2)
    expect(memoryApiMock.saveFile).toHaveBeenLastCalledWith(expect.objectContaining({
      content: 'second write', expectedUpdatedAt: '2026-05-01T00:01:00.000Z',
    }))
  })

  it('asks before leaving a dirty file even when showing its preview', async () => {
    memoryApiMock.listFiles.mockResolvedValue({ files: [
      { path: 'MEMORY.md', name: 'MEMORY.md', title: 'MEMORY.md', bytes: 18, updatedAt: '2026-05-01T00:00:00.000Z', isIndex: true },
      { path: 'notes/manual.md', name: 'manual.md', title: 'Manual', bytes: 18, updatedAt: '2026-05-01T00:00:00.000Z', isIndex: false },
    ] })

    await openLegacyMemory()
    await screen.findByTestId('markdown-preview')
    act(() => useMemoryStore.setState({ draftContent: '# Unsaved preview' }))

    expect(screen.getByText('Unsaved')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Manual'))
    answerDiscard('Cancel')
    expect(memoryApiMock.readFile).not.toHaveBeenCalledWith('-workspace-demo', 'notes/manual.md')
    expect(useMemoryStore.getState().draftContent).toBe('# Unsaved preview')
    expect(screen.getByTestId('markdown-preview')).toHaveTextContent('Unsaved preview')
  })

  it('saves with the platform shortcut while editing and returns to preview mode', async () => {
    await openLegacyMemory()

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const editor = await screen.findByLabelText('Editor')
    fireEvent.change(editor, {
      target: { value: '# Project Memory\n\n- Shortcut save.\n' },
    })

    fireEvent.keyDown(document, { key: 's', metaKey: true })

    await waitFor(() => {
      expect(memoryApiMock.saveFile).toHaveBeenCalledWith({
        projectId: '-workspace-demo',
        path: 'MEMORY.md',
        content: '# Project Memory\n\n- Shortcut save.\n',
        expectedUpdatedAt: '2026-05-01T00:00:00.000Z',
        expectedBytes: 18,
      })
    })
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Shortcut save')
  })

  it('filters the unified resource tree by project path', async () => {
    memoryApiMock.listProjects.mockResolvedValue({
      projects: [
        {
          id: '-workspace-alpha',
          label: '/workspace/alpha',
          memoryDir: '/tmp/claude/projects/-workspace-alpha/memory',
          exists: true,
          fileCount: 1,
          isCurrent: true,
        },
        {
          id: '-workspace-beta',
          label: '/workspace/beta',
          memoryDir: '/tmp/claude/projects/-workspace-beta/memory',
          exists: true,
          fileCount: 2,
          isCurrent: false,
        },
      ],
    })

    render(<MemorySettings />)

    expect(await screen.findAllByText('workspace/alpha')).not.toHaveLength(0)
    expect(await screen.findByText('workspace/beta')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search projects or memory files...'), {
      target: { value: 'beta' },
    })

    expect(screen.queryByRole('button', { name: /workspace\/alpha/ })).not.toBeInTheDocument()
    expect(screen.getAllByText('workspace/beta').length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Toggle workspace/beta' }))
    await waitFor(() => {
      expect(useMemoryStore.getState().selectedProjectId).toBe('-workspace-beta')
    })
  })

  it('renders nested memory files as a collapsible resource tree', async () => {
    memoryApiMock.listFiles.mockResolvedValue({
      files: [
        {
          path: 'MEMORY.md',
          name: 'MEMORY.md',
          title: 'MEMORY.md',
          bytes: 18,
          updatedAt: '2026-05-01T00:00:00.000Z',
          type: 'project',
          description: 'Project conventions.',
          isIndex: true,
        },
        {
          path: 'notes/manual.md',
          name: 'manual.md',
          title: 'Manual',
          bytes: 42,
          updatedAt: '2026-05-01T00:02:00.000Z',
          type: 'guidance',
          description: 'Operator workflow.',
          isIndex: false,
        },
        {
          path: 'notes/archive/old.md',
          name: 'old.md',
          title: 'Old note',
          bytes: 24,
          updatedAt: '2026-05-01T00:03:00.000Z',
          isIndex: false,
        },
      ],
    })
    memoryApiMock.readFile.mockImplementation((_projectId: string, path: string) => Promise.resolve({
      file: {
        path,
        content: path === 'notes/manual.md' ? '# Manual\n' : '# Project Memory\n',
        updatedAt: '2026-05-01T00:00:00.000Z',
        bytes: 18,
      },
    }))

    await openLegacyMemory()

    expect(await screen.findByRole('button', { name: 'Toggle notes' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Toggle archive' })).toBeInTheDocument()
    expect(screen.getByText('Manual')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Toggle notes' }))
    expect(screen.queryByText('Manual')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search projects or memory files...'), {
      target: { value: 'manual' },
    })

    expect(screen.getByText('Manual')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Manual'))

    await waitFor(() => {
      expect(memoryApiMock.readFile).toHaveBeenCalledWith('-workspace-demo', 'notes/manual.md')
    })
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Manual')
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()
  })

  it.each(['notes/manual.md', 'notes/literal%20name.md', 'notes/name#hash.md'])(
    'opens linked memory markdown file %s from the parsed preview', async (targetPath) => {
    memoryApiMock.listFiles.mockResolvedValue({
      files: [
        {
          path: 'MEMORY.md',
          name: 'MEMORY.md',
          title: 'MEMORY.md',
          bytes: 48,
          updatedAt: '2026-05-01T00:00:00.000Z',
          type: 'project',
          description: 'Project conventions.',
          isIndex: true,
        },
        {
          path: targetPath,
          name: 'manual.md',
          title: 'Manual',
          bytes: 24,
          updatedAt: '2026-05-01T00:02:00.000Z',
          type: 'guidance',
          isIndex: false,
        },
      ],
    })
    memoryApiMock.readFile.mockImplementation((_projectId: string, path: string) => Promise.resolve({
      file: {
        path,
        content: path !== 'MEMORY.md'
          ? '# Manual\n'
          : `# Project Memory\n\n- [Manual](${targetPath.split('/').map(encodeURIComponent).join('/')})\n`,
        updatedAt: '2026-05-01T00:00:00.000Z',
        bytes: 48,
      },
    }))

    await openLegacyMemory()

    fireEvent.click(await screen.findByRole('link', { name: 'Manual' }))

    await waitFor(() => {
      expect(memoryApiMock.readFile).toHaveBeenCalledWith('-workspace-demo', targetPath)
    })
    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Manual')
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()
  })

  it('keeps frontmatter editable but removes it from the rendered preview', async () => {
    memoryApiMock.readFile.mockResolvedValue({
      file: {
        path: 'MEMORY.md',
        content: '---\ntype: project\n---\n\n# Project Memory\n',
        updatedAt: '2026-05-01T00:00:00.000Z',
        bytes: 39,
      },
    })

    await openLegacyMemory()

    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Project Memory')
    expect(screen.getByTestId('markdown-preview')).not.toHaveTextContent('type: project')

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))

    const editor = await screen.findByLabelText('Editor')
    expect(editor).toHaveValue('---\ntype: project\n---\n\n# Project Memory\n')
  })

  it('opens the exact memory file requested from chat', async () => {
    memoryApiMock.listProjects.mockResolvedValue({
      projects: [
        {
          id: '-workspace-demo',
          label: '/workspace/demo',
          memoryDir: '/tmp/claude/projects/-workspace-demo/memory',
          exists: true,
          fileCount: 0,
          isCurrent: true,
        },
        {
          id: '-workspace-other',
          label: '/workspace/other',
          memoryDir: '/tmp/claude/projects/-workspace-other/memory',
          exists: true,
          fileCount: 1,
          isCurrent: false,
        },
      ],
    })
    memoryApiMock.listFiles.mockImplementation((projectId: string) => Promise.resolve({
      files: projectId === '-workspace-other'
        ? [
            {
              path: 'preferences.md',
              name: 'preferences.md',
              title: 'preferences.md',
              bytes: 24,
              updatedAt: '2026-05-01T00:00:00.000Z',
              type: 'preference',
              isIndex: false,
            },
          ]
        : [],
    }))
    memoryApiMock.readFile.mockResolvedValue({
      file: {
        path: 'preferences.md',
        content: '# Preferences\n',
        updatedAt: '2026-05-01T00:00:00.000Z',
        bytes: 24,
      },
    })
    useUIStore.setState({
      pendingMemoryPath: '/tmp/claude/projects/-workspace-other/memory/preferences.md',
    })

    render(<MemorySettings />)

    expect(await screen.findByTestId('markdown-preview')).toHaveTextContent('Preferences')
    expect(screen.queryByLabelText('Editor')).not.toBeInTheDocument()
    expect(memoryApiMock.readFile).toHaveBeenCalledWith('-workspace-other', 'preferences.md')
    expect(useMemoryStore.getState().selectedProjectId).toBe('-workspace-other')
    expect(useUIStore.getState().pendingMemoryPath).toBeNull()
  })
})

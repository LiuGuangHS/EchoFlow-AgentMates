import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'

vi.mock('../../api/sessions', () => ({
  sessionsApi: {
    getRecentProjects: vi.fn(),
  },
}))

vi.mock('../../api/filesystem', () => ({
  filesystemApi: {
    browse: vi.fn(),
  },
}))

import { DirectoryPicker, RecentProjectsPanel } from './DirectoryPicker'
import { Modal } from '@/components/ui/Modal'
import { endConnection } from '@/api/connectionLifetime'
import { sessionsApi } from '../../api/sessions'
import { filesystemApi } from '../../api/filesystem'
import { getCachedRecentProjects, invalidateRecentProjectsCache } from '@/lib/recentProjectsCache'
import { browserHost } from '../../lib/desktopHost/browserHost'
import { useSettingsStore } from '@/stores/settingsStore'
import {
  captureProjectDisplayNameHydrationRevision,
  hydrateProjectDisplayNames,
} from '../../stores/projectDisplayNameStore'

function recentProject(realPath: string) {
  return {
    projectPath: realPath, realPath, projectName: realPath.split('/').pop()!,
    isGit: false, repoName: null, branch: null, modifiedAt: '', sessionCount: 1,
  }
}

describe('DirectoryPicker', () => {
  let originalInnerWidth: number

  beforeEach(() => {
    originalInnerWidth = window.innerWidth
    vi.mocked(filesystemApi.browse).mockReset()
    vi.mocked(sessionsApi.getRecentProjects).mockReset().mockResolvedValue({ projects: [] })
    act(() => {
      hydrateProjectDisplayNames({}, Number.MAX_SAFE_INTEGER)
    })
  })

  afterEach(() => {
    invalidateRecentProjectsCache()
    act(() => {
      hydrateProjectDisplayNames({}, Number.MAX_SAFE_INTEGER)
    })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth })
    Reflect.deleteProperty(window, 'desktopHost')
    vi.restoreAllMocks()
  })

  it('uses the source repository name as the fallback label for desktop worktree paths', () => {
    render(
      <DirectoryPicker
        value="/workspace/checkout/.claude/worktrees/desktop-feature-rail-12345678"
        onChange={vi.fn()}
      />,
    )

    expect(screen.getByRole('button')).toHaveTextContent('checkout')
    expect(screen.getByRole('button')).not.toHaveTextContent('desktop-feature-rail-12345678')
  })

  it('reactively updates an exact selected path to its custom display name while retaining its raw path tooltip', () => {
    const projectPath = '/workspace/project'
    render(<DirectoryPicker value={projectPath} onChange={vi.fn()} />)

    const trigger = screen.getByRole('button')
    expect(trigger).toHaveTextContent('project')

    act(() => {
      hydrateProjectDisplayNames(
        { [projectPath]: 'Custom project' },
        captureProjectDisplayNameHydrationRevision(),
      )
    })

    expect(trigger).toHaveTextContent('Custom project')
    expect(trigger).toHaveAttribute('title', projectPath)
  })

  it('links the search to its active project and returns focus after clearing or selecting', async () => {
    const projectPath = '/workspace/example'
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{
        projectPath, realPath: projectPath, projectName: 'example', repoName: 'example',
        isGit: false, branch: null, modifiedAt: '', sessionCount: 1,
      }],
    })
    const onChange = vi.fn()
    render(<DirectoryPicker value="" onChange={onChange} />)
    const trigger = screen.getByRole('button')
    fireEvent.click(trigger)
    const option = await screen.findByRole('option')
    const search = screen.getByRole('combobox', { name: /搜索项目|Search projects/ })
    await waitFor(() => expect(search).toHaveFocus())
    expect(search).toHaveAttribute('aria-controls', screen.getByRole('listbox').id)
    expect(search).toHaveAttribute('aria-activedescendant', option.id)

    fireEvent.change(search, { target: { value: 'missing' } })
    expect(search).not.toHaveAttribute('aria-activedescendant')
    const clear = screen.getByRole('button', { name: /清除搜索|Clear search/ })
    clear.focus()
    fireEvent.click(clear)
    expect(search).toHaveFocus()
    expect(search).toHaveValue('')
    fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 })
    fireEvent.compositionStart(search)
    fireEvent.keyDown(search, { key: 'Escape' })
    fireEvent.keyDown(search, { key: 'Enter' })
    fireEvent.compositionEnd(search)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith(projectPath)
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  describe('inside a modal', () => {
    const originalTouch = document.documentElement.getAttribute('data-touch-h5')
    afterEach(() => {
      if (originalTouch === null) document.documentElement.removeAttribute('data-touch-h5')
      else document.documentElement.setAttribute('data-touch-h5', originalTouch)
    })

    async function openPicker(touch = false) {
      if (touch) document.documentElement.setAttribute('data-touch-h5', 'true')
      const user = userEvent.setup()
      const onChange = vi.fn()
      const onClose = vi.fn()
      vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [{
        projectPath: '/demo/alpha', realPath: '/demo/alpha', projectName: 'Alpha', repoName: 'Alpha',
        isGit: false, branch: null, modifiedAt: '', sessionCount: 1,
      }] })
      const view = (visible: boolean) => (
        <Modal open onClose={onClose} title="Import" footer={<button type="button">Cancel import</button>}>
          {visible && <DirectoryPicker value="/demo/current" onChange={onChange} />}
        </Modal>
      )
      const { rerender } = render(view(true))
      const parent = screen.getByRole('dialog', { name: 'Import' })
      const trigger = within(parent).getByRole('button', { name: 'current' })
      await user.click(trigger)
      const search = await screen.findByRole('combobox')
      if (touch) {
        expect(search).not.toHaveFocus()
        await user.click(search)
      } else {
        await waitFor(() => expect(search).toHaveFocus())
      }
      const choose = screen.getByRole('button', { name: /选择其他文件夹|Choose a different folder/ })
      return { user, trigger, search, parent, choose, onChange, onClose, remove: () => rerender(view(false)) }
    }

    it.each([false, true])('cycles search, clear, results and browse in both directions (touch %s)', async touch => {
      const { user, search, choose, trigger, parent, onChange, onClose } = await openPicker(touch)
      await user.keyboard('Al')
      const clear = screen.getByRole('button', { name: /清除搜索|Clear search/ })
      const option = screen.getByRole('option')
      const first = touch
        ? within(screen.getByRole('dialog', { name: /最近|Recent/ })).getByRole('button', { name: /^(关闭|Close)$/ })
        : search
      for (const next of [clear, option, choose, first]) {
        await user.tab()
        expect(next).toHaveFocus()
      }
      for (const next of [choose, option, clear, search]) {
        await user.tab({ shift: true })
        expect(next).toHaveFocus()
      }
      if (!touch) expect(parent).toContainElement(screen.getByTestId('directory-picker-menu'))
      await user.keyboard('xyz')
      expect(screen.queryByRole('option')).toBeNull()
      await user.tab()
      await user.tab()
      expect(choose).toHaveFocus()
      await user.tab()
      expect(first).toHaveFocus()
      await user.click(search)
      fireEvent.compositionStart(search)
      fireEvent.keyDown(search, { key: 'Escape' })
      fireEvent.keyDown(search, { key: 'Enter' })
      fireEvent.compositionEnd(search)
      expect(search).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(trigger).toHaveFocus()
      expect(onClose).not.toHaveBeenCalled()
      expect(onChange).not.toHaveBeenCalled()
      await user.keyboard('{Escape}')
      expect(onClose).toHaveBeenCalledOnce()
    })

    it('leaves an already consumed Escape with its owner', async () => {
      const { search, onClose } = await openPicker()
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      escape.preventDefault()
      fireEvent(search, escape)
      expect(search).toHaveFocus()
      expect(onClose).not.toHaveBeenCalled()
    })

    it('keeps keyboard focus inside the browser when the directory changes or is still loading', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof filesystemApi.browse>>>()
      vi.mocked(filesystemApi.browse).mockReturnValueOnce(pending.promise)
      const { user, choose, onChange } = await openPicker()
      await user.click(choose)
      const back = screen.getByRole('button', { name: /最近|Recent/ })
      expect(back).toHaveFocus()
      await user.tab({ shift: true })
      const menu = within(screen.getByTestId('directory-picker-menu'))
      expect(menu.getByRole('button', { name: 'current' })).toHaveFocus()
      await act(async () => pending.resolve({ currentPath: '/demo/current', parentPath: '/demo', entries: [] }))
      await user.tab()
      expect(menu.getByRole('button', { name: '..' })).toHaveFocus()
      await user.tab()
      expect(menu.getByRole('button', { name: /使用此文件夹|Use this folder/ })).toHaveFocus()
      await user.tab()
      expect(back).toHaveFocus()
      await user.click(back)
      await waitFor(() => expect(screen.getByRole('combobox')).toHaveFocus())
      expect(onChange).not.toHaveBeenCalled()
    })

    it('returns from browsing to the touch sheet without focusing the search input', async () => {
      vi.mocked(filesystemApi.browse).mockResolvedValue({ currentPath: '/demo', parentPath: '/', entries: [] })
      const { user, choose, trigger } = await openPicker(true)
      await user.click(choose)
      const back = screen.getByRole('button', { name: /最近|Recent/ })
      expect(back).toHaveFocus()
      await user.click(back)
      const sheet = screen.getByRole('dialog', { name: /最近|Recent/ })
      expect(sheet).toHaveFocus()
      await user.tab({ shift: true })
      expect(screen.getByRole('button', { name: /选择其他文件夹|Choose a different folder/ })).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(trigger).toHaveFocus()
    })

    it('ignores a native result after its trigger disappears and keeps focus in the parent', async () => {
      const dialog = Promise.withResolvers<string | null>()
      const open = vi.fn().mockReturnValueOnce(dialog.promise)
      window.desktopHost = {
        ...browserHost, kind: 'electron', isDesktop: true,
        capabilities: { ...browserHost.capabilities, dialogs: true },
        dialogs: { ...browserHost.dialogs, open },
      }
      const { user, trigger, choose, remove, parent, onChange } = await openPicker()
      await user.click(choose)
      expect(trigger).toHaveFocus()
      remove()
      await act(async () => dialog.resolve('/demo/other'))
      expect(onChange).not.toHaveBeenCalled()
      expect(open).toHaveBeenCalledOnce()
      expect(within(parent).getByRole('button', { name: 'Close dialog' })).toHaveFocus()
    })
  })

  it('follows external scroll, skips list scrolling and releases the anchor on Escape', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [] })
    render(<DirectoryPicker value="/project" onChange={vi.fn()} />)
    const trigger = screen.getByRole('button')
    const measure = vi.spyOn(trigger, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(20, 20, 90, 30))
    fireEvent.click(trigger)
    const menu = await screen.findByTestId('directory-picker-menu')
    expect(menu).toHaveStyle({ top: '54px' })
    measure.mockClear()
    fireEvent.scroll(screen.getByRole('listbox'))
    expect(measure).not.toHaveBeenCalled()
    measure.mockReturnValue(new DOMRect(20, window.innerHeight - 60, 90, 30))
    fireEvent.scroll(window)
    expect(menu).toHaveStyle({ bottom: '64px' })
    expect(menu.style.top).toBe('')
    const search = screen.getByRole('combobox')
    search.focus()
    fireEvent.keyDown(search, { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(menu).not.toBeInTheDocument()
    measure.mockClear()
    fireEvent.resize(window)
    expect(measure).not.toHaveBeenCalled()
  })

  it('uses a custom display name for an exact recent project while selecting its real path', async () => {
    const projectPath = '/workspace/project'
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{
        projectPath,
        realPath: projectPath,
        projectName: 'project',
        repoName: 'NanmiCoder/OpenCutSkill',
        branch: 'main',
        isGit: true,
        modifiedAt: '2026-05-07T00:00:00.000Z',
        sessionCount: 1,
      }],
    })
    const onChange = vi.fn()

    render(<DirectoryPicker value="" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button'))
    await screen.findByText('NanmiCoder/OpenCutSkill')
    act(() => {
      hydrateProjectDisplayNames(
        { [projectPath]: 'Custom project' },
        captureProjectDisplayNameHydrationRevision(),
      )
    })
    const label = await screen.findByText('Custom project')
    fireEvent.click(label.closest('button')!)

    expect(onChange).toHaveBeenCalledWith(projectPath)
  })

  it('does not duplicate the branch in the selected project chip', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({
      projects: [{
        projectPath: '/workspace/project',
        realPath: '/workspace/project',
        projectName: 'project',
        repoName: 'NanmiCoder/OpenCutSkill',
        branch: 'main',
        isGit: true,
        modifiedAt: '2026-05-07T00:00:00.000Z',
        sessionCount: 1,
      }],
    })

    render(
      <DirectoryPicker
        value="/workspace/project"
        onChange={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button'))

    const trigger = await waitFor(() => screen.getAllByRole('button', { name: /NanmiCoder\/OpenCutSkill/ })[0])
    expect(trigger).toHaveTextContent('NanmiCoder/OpenCutSkill')
    expect(trigger).not.toHaveTextContent('main')
  })

  it('supports the flat workbar trigger variant without changing the selected label', async () => {
    const onChange = vi.fn()
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [recentProject('/workspace/other')] })
    render(
      <DirectoryPicker
        value="/workspace/project"
        onChange={onChange}
        variant="workbar"
      />,
    )

    const trigger = screen.getByRole('button')
    expect(trigger).toHaveTextContent('project')
    // ProjectEditorModal uses the workbench's outlined secondary button.
    expect(trigger).toHaveClass('workbench-key', 'h-9', 'rounded-[var(--radius-md)]', 'border', 'border-[var(--color-outline)]')
    expect(trigger).not.toHaveClass('rounded-full')
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('option', { name: /other/ }))
    expect(onChange).toHaveBeenCalledExactlyOnceWith('/workspace/other')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveFocus()
  })

  it('constrains long workbar project names without hiding the full path from hover users', () => {
    const longProjectName = 'project-with-a-very-long-directory-name-that-should-not-stretch-the-launch-bar'
    const longPath = `/workspace/${longProjectName}`

    render(
      <DirectoryPicker
        value={longPath}
        onChange={vi.fn()}
        variant="workbar"
      />,
    )

    const trigger = screen.getByRole('button')
    const label = screen.getByText(longProjectName)
    const triggerClasses = trigger.className.split(/\s+/)
    expect(trigger).toHaveAttribute('title', longPath)
    expect(triggerClasses).toContain('max-w-full')
    expect(triggerClasses).not.toContain('w-full')
    expect(trigger.parentElement?.className).toContain('max-w-[320px]')
    expect(label.className).toContain('truncate')
  })

  it('can show a Git icon for workbar projects before the recent-project cache is loaded', () => {
    render(
      <DirectoryPicker
        value="/workspace/project"
        onChange={vi.fn()}
        variant="workbar"
        isGitProject
      />,
    )

    expect(screen.getByRole('button').querySelector('svg')).toBeInTheDocument()
  })

  it('keeps the recent-project menu inside the viewport when the trigger is near the right edge', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [] })

    render(
      <DirectoryPicker
        value="/workspace/project"
        onChange={vi.fn()}
      />,
    )

    const trigger = screen.getByRole('button')
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      x: 920,
      y: 24,
      top: 24,
      left: 920,
      right: 1010,
      bottom: 60,
      width: 90,
      height: 36,
      toJSON: () => ({}),
    } as DOMRect)

    fireEvent.click(trigger)

    const menu = await screen.findByTestId('directory-picker-menu')
    expect(menu).toHaveStyle({ left: '612px', width: '400px' })
  })

  it('caps the menu at the room left below the trigger in a short window', async () => {
    const originalInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 620 })
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [] })

    try {
      render(<DirectoryPicker value="/workspace/project" onChange={vi.fn()} />)

      const trigger = screen.getByRole('button')
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        x: 40, y: 260, top: 260, left: 40, right: 130, bottom: 290, width: 90, height: 30,
        toJSON: () => ({}),
      } as DOMRect)

      fireEvent.click(trigger)

      // 620 - 290 (trigger bottom) - 4 (gap) - 12 (viewport margin): more room
      // below than above, yet less than the menu wants. It used to run off the
      // bottom edge of a window this short.
      const menu = await screen.findByTestId('directory-picker-menu')
      expect(menu).toHaveStyle({ top: '294px', maxHeight: '314px' })
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight })
    }
  })

  it('renders browse entries without nesting interactive buttons', async () => {
    vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects: [] })
    vi.mocked(filesystemApi.browse).mockResolvedValue({
      currentPath: '/workspace',
      parentPath: '/Users/nanmi',
      entries: [{ name: 'project', path: '/workspace/project', isDirectory: true }],
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    render(<DirectoryPicker value="" onChange={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: /选择项目|Select a project/ }))
    fireEvent.click(await screen.findByText(/选择其他文件夹|Choose a different folder/))

    expect(await screen.findByRole('button', { name: /project/ })).toBeInTheDocument()
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('validateDOMNesting'))

    errorSpy.mockRestore()
  })

  describe('projects on this phone', () => {
    const root = '/private/project'
    const localProject = { root, draftPaths: [root + '/Notes', root + '/Before first send', '', '/another/app'] }
    const locale = useSettingsStore.getState().locale

    beforeEach(() => {
      useSettingsStore.setState({ locale: 'en' })
    })

    afterEach(() => {
      act(() => useSettingsStore.setState({ locale }))
    })

    it('offers only unique accessible project names and keeps the phone root out of the UI', async () => {
      const projects = ['Notes', 'Images', 'Drafts/Secrets', '.private', '../escape', ' trailing ']
        .map(name => recentProject(root + '/' + name))
      vi.mocked(sessionsApi.getRecentProjects).mockResolvedValue({ projects })
      const onChange = vi.fn()
      render(<DirectoryPicker localProject={localProject} value={root} onChange={onChange} />)
      const trigger = screen.getByRole('button', { name: 'Default project' })
      trigger.focus()
      fireEvent.click(trigger)
      expect(screen.getByRole('dialog', { name: 'Project on this phone' })).toHaveFocus()
      const images = await screen.findByRole('option', { name: 'Images' })
      expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Notes', 'Before first send', 'Images'])
      expect(screen.queryByText('Choose a different folder')).toBeNull()
      expect(document.body).not.toHaveTextContent(root)
      expect(screen.queryByTitle(root)).toBeNull()
      fireEvent.click(images)
      expect(onChange).toHaveBeenCalledExactlyOnceWith(root + '/Images')
      expect(trigger).toHaveFocus()
      expect(filesystemApi.browse).not.toHaveBeenCalled()
    })

    it('keeps opening a saved project separate from retargeting the current draft', async () => {
      const onChange = vi.fn()
      const onRetarget = vi.fn()
      const settings = { ...localProject, onRetarget }
      render(<DirectoryPicker localProject={settings} value={root + '/Notes'} onChange={onChange} />)
      const trigger = screen.getByRole('button', { name: 'Notes' })
      await act(async () => { fireEvent.click(trigger) })
      const input = screen.getByLabelText('Project name')
      expect(input).toHaveValue('Notes')
      expect(screen.queryByRole('button', { name: 'Use current draft here' })).toBeNull()
      fireEvent.change(input, { target: { value: '../another' } })
      expect(screen.getByRole('button', { name: 'Open project' })).toBeDisabled()
      expect(screen.queryByRole('button', { name: 'Use current draft here' })).toBeNull()
      fireEvent.change(input, { target: { value: ' Before first send ' } })
      fireEvent.click(screen.getByRole('button', { name: 'Use current draft here' }))
      expect(onRetarget).toHaveBeenCalledExactlyOnceWith(root + '/Before first send')
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
      await act(async () => { fireEvent.click(trigger) })
      fireEvent.change(screen.getByLabelText('Project name'), { target: { value: ' Before first send ' } })
      fireEvent.click(screen.getByRole('button', { name: 'Open project' }))
      expect(onChange).toHaveBeenCalledExactlyOnceWith(root + '/Before first send')
      expect(onRetarget).toHaveBeenCalledOnce()
    })

    it('honors the launch lock and keeps name editing local to the active sheet', async () => {
      const onChange = vi.fn()
      const picker = (disabled: boolean) => (
        <DirectoryPicker localProject={localProject} value={root + '/Notes'} disabled={disabled} onChange={onChange} />
      )
      const view = render(picker(false))
      const trigger = screen.getByRole('button', { name: 'Notes' })
      await act(async () => { fireEvent.click(trigger) })
      const input = screen.getByLabelText('Project name')
      fireEvent.compositionStart(input)
      fireEvent.keyDown(input, { key: 'Escape' })
      fireEvent.compositionEnd(input)
      expect(input).toBeVisible()
      fireEvent.change(input, { target: { value: 'Other' } })
      view.rerender(picker(true))
      expect(trigger).toBeDisabled()
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(onChange).not.toHaveBeenCalled()
      view.rerender(picker(false))
      await act(async () => { fireEvent.click(trigger) })
      expect(screen.getByLabelText('Project name')).toHaveValue('Notes')
      fireEvent.change(screen.getByLabelText('Project name'), { target: { value: '  Weekend plans  ' } })
      fireEvent.click(screen.getByRole('button', { name: 'Select' }))
      expect(onChange).toHaveBeenCalledExactlyOnceWith(root + '/Weekend plans')
    })

    it('keeps unassigned and default drafts distinct even when the recent scan fails', async () => {
      vi.mocked(sessionsApi.getRecentProjects).mockRejectedValue(new Error('offline'))
      const onChange = vi.fn()
      const settings = { root, draftPaths: [root, ''] }
      render(<DirectoryPicker localProject={settings} value={root + '/Notes'} onChange={onChange} />)
      const trigger = screen.getByRole('button', { name: 'Notes' })
      await act(async () => { fireEvent.click(trigger) })
      fireEvent.click(screen.getByRole('button', { name: 'Draft without a project' }))
      await act(async () => { fireEvent.click(trigger) })
      fireEvent.click(screen.getByRole('option', { name: 'Default project' }))
      expect(onChange.mock.calls).toEqual([[''], [root]])
    })

    it('discards the previous phone edit and late project list even when both roots match', async () => {
      const first = Promise.withResolvers<Awaited<ReturnType<typeof sessionsApi.getRecentProjects>>>()
      vi.mocked(sessionsApi.getRecentProjects).mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({ projects: [recentProject(root + '/Second')] })
      const onChange = vi.fn()
      const settings = { root, draftPaths: [root + '/First draft'] }
      const view = render(<DirectoryPicker localProject={settings} value={root} onChange={onChange} />)
      fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
      expect(screen.getByRole('option', { name: 'First draft' })).toBeEnabled()
      fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'First edit' } })
      act(() => endConnection())
      expect(screen.queryByRole('dialog')).toBeNull()
      view.rerender(<DirectoryPicker localProject={{ root, draftPaths: [] }} value={root} onChange={onChange} />)
      fireEvent.click(screen.getByRole('button', { name: 'Default project' }))
      await screen.findByRole('option', { name: 'Second' })
      await act(async () => first.resolve({ projects: [recentProject(root + '/First')] }))
      expect(screen.getByLabelText('Project name')).toHaveValue('')
      expect(screen.queryByRole('option', { name: /First/ })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Draft without a project' })).toBeNull()
      expect(onChange).not.toHaveBeenCalled()
    })
  })

  it('clears cached project rows and labels when a new host reuses a path', async () => {
    const path = '/workspace/shared'
    const project = recentProject(path)
    vi.mocked(sessionsApi.getRecentProjects)
      .mockResolvedValueOnce({ projects: [{ ...project, repoName: 'Previous host' }] })
      .mockResolvedValueOnce({ projects: [{ ...project, repoName: 'Next host' }] })
    render(<DirectoryPicker value={path} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'shared' }))
    await screen.findByRole('option', { name: /Previous host/ })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'Previous host' })).toBeInTheDocument()
    act(() => endConnection())
    expect(getCachedRecentProjects()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'shared' }))
    expect(await screen.findByRole('option', { name: /Next host/ })).toBeVisible()
    expect(screen.queryByText('Previous host')).toBeNull()
  })

  describe('folder browsing', () => {
    type Directory = Awaited<ReturnType<typeof filesystemApi.browse>>
    const browse = vi.mocked(filesystemApi.browse)
    const home: Directory = {
      currentPath: '/workspace', parentPath: '/',
      entries: [{ name: 'atlas', path: '/workspace/atlas', isDirectory: true }],
    }
    const child = { currentPath: '/workspace/atlas', parentPath: '/workspace', entries: [] }
    const confirm = () => screen.getByRole('button', { name: /使用此文件夹|Use this folder/ })
    async function chooseFolder() {
      const button = await screen.findByRole('button', { name: /选择其他文件夹|Choose a different folder/ })
      await act(async () => { fireEvent.click(button) })
    }

    async function openBrowser() {
      const onChange = vi.fn()
      render(<DirectoryPicker value="" onChange={onChange} />)
      const trigger = screen.getByRole('button')
      fireEvent.click(trigger)
      await chooseFolder()
      return { trigger, onChange }
    }

    it('keeps the first browse pending when a late recent-project scan finishes', async () => {
      const recent = Promise.withResolvers<Awaited<ReturnType<typeof sessionsApi.getRecentProjects>>>()
      const initial = Promise.withResolvers<Directory>()
      vi.mocked(sessionsApi.getRecentProjects).mockReturnValueOnce(recent.promise)
      browse.mockReturnValueOnce(initial.promise)
      const { onChange } = await openBrowser()
      await act(async () => recent.resolve({ projects: [] }))
      expect(confirm()).toBeDisabled()
      expect(screen.getByRole('status')).toBeInTheDocument()
      expect(getCachedRecentProjects()).toBeNull()
      await act(async () => initial.resolve(home))
      fireEvent.click(confirm())
      expect(onChange.mock.calls).toEqual([['/workspace']])
    })

    it('blocks the previous directory during navigation and failure, then retries the requested path', async () => {
      const pending = Promise.withResolvers<Directory>()
      const retry = Promise.withResolvers<Directory>()
      browse.mockResolvedValueOnce(home).mockReturnValueOnce(pending.promise).mockReturnValueOnce(retry.promise)
      const { onChange } = await openBrowser()
      fireEvent.click(await screen.findByRole('button', { name: 'atlas' }))
      expect(confirm()).toBeDisabled()
      await act(async () => pending.reject(new Error('denied')))
      expect(screen.getByRole('alert')).toHaveTextContent(/目录加载失败|Failed to load directory/)
      expect(confirm()).toBeDisabled()
      expect(screen.queryByRole('button', { name: /^(选择|Select)$/ })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /重试|Retry/ }))
      expect(browse.mock.calls.map(([path]) => path)).toEqual([undefined, child.currentPath, child.currentPath])
      expect(confirm()).toBeDisabled()
      expect(onChange).not.toHaveBeenCalled()
      await act(async () => retry.resolve({ ...child, currentPath: '/canonical/Atlas ' }))
      fireEvent.click(confirm())
      expect(onChange.mock.calls).toEqual([['/canonical/Atlas ']])
    })

    it.each(['success', 'failure'])('ignores late child %s after navigating to the root', async (outcome) => {
      const pending = Promise.withResolvers<Directory>()
      browse.mockResolvedValueOnce(home).mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce({ currentPath: '/', parentPath: '/', entries: [] })
      const { onChange } = await openBrowser()
      fireEvent.click(await screen.findByRole('button', { name: 'atlas' }))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '/' })) })
      expect(confirm()).toBeEnabled()
      await act(async () => {
        if (outcome === 'success') pending.resolve(child)
        else pending.reject(new Error('late error'))
      })
      fireEvent.click(confirm())
      expect(onChange.mock.calls).toEqual([['/']])
      expect(browse.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
    })

    it.each(['recent', 'Escape'])('discards the old request after returning via %s and reopening', async (via) => {
      const first = Promise.withResolvers<Directory>()
      const second = Promise.withResolvers<Directory>()
      browse.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const { trigger, onChange } = await openBrowser()
      if (via === 'recent') {
        fireEvent.click(screen.getByRole('button', { name: /最近|Recent/ }))
      } else {
        fireEvent.keyDown(document, { key: 'Escape' })
        expect(trigger).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(trigger)
      }
      await chooseFolder()
      await act(async () => first.resolve(child))
      expect(confirm()).toBeDisabled()
      expect(browse.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      await act(async () => second.resolve(home))
      fireEvent.click(confirm())
      expect(onChange.mock.calls).toEqual([['/workspace']])
    })

    it('rejects an empty path and preserves direct selection in an embedded touch panel', async () => {
      browse.mockResolvedValueOnce({ ...home, currentPath: '' }).mockResolvedValueOnce(home)
      const onSelect = vi.fn()
      render(<RecentProjectsPanel value="/workspace" touch onSelect={onSelect} />)
      await chooseFolder()
      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(confirm()).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: /重试|Retry/ }))
      fireEvent.click(await screen.findByRole('button', { name: /^(选择|Select)$/ }))
      expect(onSelect.mock.calls).toEqual([[child.currentPath]])
      expect(getCachedRecentProjects()).toBeNull()
    })

    it('abandons an embedded touch browse on host switch without replaying the old path', async () => {
      const pending = Promise.withResolvers<Directory>()
      browse.mockReturnValueOnce(pending.promise)
      const onSelect = vi.fn()
      render(<RecentProjectsPanel value="/workspace" touch onSelect={onSelect} />)
      await chooseFolder()
      await act(async () => endConnection())
      expect(browse.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      await act(async () => pending.resolve(home))
      expect(screen.queryByRole('button', { name: 'atlas' })).toBeNull()
      expect(screen.getByRole('combobox')).toHaveValue('')
      expect(browse).toHaveBeenCalledOnce()
      expect(onSelect).not.toHaveBeenCalled()
    })
  })

  it.each(['host', 'lock'])('ignores a pending native selection after a %s change', async change => {
    const dialog = Promise.withResolvers<string | null>()
    const open = vi.fn().mockReturnValue(dialog.promise)
    window.desktopHost = {
      ...browserHost, kind: 'electron', isDesktop: true,
      capabilities: { ...browserHost.capabilities, dialogs: true },
      dialogs: { ...browserHost.dialogs, open },
    }
    const onChange = vi.fn()
    const view = render(<DirectoryPicker value="" onChange={onChange} />)
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(await screen.findByText(/选择其他文件夹|Choose a different folder/))
    expect(open).toHaveBeenCalledOnce()
    if (change === 'host') act(() => endConnection())
    else view.rerender(<DirectoryPicker value="" onChange={onChange} disabled />)
    await act(async () => dialog.resolve('/previous/choice'))
    expect(onChange).not.toHaveBeenCalled()
  })

  it.each(['/workspace/native-project', 'C:\\Work Dir\\项目', null])('handles the native folder result %s after closing the picker', async (path) => {
    const dialog = Promise.withResolvers<string | null>()
    const open = vi.fn().mockReturnValue(dialog.promise)
    window.desktopHost = {
      ...browserHost,
      kind: 'electron',
      isDesktop: true,
      capabilities: {
        ...browserHost.capabilities,
        dialogs: true,
      },
      dialogs: {
        ...browserHost.dialogs,
        open,
      },
    }
    const onChange = vi.fn()

    render(<DirectoryPicker value="" onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: /选择项目|Select a project/ }))
    fireEvent.click(await screen.findByText(/选择其他文件夹|Choose a different folder/))

    expect(screen.queryByTestId('directory-picker-menu')).not.toBeInTheDocument()
    await act(async () => dialog.resolve(path))
    expect(onChange.mock.calls).toEqual(path === null ? [] : [[path]])
    expect(open).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: expect.any(String),
    })
    expect(filesystemApi.browse).not.toHaveBeenCalled()
  })
})

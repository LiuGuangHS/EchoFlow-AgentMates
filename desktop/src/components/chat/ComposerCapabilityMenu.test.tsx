import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Plug } from 'lucide-react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom'
import { ComposerCapabilityMenu } from './ComposerCapabilityMenu'
import { sessionCollaborationApi } from '@/api/sessionCollaboration'
import { filesystemApi } from '@/api/filesystem'
import type { ComposerReferenceCandidate } from '@/types/composerReference'
import type { CapabilityMenuSection } from './capabilityMenuModel'

vi.mock('@/api/sessionCollaboration', () => ({ sessionCollaborationApi: { list: vi.fn() } }))
vi.mock('@/api/filesystem', () => ({ filesystemApi: { browse: vi.fn(), search: vi.fn() } }))
const initialWidth = window.innerWidth
beforeEach(() => {
  vi.mocked(sessionCollaborationApi.list).mockClear().mockResolvedValue({ sessions: [] })
  vi.mocked(filesystemApi.search).mockResolvedValue({ currentPath: '/work', parentPath: '/', entries: [] })
})
afterEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: initialWidth })
})

const designSkill: ComposerReferenceCandidate = { kind: 'skill', id: 'design', name: 'design', displayName: 'Design', description: 'Create interfaces', source: 'user', modelText: 'Use design' }
const videoPlugin: ComposerReferenceCandidate = { kind: 'plugin', id: 'video', name: 'video', displayName: 'Video Studio', description: 'Create videos', source: 'plugin', modelText: 'Use video' }

function fixtureSections(): CapabilityMenuSection[] {
  return [
    {
      id: 'use',
      title: 'For this task',
      showTitle: true,
      items: [
        {
          key: 'skills',
          label: 'Skills',
          description: 'Add a skill to this chat',
          icon: { kind: 'slash' },
          count: 1,
          children: [
            {
              key: 'skill:design',
              label: 'Design',
              description: 'Create interfaces',
              icon: { kind: 'slash' },
              group: 'Recently used',
              action: { type: 'insertMention', reference: designSkill },
            },
            {
              key: 'skills:all',
              label: 'All skills',
              icon: { kind: 'slash' },
              count: 1,
              children: [{
                key: 'skill:design',
                label: 'Design',
                icon: { kind: 'slash' },
                action: { type: 'insertMention', reference: designSkill },
              }],
            },
            {
              key: 'market-skill:pptx',
              label: 'pptx',
              description: 'Build slides',
              icon: { kind: 'slash' },
              group: 'Popular',
              action: { type: 'installSkill', id: 'pptx', name: 'pptx' },
              button: { label: 'Install', action: { type: 'installSkill', id: 'pptx', name: 'pptx' } },
            },
            {
              key: 'skills:browse',
              label: 'Browse the skill market',
              icon: { kind: 'slash' },
              action: { type: 'market', section: 'skills' },
            },
          ],
        },
        {
          key: 'connectors',
          label: 'Connectors',
          icon: { kind: 'slash' },
          children: [{
            key: 'connector:github',
            label: 'GitHub',
            icon: { kind: 'slash' },
            status: 'ok',
            group: 'Connected',
            action: { type: 'market', section: 'plugins', connectorId: 'github' },
          }],
        },
        {
          key: 'add-files',
          label: 'Add files or photos',
          icon: { kind: 'slash' },
          action: { type: 'attachment' },
        },
      ],
    },
    {
      id: 'run',
      title: 'How it runs',
      showTitle: true,
      items: [{
        key: 'computer-use',
        label: 'Computer Use',
        description: 'Let Claude operate apps',
        icon: { kind: 'slash' },
        switch: { checked: false, disabled: false },
        action: { type: 'toggleComputerUse' },
      }],
    },
    {
      id: 'more',
      title: 'More tools',
      showTitle: false,
      items: [
        {
          key: 'agents',
          label: 'Agents',
          icon: { kind: 'slash' },
          count: 1,
          children: [{
            key: 'agent:debugger',
            label: 'debugger',
            description: 'Debug failures',
            icon: { kind: 'slash' },
            action: { type: 'insertSlashText', command: 'agent debugger' },
          }],
        },
        {
          key: 'slash-commands',
          label: 'Slash commands',
          icon: { kind: 'slash' },
          action: { type: 'slashTrigger' },
        },
      ],
      searchOnly: [{ key: 'plugin:video', label: 'Video Studio', icon: { kind: 'slash' }, action: { type: 'insertMention', reference: videoPlugin } }],
    },
  ]
}

function renderMenu(overrides: Partial<Parameters<typeof ComposerCapabilityMenu>[0]> = {}) {
  const onAction = vi.fn()
  const onClose = vi.fn()
  render(
    <ComposerCapabilityMenu
      id="cap"
      sections={fixtureSections()}
      onAction={onAction}
      onClose={onClose}
      {...overrides}
    />,
  )
  return { onAction, onClose }
}

function searchInput(): HTMLElement {
  return screen.getByRole('combobox')
}

function rootList(): HTMLElement {
  return screen.getByRole('listbox', { name: 'Open composer tools' })
}

describe('ComposerCapabilityMenu', () => {
  it('titles the two groups and dispatches a leaf action on click', () => {
    const { onAction } = renderMenu()
    expect(within(rootList()).getByText('For this task')).toBeInTheDocument()
    expect(within(rootList()).getByText('How it runs')).toBeInTheDocument()
    // The trailing tools group stands on its hairline without a title.
    expect(within(rootList()).queryByText('More tools', { selector: '[role="presentation"]' })).not.toBeInTheDocument()
    fireEvent.click(within(rootList()).getByRole('option', { name: /Slash commands/ }))
    expect(onAction).toHaveBeenCalledWith({ type: 'slashTrigger' })

    fireEvent.click(screen.getByRole('option', { name: /Add files or photos/ }))
    expect(onAction).toHaveBeenCalledWith({ type: 'attachment' })
  })

  it('opens a category beside the root on hover and keeps the root in view', () => {
    const { onAction } = renderMenu()
    fireEvent.mouseEnter(screen.getByRole('option', { name: /Skills/ }))
    const flyout = screen.getByTestId('capability-flyout')
    expect(within(flyout).getByText('Skills')).toBeInTheDocument()
    expect(within(flyout).getByText('Recently used')).toBeInTheDocument()
    expect(within(flyout).getByText('Create interfaces')).toBeInTheDocument()
    // The root list is still there, its open category marked.
    expect(within(rootList()).getByRole('option', { name: /Skills/ })).toHaveAttribute('aria-selected', 'true')

    // Hovering a sibling category swaps the panel; a leaf closes it.
    fireEvent.mouseEnter(screen.getByRole('option', { name: /Connectors/ }))
    expect(within(screen.getByTestId('capability-flyout')).getByRole('option', { name: 'GitHub' })).toBeInTheDocument()
    fireEvent.mouseEnter(screen.getByRole('option', { name: /Add files or photos/ }))
    expect(screen.queryByTestId('capability-flyout')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('option', { name: /Skills/ }))
    fireEvent.click(within(screen.getByTestId('capability-flyout')).getByRole('option', { name: /Design/ }))
    expect(onAction).toHaveBeenCalledWith({ type: 'insertMention', reference: designSkill })
  })

  it('opens the side panel level with its row and keeps it inside the window', () => {
    const rowTops: Record<string, number> = { Skills: 160, Connectors: 192 }
    let flyoutHeight = 120
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const label = this.getAttribute('role') === 'option' ? Object.keys(rowTops).find(key => this.querySelector(`#${this.id}-label`)?.textContent === key) : undefined
      const top = label ? rowTops[label]! : this.className.includes('bottom-full') ? 100 : 0
      return { top, height: label ? 32 : 0, bottom: top + (label ? 32 : 0), left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'capability-flyout' ? flyoutHeight : 0
    })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 })
    try {
      renderMenu()
      // Row top relative to the menu, title bar centred on the 32px row.
      fireEvent.mouseEnter(screen.getByRole('option', { name: /Skills/ }))
      expect(screen.getByTestId('capability-flyout').style.top).toBe('56px')
      fireEvent.mouseEnter(screen.getByRole('option', { name: /Connectors/ }))
      expect(screen.getByTestId('capability-flyout').style.top).toBe('88px')

      // Near the window bottom it lifts just enough to stay 8px clear.
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 })
      fireEvent.mouseEnter(screen.getByRole('option', { name: /Skills/ }))
      expect(screen.getByTestId('capability-flyout').style.top).toBe('56px')
      fireEvent.mouseEnter(screen.getByRole('option', { name: /Connectors/ }))
      expect(screen.getByTestId('capability-flyout').style.top).toBe('72px')

      // A panel taller than the window keeps its top edge on screen.
      flyoutHeight = 400
      fireEvent.mouseEnter(screen.getByRole('option', { name: /Skills/ }))
      expect(screen.getByTestId('capability-flyout').style.top).toBe('-92px')
    } finally {
      vi.restoreAllMocks()
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 })
    }
  })

  it('walks into a category with the keyboard and steps back one panel per Escape', () => {
    const { onAction, onClose } = renderMenu()
    const input = searchInput()

    // Root order: Skills → Connectors → Add files → Computer Use → Agents → Slash commands.
    fireEvent.keyDown(input, { key: 'ArrowRight' })
    const flyout = screen.getByTestId('capability-flyout')
    expect(input).toHaveAttribute('aria-controls', 'cap-sub-list')
    expect(input).not.toHaveAttribute('aria-activedescendant')

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const first = within(flyout).getByRole('option', { name: /Design/ })
    expect(input).toHaveAttribute('aria-activedescendant', first.id)
    fireEvent.keyDown(input, { key: 'ArrowLeft' })
    expect(screen.queryByTestId('capability-flyout')).not.toBeInTheDocument()

    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onAction).toHaveBeenCalledWith({ type: 'insertMention', reference: designSkill })

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('capability-flyout')).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('runs a row button once without also running the row', () => {
    const { onAction } = renderMenu()
    fireEvent.mouseEnter(screen.getByRole('option', { name: /Skills/ }))
    const flyout = screen.getByTestId('capability-flyout')
    expect(within(flyout).getByText('Popular')).toBeInTheDocument()
    fireEvent.click(within(flyout).getByRole('button', { name: 'Install' }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onAction).toHaveBeenCalledWith({ type: 'installSkill', id: 'pptx', name: 'pptx' })
  })

  it.each(['keyboard', 'pointer'] as const)('requires the explicit install action after selecting a market search result by %s', async method => {
    const user = userEvent.setup()
    const { onAction } = renderMenu()
    const search = searchInput()
    fireEvent.change(search, { target: { value: 'pptx' } })
    const candidate = screen.getByRole('option', { name: /pptx/ })
    expect(search).toHaveAttribute('aria-activedescendant', candidate.id)
    expect(candidate).toHaveAccessibleName(/Install/)
    if (method === 'keyboard') await user.keyboard('{Enter}')
    else await user.click(candidate)
    expect(onAction).not.toHaveBeenCalled()
    const install = screen.getByRole('button', { name: 'Install' })
    expect(install).toHaveFocus()
    expect(install).toHaveAccessibleDescription('pptx')
    if (method === 'keyboard') await user.keyboard('{Enter}')
    else await user.click(install)
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'installSkill', id: 'pptx', name: 'pptx' })
    expect(search).toHaveFocus()
  })

  it('names the action on a market row and only submits from the install button', async () => {
    const user = userEvent.setup()
    const { onAction } = renderMenu()
    await user.keyboard('{ArrowRight}{ArrowDown}{ArrowDown}{ArrowDown}')
    const candidate = screen.getByRole('option', { name: /pptx/ })
    expect(searchInput()).toHaveAttribute('aria-activedescendant', candidate.id)
    expect(candidate).toHaveAccessibleName(/Install/)
    const button = screen.getByRole('button', { name: 'Install' })
    expect(button.closest('[role="listbox"], [role="option"]')).toBeNull()
    await user.keyboard('{Enter}')
    expect(button).toHaveFocus()
    fireEvent.keyDown(button, { key: 'Enter', repeat: true })
    await user.click(candidate)
    expect(onAction).not.toHaveBeenCalled()
    expect(button).toHaveFocus()
    await user.keyboard(' ')
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'installSkill', id: 'pptx', name: 'pptx' })
  })

  it('keeps an installing skill visible and inert in both the skills panel and search', () => {
    const sections = fixtureSections()
    const item = sections[0]!.items[0]!.children![2]!
    item.disabled = true
    item.button = { ...item.button!, busy: true, label: 'Installing…' }
    const { onAction } = renderMenu({ sections })
    fireEvent.click(screen.getByRole('option', { name: 'Skills' }))
    const install = screen.getByRole('button', { name: 'Installing…' })
    expect(install).toBeDisabled()
    expect(install).toHaveAttribute('aria-busy', 'true')
    const row = screen.getByRole('option', { name: /pptx/ })
    expect(row).toHaveAttribute('aria-disabled', 'true')
    expect(row).toHaveAccessibleName(/Installing…/)
    fireEvent.click(row)
    fireEvent.change(searchInput(), { target: { value: 'pptx' } })
    const result = screen.getByRole('option', { name: /pptx/ })
    expect(result).toHaveAccessibleName(/Installing…/)
    fireEvent.click(result)
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    fireEvent.keyDown(searchInput(), { key: 'Tab' })
    expect(onAction).not.toHaveBeenCalled()
    expect(searchInput()).toHaveValue('pptx')
  })

  it('keeps a matching installed reference first and targets only the chosen market skill on Tab', async () => {
    const user = userEvent.setup()
    const sections = fixtureSections()
    const skills = sections[0]!.items[0]!.children!
    const action = { type: 'installSkill', id: 'market:design', name: 'Design' } as const
    skills.push({
      key: 'market-skill:design', label: 'Design', icon: { kind: 'slash' }, action,
      button: { label: 'Install', action },
    })
    const { onAction } = renderMenu({ sections })
    fireEvent.change(searchInput(), { target: { value: 'design' } })
    const mention = screen.getByRole('option', { name: 'Design' })
    expect(searchInput()).toHaveAttribute('aria-activedescendant', mention.id)
    await user.keyboard('{Enter}')
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'insertMention', reference: designSkill })
    onAction.mockClear()
    await user.keyboard('{ArrowDown}{Tab}')
    const target = screen.getByRole('button', { name: 'Install', description: 'Design' })
    expect(target).toHaveFocus()
    expect(onAction).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(onAction).toHaveBeenCalledExactlyOnceWith(action)
  })

  it('browses the full skill list in the side panel and returns with its back button', () => {
    renderMenu()
    fireEvent.mouseEnter(screen.getByRole('option', { name: /Skills/ }))
    fireEvent.click(within(screen.getByTestId('capability-flyout')).getByRole('option', { name: /All skills/ }))
    const flyout = screen.getByTestId('capability-flyout')
    expect(within(flyout).getByText('All skills')).toBeInTheDocument()
    expect(within(flyout).getByRole('listbox', { name: 'References' })).toBeInTheDocument()
    expect(within(flyout).getByRole('option', { name: 'Design' })).toBeInTheDocument()

    fireEvent.click(within(flyout).getByRole('button', { name: 'Back' }))
    expect(within(screen.getByTestId('capability-flyout')).getByText('Recently used')).toBeInTheDocument()
  })

  it('toggles a switch row without double-firing from the row click', () => {
    const { onAction } = renderMenu()
    const row = screen.getByRole('option', { name: 'Computer Use: Disabled' })
    fireEvent.click(row.querySelector('input[type="checkbox"]')!)
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onAction).toHaveBeenCalledWith({ type: 'toggleComputerUse' })
  })

  it('shows the switch state while searching and dispatches a single toggle', () => {
    const { onAction } = renderMenu()
    fireEvent.change(searchInput(), { target: { value: 'Computer Use' } })
    expect(screen.getByRole('option', { name: 'Computer Use: Disabled' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'toggleComputerUse' })
  })

  it('searches everything from the root, closing an open category', async () => {
    const { onAction } = renderMenu()
    fireEvent.mouseEnter(screen.getByRole('option', { name: /Connectors/ }))
    fireEvent.change(searchInput(), { target: { value: 'Design' } })
    expect(screen.queryByTestId('capability-flyout')).not.toBeInTheDocument()
    expect(await screen.findByRole('option', { name: 'Design' })).toBeInTheDocument()

    // Plugins that no sub-list shows are still found and mentioned.
    fireEvent.change(searchInput(), { target: { value: 'video' } })
    const option = await screen.findByRole('option', { name: 'Video Studio' })
    expect(searchInput()).toHaveAttribute('aria-activedescendant', option.id)
    fireEvent.keyDown(searchInput(), { key: 'Enter' })
    expect(onAction).toHaveBeenCalledWith({ type: 'insertMention', reference: videoPlugin })

    fireEvent.change(searchInput(), { target: { value: 'no-such-capability' } })
    expect(await screen.findByText('No matching references')).toBeInTheDocument()
    expect(sessionCollaborationApi.list).toHaveBeenCalledWith('no-such-capability', expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

it('opens a searched category in the side panel', () => {
  renderMenu()
  fireEvent.change(searchInput(), { target: { value: 'Connectors' } })
  fireEvent.keyDown(searchInput(), { key: 'Enter' })
  expect(searchInput()).toHaveValue('')
  expect(within(screen.getByTestId('capability-flyout')).getByRole('option', { name: 'GitHub' })).toBeInTheDocument()
})

it('keeps the root a list of names and leaves descriptions to the categories', () => {
  renderMenu()
  expect(screen.queryByText('Add a skill to this chat')).not.toBeInTheDocument()
  fireEvent.mouseEnter(screen.getByRole('option', { name: 'Skills' }))
  expect(screen.getByText('Build slides')).toBeInTheDocument()
})

it('steps back from a focused child control before closing the tools panel', () => {
  const { onClose } = renderMenu()
  fireEvent.keyDown(searchInput(), { key: 'ArrowRight' })
  const button = within(screen.getByTestId('capability-flyout')).getAllByRole('button')[0]!
  button.focus()
  fireEvent.keyDown(button, { key: 'Escape' })
  expect(screen.queryByTestId('capability-flyout')).not.toBeInTheDocument()
  expect(searchInput()).toHaveFocus()
  expect(onClose).not.toHaveBeenCalled()
})

it('finds project files through the same search and preserves their structured path', async () => {
  vi.mocked(filesystemApi.search).mockResolvedValue({ currentPath: '/work', parentPath: '/', entries: [{ name: 'README.md', path: '/work/README.md', isDirectory: false }] })
  const onSelectFile = vi.fn()
  const { onClose } = renderMenu({ cwd: '/work', onSelectFile })
  fireEvent.change(searchInput(), { target: { value: 'README' } })
  fireEvent.click(await screen.findByRole('option', { name: 'README.md' }))
  expect(onSelectFile).toHaveBeenCalledWith({ label: 'README.md', path: '/work/README.md', isDirectory: false })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('opens categories in place when the window has no room for a side panel', () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 480 })
  const { onClose } = renderMenu()
  fireEvent.mouseEnter(screen.getByRole('option', { name: /Skills/ }))
  expect(screen.queryByTestId('capability-flyout')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('option', { name: /Skills/ }))
  expect(screen.queryByRole('listbox', { name: 'Open composer tools' })).not.toBeInTheDocument()
  expect(screen.getByRole('option', { name: /Design/ })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(rootList()).toBeInTheDocument()
  expect(onClose).not.toHaveBeenCalled()
})

it.each(['popover', 'sheet'] as const)('leaves candidate keys to the IME in the %s until composition ends', presentation => {
  const { onAction, onClose } = renderMenu({ presentation })
  const input = searchInput()
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.compositionStart(input)
  const keys = ['Enter', 'Escape', 'ArrowUp', 'ArrowDown']
  const allowed = keys.map(key => fireEvent.keyDown(input, { key }))
  expect(onAction).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  expect(allowed).toEqual([true, true, true, true])
  fireEvent.compositionEnd(input)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'attachment' })
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledExactlyOnceWith('escape')
})

it('drills in place inside the phone sheet and backs up one level per Escape', () => {
  const { onClose } = renderMenu({ presentation: 'sheet' })
  fireEvent.click(screen.getByRole('option', { name: /Agents/ }))
  expect(screen.queryByTestId('capability-flyout')).not.toBeInTheDocument()
  expect(screen.getByRole('option', { name: /debugger/ })).toBeInTheDocument()
  fireEvent.keyDown(searchInput(), { key: 'Escape' })
  expect(screen.getByRole('option', { name: /Agents/ })).toBeInTheDocument()
  expect(onClose).not.toHaveBeenCalled()
})

it('swaps a logo that fails to load for its fallback and keeps absolute icon URLs', () => {
  const sections = fixtureSections()
  const connectors = sections[0]!.items[1]!
  connectors.children = [
    { key: 'connector:github', label: 'GitHub', icon: { kind: 'image', src: 'connectors/github.svg', fallback: Plug }, action: { type: 'market', section: 'plugins', connectorId: 'github' } },
    { key: 'connector:remote', label: 'Remote', icon: { kind: 'image', src: 'https://cdn.example.test/icon.png' }, action: { type: 'market', section: 'plugins' } },
  ]
  renderMenu({ sections })
  fireEvent.mouseEnter(screen.getByRole('option', { name: /Connectors/ }))
  const flyout = screen.getByTestId('capability-flyout')
  const github = within(flyout).getByRole('option', { name: 'GitHub' })
  const remote = within(flyout).getByRole('option', { name: 'Remote' })
  expect(remote.querySelector('img')).toHaveAttribute('src', 'https://cdn.example.test/icon.png')
  const logo = github.querySelector('img')!
  expect(logo.getAttribute('src')).toMatch(/\/connectors\/github\.svg$/)
  fireEvent.error(logo)
  expect(github.querySelector('img')).toBeNull()
  expect(github.querySelector('svg.lucide-plug')).toBeInTheDocument()
})

describe('the Agent mode row', () => {
  const modeSections = (locked: boolean, value = 'standard'): CapabilityMenuSection[] => [{
    id: 'run',
    title: 'How it runs',
    showTitle: true,
    items: [{
      key: 'agent-profile',
      label: 'Agent mode',
      icon: { kind: 'slash' },
      choice: {
        value,
        locked,
        options: [
          { value: 'standard', label: 'Standard', action: { type: 'setAgentProfile', profile: 'standard' } },
          { value: 'lean', label: 'Lean', action: { type: 'setAgentProfile', profile: 'lean' } },
        ],
      },
      detail: [{ text: 'Choose before the first message.' }, { label: 'Unavailable', text: 'Connectors (MCP).' }],
    }],
  }]

  it('picks a mode from the segmented control without running the row, and explains it underneath', () => {
    const { onAction } = renderMenu({ sections: modeSections(false) })
    const group = screen.getByRole('radiogroup', { name: 'Agent mode' })
    expect(within(group).getByRole('radio', { name: 'Standard' })).toBeChecked()
    fireEvent.click(within(group).getByRole('radio', { name: 'Lean' }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onAction).toHaveBeenCalledWith({ type: 'setAgentProfile', profile: 'lean' })
    const detail = screen.getByTestId('agent-profile-detail')
    expect(detail).toHaveTextContent('Choose before the first message.')
    expect(detail).toHaveTextContent('Unavailable Connectors (MCP).')
  })

  it('reaches the selected mode from search before the keyboard changes it', async () => {
    const user = userEvent.setup()
    const { onAction } = renderMenu({ sections: modeSections(false) })
    fireEvent.change(searchInput(), { target: { value: 'Agent mode' } })
    expect(screen.getByRole('option', { name: /Agent mode.*Standard/ })).toBeInTheDocument()
    await user.keyboard('{Enter}')
    const selected = screen.getByRole('radio', { name: 'Standard' })
    expect(selected).toHaveFocus()
    expect(selected.closest('[role="option"], [role="listbox"]')).toBeNull()
    expect(onAction).not.toHaveBeenCalled()
    await user.keyboard('{ArrowRight}')
    expect(onAction).toHaveBeenCalledExactlyOnceWith({ type: 'setAgentProfile', profile: 'lean' })
  })

  it('shows a locked row as it is, with nothing to pick', () => {
    const { onAction } = renderMenu({ sections: modeSections(true, 'lean') })
    const group = screen.getByRole('radiogroup', { name: 'Agent mode' })
    expect(within(group).getByRole('radio', { name: 'Lean' })).toBeChecked()
    for (const radio of within(group).getAllByRole('radio')) expect(radio).toBeDisabled()
    fireEvent.click(within(group).getByRole('radio', { name: 'Standard' }))
    expect(onAction).not.toHaveBeenCalled()
  })
})

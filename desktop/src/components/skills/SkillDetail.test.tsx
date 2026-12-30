import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('../markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({
    content,
    variant,
    className,
  }: {
    content: string
    variant?: string
    className?: string
  }) => (
    <div
      data-testid="markdown-renderer"
      data-content={content}
      data-variant={variant}
      data-classname={className}
    />
  ),
}))

vi.mock('../chat/CodeViewer', () => ({
  CodeViewer: ({ code }: { code: string }) => <div data-testid="code-viewer">{code}</div>,
}))

import { SkillDetail } from './SkillDetail'
import { useSkillStore } from '../../stores/skillStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { useMarketStore } from '../../stores/marketStore'
import { useSessionStore } from '../../stores/sessionStore'
import { useUIStore } from '../../stores/uiStore'
import { marketApi } from '../../api/market'
import * as phone from '../../lib/phoneWorkspace'
import type { SkillDetail as LocalSkill } from '../../types/skill'

const fetchSkills = vi.fn()
const fetchSkillDetail = vi.fn()
const clearSelection = vi.fn(() => {
  useSkillStore.setState({ selectedSkill: null })
})

beforeEach(() => {
  useSettingsStore.setState({ locale: 'en' })
  useSkillStore.setState({
    skills: [],
    selectedSkill: null,
    selectedSkillContext: null,
    isLoading: false,
    isDetailLoading: false,
    error: null,
    fetchSkills,
    fetchSkillDetail,
    clearSelection,
  })
  fetchSkills.mockReset()
  fetchSkillDetail.mockReset()
  clearSelection.mockClear()
})

describe('local installation identity', () => {
  const skill: LocalSkill = {
    meta: {
      name: 'demo', description: 'Guide', source: 'user', version: '9.0',
      userInvocable: true, contentLength: 20, hasDirectory: true,
    },
    marketMeta: { id: 'clawhub:demo', source: 'clawhub', slug: 'demo', owner: 'alice', version: '1.0' },
    marketUninstallToken: 'a'.repeat(64),
    files: [], tree: [], skillRoot: '/fixture/skills/demo',
  }

  afterEach(() => {
    vi.restoreAllMocks()
    useMarketStore.setState(useMarketStore.getInitialState())
  })

  it.each([
    [undefined, 'v1.0'], ['1.1', 'v1.1'], [null, 'Unknown version'],
  ] as const)('uses the inspected release %s instead of the file declaration', (installedVersion, label) => {
    useSkillStore.setState({ selectedSkill: { ...skill, meta: { ...skill.meta, installedVersion } } })
    render(<SkillDetail />)
    expect(screen.getByText(label)).toBeVisible()
    expect(screen.queryByText('v9.0')).toBeNull()
  })

  it('keeps the declared version for a user skill without a market marker', () => {
    useSkillStore.setState({ selectedSkill: { ...skill, marketMeta: undefined } })
    render(<SkillDetail />)
    expect(screen.getByTestId('skill-detail-version')).toHaveTextContent('v9.0')
  })

  describe('phone skill details', () => {
    const root = '/app/project'

    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')))
      useSessionStore.setState({ activeSessionId: null, sessions: [] })
      useUIStore.setState({ newSessionDraft: null })
      useSkillStore.setState({ selectedSkill: skill, selectedSkillContext: root })
    })

    afterEach(() => {
      cleanup()
      useUIStore.setState({ newSessionDraft: null })
      vi.unstubAllGlobals()
    })

    function connect(projectRoot?: string) {
      const workspace = new phone.PhoneWorkspace({ postMessage: vi.fn() })
      workspace.connected = true
      workspace.projectRoot = projectRoot
      return vi.spyOn(phone, 'getPhoneWorkspace').mockReturnValue(workspace)
    }

    it.each(['local', 'legacy', 'unverified'])('shows the inspected release with no %s removal controls', kind => {
      connect(root)
      useSkillStore.setState({ selectedSkill: {
        ...skill,
        localUninstall: kind === 'local' ? { dirName: 'demo', instanceId: 'b'.repeat(64) } : undefined,
        marketUninstallToken: kind === 'legacy' ? skill.marketUninstallToken : undefined,
      } })
      render(<SkillDetail embedded />)
      expect(screen.getByText('v1.0')).toBeVisible()
      expect(screen.queryByRole('button', { name: /Uninstall|Copy path|Check again/ })).toBeNull()
      expect(screen.queryByText(skill.skillRoot)).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
    })

    it('clears the previous project detail when the draft changes directory', () => {
      connect(root)
      render(<SkillDetail />)
      expect(screen.getByText('v1.0')).toBeVisible()
      act(() => useUIStore.setState({ newSessionDraft: { workDir: root + '/next', revision: 1, hasContent: false } }))
      expect(screen.queryByText('v1.0')).toBeNull()
      expect(clearSelection).toHaveBeenCalledOnce()
      expect(fetchSkillDetail).not.toHaveBeenCalled()
    })

    it('discards a desktop detail when the phone has no local project', () => {
      connect()
      const view = render(<SkillDetail />)
      expect(view.container).toBeEmptyDOMElement()
      expect(clearSelection).toHaveBeenCalledOnce()
    })

    it('dismisses a pending desktop confirmation when entering a read-only workspace', () => {
      const view = render(<SkillDetail />)
      fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
      expect(screen.getByRole('dialog')).toBeVisible()
      const workspace = connect(root)
      view.rerender(<SkillDetail />)
      expect(screen.queryByRole('dialog')).toBeNull()
      workspace.mockReturnValue(null)
      view.rerender(<SkillDetail />)
      expect(screen.getByTestId('local-skill-uninstall-button')).toBeVisible()
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
    })
  })

  it('retains the inspected copy when a legacy uninstall returns an unsuccessful receipt', async () => {
    useSkillStore.setState({ selectedSkill: skill })
    const toast = vi.spyOn(useUIStore.getState(), 'addToast').mockImplementation(() => {})
    vi.spyOn(marketApi, 'uninstall').mockResolvedValue({ ok: false, skill: null, removedPath: '' })
    render(<SkillDetail />)
    fireEvent.click(screen.getByTestId('local-skill-uninstall-button'))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Uninstall' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })))
    expect(useSkillStore.getState().selectedSkill).toBe(skill)
    expect(fetchSkills).not.toHaveBeenCalled()
    expect(clearSelection).not.toHaveBeenCalled()
  })
})

describe('SkillDetail markdown presentation', () => {
  it('renders markdown files with the document variant and readable width', () => {
    useSkillStore.setState({
      selectedSkill: {
        meta: {
          name: 'skill-test',
          displayName: 'Skill Test',
          description: 'Skill description',
          source: 'user',
          userInvocable: true,
          contentLength: 120,
          hasDirectory: true,
        },
        tree: [{ name: 'SKILL.md', path: 'SKILL.md', type: 'file' }],
        files: [
          {
            path: 'SKILL.md',
            content: '# Skill Body',
            language: 'markdown',
            isEntry: true,
          },
        ],
        skillRoot: '/tmp/skill-test',
      },
    })

    render(<SkillDetail />)

    const markdown = screen.getByTestId('markdown-renderer')
    expect(markdown).toBeInTheDocument()
    expect(markdown).toHaveAttribute('data-variant', 'document')
    expect(markdown).toHaveAttribute('data-classname', 'mx-auto max-w-[72ch]')
    expect(markdown).toHaveAttribute('data-content', '# Skill Body')
  })
})

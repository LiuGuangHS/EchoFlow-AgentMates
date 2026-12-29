import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { UIMessage } from '@/types/chat'
import { ToolCallGroup } from './ToolCallGroup'

type Call = Extract<UIMessage, { type: 'tool_use' }>
type Result = Extract<UIMessage, { type: 'tool_result' }>

function agent(id: string): Call {
  return { id, type: 'tool_use', toolName: 'Agent', toolUseId: id, input: { description: id }, timestamp: 1 }
}

function result(id: string, content: unknown, isError = false): [string, Result] {
  return [id, { id: `${id}-result`, type: 'tool_result', toolUseId: id, content, isError, timestamp: 2 }]
}

const first = agent('review')
const second = agent('build')
const child: Call = { ...agent('read'), toolName: 'Read', input: { file_path: 'source.ts' }, parentToolUseId: first.id }

function group(toolCalls: Call[], results: [string, Result][] = [], props: Partial<React.ComponentProps<typeof ToolCallGroup>> = {}) {
  return (
    <ToolCallGroup
      toolCalls={toolCalls}
      resultMap={new Map(results)}
      childToolCallsByParent={new Map()}
      agentTaskNotifications={{}}
      {...props}
    />
  )
}

describe('Agent dispatch status', () => {
  const originalLocale = useSettingsStore.getState().locale
  const originalSessions = useChatStore.getState().sessions
  beforeEach(() => useSettingsStore.setState({ locale: 'en' }))
  afterEach(() => {
    act(() => {
      useSettingsStore.setState({ locale: originalLocale })
      useChatStore.setState({ sessions: originalSessions })
    })
  })

  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'SU1BR0U=' } }
  const blocks = [{ type: 'text', text: 'Review ready' }, image]
  it.each([
    ['bare blocks', blocks],
    ['content wrapper', { content: blocks }],
    ['agent output', { status: 'completed', agentId: 'local', prompt: 'internal', content: blocks }],
  ] as const)('keeps the summary and result dialog text-only for %s', (_, content) => {
    render(group([first], [result(first.id, content)]))
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText('Review ready')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'View result' }))
    expect(within(screen.getByRole('dialog')).getByText('Review ready')).toBeVisible()
    expect(document.body.textContent).not.toContain(image.source.data)
  })

  it('keeps the failure reason alongside a nested image', () => {
    const content = { error: 'No permission', output: { content: [{ type: 'image', source: { data: image.source.data } }] } }
    const { container } = render(group([first], [result(first.id, content, true)]))
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(container.textContent).toContain('No permission')
    expect(container.textContent).not.toContain(image.source.data)
  })

  it('keeps a diagnostic after image blocks in a failed agent reply', () => {
    const content = { status: 'failed', content: [image, image], error: 'Permission denied' }
    const { container } = render(group([first], [result(first.id, content, true)]))
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(container.textContent).toContain('Permission denied')
    expect(container.textContent).not.toContain(image.source.data)
  })

  it('retains structured report formatting inside a mixed result', () => {
    const report = { results: [{ file: 'sample.ts', line: 7, message: 'Check return value' }] }
    const content = { content: [{ type: 'text', text: JSON.stringify(report) }, image] }
    render(group([first], [result(first.id, content)]))
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    fireEvent.click(screen.getByRole('button', { name: 'View result' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('sample.ts:7')
    expect(screen.getByRole('dialog')).toHaveTextContent('Check return value')
    expect(screen.getByRole('dialog')).not.toHaveTextContent(image.source.data)
  })

  it('lets completed agent details and actions wrap within a narrow split pane', () => {
    const title = 'Review the release checklist'
    const call = { ...first, input: { description: title, subagent_type: 'general-purpose' } }
    const onOpenAgentRun = vi.fn()
    render(group([call], [result(call.id, 'Release notes ready')], {
      sessionId: 'local',
      onOpenAgentRun,
      childToolCallsByParent: new Map([[call.id, [child]]]),
      agentTaskNotifications: {
        review: { taskId: 'task', toolUseId: call.id, status: 'completed', usage: { toolUses: 127, durationMs: 543200 } },
      },
    }))
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    const heading = screen.getByText(title)
    const expand = screen.getByRole('button', { name: 'Expand agent' })
    const open = screen.getByRole('button', { name: `Open run ${title}` })
    // jsdom has no layout engine. Both lines need to wrap independently of viewport width.
    const row = screen.getByRole('img', { name: 'Done' }).parentElement!
    expect(row).toHaveClass('flex-wrap')
    expect(heading.parentElement).toHaveClass('flex-wrap')
    expect(heading.parentElement).toContainElement(screen.getByText('general-purpose'))
    expect(expand.parentElement).toHaveClass('flex-wrap')
    expect(expand.parentElement).toContainElement(open)
    expect(expand.parentElement).toContainElement(screen.getByRole('button', { name: 'View result' }))
    expect(screen.getByText(/127 tool calls/)).toBeVisible()
    fireEvent.click(open)
    expect(onOpenAgentRun).toHaveBeenCalledWith({ sessionId: 'local', toolUseId: call.id, title })
    fireEvent.click(expand)
    expect(screen.getByRole('button', { name: 'Collapse agent' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('keeps backticks in structured agent file locations', () => {
    const content = JSON.stringify({ results: [
      { file: 'src/build`notes.ts', line: 12 },
      { title: 'Docs', items: [{ file: '`draft``notes`' }, { file: 'docs/guide.md' }] },
    ] })
    render(group([first], [result(first.id, content)]))
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    fireEvent.click(screen.getByRole('button', { name: 'View result' }))

    const locations = screen.getByRole('dialog').querySelectorAll('code')
    expect(Array.from(locations, element => element.textContent)).toEqual([
      'src/build`notes.ts:12', '`draft``notes`', 'docs/guide.md',
    ])
  })

  it('keeps failure first and counts agents as a parallel group settles', () => {
    const calls = [first, second]
    const failed = result(first.id, 'Review failed', true)
    const { rerender } = render(group(calls, [], { agentTaskStatuses: { review: 'running', build: 'running' } }))
    const header = screen.getByRole('button', { name: /dispatched 2 agents/i })
    expect(header).toHaveTextContent('Running')
    rerender(group(calls, [failed, result(second.id, 'Async agent launched successfully.')]))
    expect(header).toHaveAccessibleName(/1 failed · 1 running/)
    expect(header.querySelector('[data-agent-status]')).toHaveAttribute('data-agent-status', 'failed')
    fireEvent.click(header)
    expect(screen.getByRole('img', { name: 'Failed' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Running' })).toBeTruthy()
    rerender(group(calls, [failed, result(second.id, 'Built')]))
    expect(header).toHaveAccessibleName(/1 failed · 1 done/)
    expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy()
  })

  it('keeps a resultless explicit stop on the header and row until authoritative task updates arrive', () => {
    const stopped: Call = { ...first, status: 'stopped' }
    const { rerender } = render(group([stopped]))
    const header = screen.getByRole('button', { name: /dispatched an agent/i })
    expect(header).toHaveTextContent('Stopped')
    fireEvent.click(header)
    expect(screen.getByRole('img', { name: 'Stopped' })).toBeTruthy()
    rerender(group([stopped], [], { agentTaskStatuses: { review: 'running' } }))
    expect(header).toHaveTextContent('Running')
    expect(screen.getByRole('img', { name: 'Running' })).toBeTruthy()
    rerender(group([stopped], [result(first.id, 'Async agent launched successfully.')], {
      agentTaskStatuses: { review: 'running' },
      agentTaskNotifications: { review: { taskId: 'task', toolUseId: 'review', status: 'completed' } },
    }))
    expect(header).toHaveTextContent('Done')
    expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy()
    expect(screen.queryByText(/Async agent launched/)).toBeNull()
  })

  it('distinguishes a stop from a completed agent and its recovered child error', () => {
    render(group([first, { ...second, status: 'stopped' }], [
      result(child.id, 'File not found', true), result(first.id, 'Recovered'),
    ], { childToolCallsByParent: new Map([[first.id, [child]]]) }))
    const header = screen.getByRole('button', { name: /dispatched 2 agents/i })
    expect(header).toHaveAccessibleName(/1 stopped · 1 done/)
    fireEvent.click(header)
    expect(screen.getByText('Recovered')).toBeTruthy()
    expect(screen.queryByRole('img', { name: 'Failed' })).toBeNull()
    expect(screen.getByRole('img', { name: 'Stopped' })).toBeTruthy()
  })

  it('summarizes a stopped child consistently and prioritizes the terminal failure over its recent tools', () => {
    const children = new Map([[first.id, [{ ...child, status: 'stopped' as const }]]])
    const { rerender } = render(group([first], [], { childToolCallsByParent: children }))
    fireEvent.click(screen.getByRole('button', { name: /dispatched an agent/i }))
    expect(screen.getByText(/source.ts · Stopped/)).toBeTruthy()
    rerender(group([first], [result(first.id, 'Prior output')], {
      childToolCallsByParent: children,
      agentTaskNotifications: {
        review: { taskId: 'task', toolUseId: 'review', status: 'failed', summary: 'Review interrupted' },
      },
    }))
    expect(screen.getByText('Review interrupted')).toBeTruthy()
    expect(screen.queryByText('Prior output')).toBeNull()
    expect(screen.queryByRole('button', { name: 'View result' })).toBeNull()
  })

  it('shows explicitly attributed approval ahead of failure without counting it as running', () => {
    useChatStore.setState({ sessions: { local: {
      ...createDefaultSessionState(),
      pendingPermission: { requestId: 'p', toolUseId: child.id, parentToolUseId: first.id, toolName: 'Read', input: {} },
    } } })
    render(group([first, second, agent('test')], [result(second.id, 'Failed build', true)], {
      sessionId: 'local',
      childToolCallsByParent: new Map([[first.id, [child]]]),
    }))
    const header = screen.getByRole('button', { name: /dispatched 3 agents/i })
    expect(header).toHaveAccessibleName(/1 awaiting approval · 1 failed · 1 running/)
    expect(header.querySelector('[data-agent-status]')).toHaveAttribute('data-agent-status', 'waiting')
    fireEvent.click(header)
    expect(screen.getByRole('img', { name: 'Awaiting approval' })).toBeTruthy()
    expect(screen.queryByText(/source.ts · Running/)).toBeNull()
  })

  it('counts multiple failures once per agent even after a child tool failed and recovered', () => {
    useSettingsStore.setState({ locale: 'zh' })
    render(group([first, second, agent('test'), agent('publish')], [
      result(child.id, 'File not found', true), result(first.id, 'Recovered'),
      result(second.id, 'Build failed', true), result('test', 'Test failed', true),
    ], { childToolCallsByParent: new Map([[first.id, [child]]]) }))
    const header = screen.getByRole('button', { name: /派遣了 4 个子代理/ })
    expect(header).toHaveAccessibleName(/2 个失败 · 1 个进行中 · 1 个已完成/)
    fireEvent.click(header)
    expect(screen.getAllByRole('img', { name: '失败' })).toHaveLength(2)
    expect(screen.getByRole('img', { name: '完成' })).toBeTruthy()
  })
})

import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { subagentsApi } from '@/api/subagents'
import * as clipboard from '@/lib/clipboard'
import { clearDisclosureMemory } from '@/lib/disclosureMemory'
import { createDefaultSessionState, useChatStore } from '@/stores/chatStore'
import { useMemoryStore } from '@/stores/memoryStore'
import { useSettingsStore } from '@/stores/settingsStore'
import type { UIMessage } from '@/types/chat'
import { ToolCallGroup } from './ToolCallGroup'
import { resetAgentRunActivityCache } from './useAgentRunActivity'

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

afterEach(() => {
  clearDisclosureMemory()
  resetAgentRunActivityCache()
  vi.restoreAllMocks()
})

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
    const summary = screen.getByRole('button', { name: /dispatched an agent/i })
    expect(summary).toHaveClass('w-fit', 'max-w-full', 'min-h-[28px]', 'pointer-coarse:min-h-11', '[[data-touch-h5]_&]:min-h-11')
    expect(summary).toHaveTextContent('9m3s')
    expect(summary.querySelector('[data-agent-status]')).toHaveClass('bg-[var(--color-success-container)]')
    fireEvent.click(summary)
    const heading = screen.getByText(title)
    const expand = screen.getByRole('button', { name: 'Expand agent' })
    const open = screen.getByRole('button', { name: `Open run ${title}` })
    // jsdom has no layout engine. Both lines need to wrap independently of viewport width.
    const row = screen.getByRole('img', { name: 'Done' }).parentElement!
    expect(row.parentElement?.parentElement).toHaveClass('bg-[var(--color-surface-container-lowest)]')
    expect(row.parentElement?.parentElement).not.toHaveClass('w-fit')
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

  it('keeps disclosure choices with the original call when another run reuses a message block', () => {
    const renderCall = (call: Call) => group([call], [result(call.toolUseId, 'Reviewed')], {
      sessionId: 'local',
      childToolCallsByParent: new Map([[call.toolUseId, [{ ...child, parentToolUseId: call.toolUseId }]]]),
    })
    const header = () => screen.getByRole('button', { name: /dispatched an agent/i })
    const { rerender } = render(renderCall(first))
    fireEvent.click(header())
    fireEvent.click(screen.getByRole('button', { name: 'Expand agent' }))

    rerender(renderCall({ ...second, id: first.id }))
    expect(header()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(header())
    expect(screen.getByRole('button', { name: 'Expand agent' })).toHaveAttribute('aria-expanded', 'false')

    rerender(renderCall(first))
    expect(header()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Collapse agent' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('restores a nested agent result after remount with current counts and a working copy button', async () => {
    const copy = vi.spyOn(clipboard, 'copyTextToClipboard').mockResolvedValue(true)
    const shell: Call = { ...agent('shell'), toolName: 'Bash', input: { command: 'ls src' }, parentToolUseId: child.id }
    const props = {
      sessionId: 'local',
      childToolCallsByParent: new Map([[first.id, [child]], [child.id, [shell]]]),
    }
    const header = () => screen.getByRole('button', { name: /dispatched 2 agents/i })
    const output = result(shell.id, 'original.ts')
    const view = render(group([first, second], [output], props))
    fireEvent.click(header())
    fireEvent.click(screen.getAllByRole('button', { name: 'Expand agent' })[0]!)
    fireEvent.click(screen.getByText('ls src'))
    expect(screen.getByText('original.ts', { selector: 'pre' })).toBeVisible()
    view.unmount()

    const results = [output, result(first.id, 'Reviewed'), result(second.id, 'Build failed', true)]
    const restored = render(group([first, second], results, props))
    expect(header()).toHaveAccessibleName(/1 failed · 1 done/)
    expect(header()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Collapse agent' })).toHaveAttribute('data-chat-disclosure', 'true')
    expect(screen.getByText('original.ts', { selector: 'pre' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(copy).toHaveBeenCalledExactlyOnceWith('original.ts')
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeEnabled()
    fireEvent.click(header())
    restored.unmount()
    render(group([first, second], results, props))
    expect(header()).toHaveAttribute('aria-expanded', 'false')
  })

  it('restores lazy tool details only in their original session without refetching', async () => {
    const fetch = vi.spyOn(subagentsApi, 'getRunByTool').mockResolvedValue({
      sessionId: 'local', toolUseId: first.id, agentId: 'agent', status: 'completed',
      truncated: false, source: 'subagent-jsonl',
      messages: [
        { id: 'cmd', type: 'tool_use', timestamp: '2026-01-01T00:00:01Z',
          content: [{ type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'ls lib' } }] },
        { id: 'output', type: 'tool_result', timestamp: '2026-01-01T00:00:02Z',
          content: [{ type: 'tool_result', tool_use_id: 'shell', content: 'cached.ts' }] },
      ],
    })
    const card = (sessionId: string) => group([first], [result(first.id, 'Reviewed')], { sessionId })
    const view = render(card('local'))
    const header = () => screen.getByRole('button', { name: /dispatched an agent/i })
    fireEvent.click(header())
    fireEvent.click(screen.getByRole('button', { name: 'Expand agent' }))
    fireEvent.click(await screen.findByText('ls lib'))
    expect(screen.getByText('cached.ts', { selector: 'pre' })).toBeVisible()
    view.unmount()

    const branch = render(card('branch'))
    expect(header()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(header())
    expect(screen.getByRole('button', { name: 'Expand agent' })).toHaveAttribute('aria-expanded', 'false')
    branch.rerender(card('local'))
    expect(await screen.findByText('cached.ts', { selector: 'pre' })).toBeVisible()
    expect(fetch).toHaveBeenCalledExactlyOnceWith('local', first.id, undefined)
  })

  it('keeps a pinned run and restores only the matching execution of a replaced step', () => {
    const stable = { ...child, parentToolUseId: undefined }
    const run = (toolUseId: string, earlier: Call[] = []) => group([
      ...earlier, stable, { ...stable, id: 'reused', toolUseId, input: { file_path: 'second.ts' } },
    ], [result(toolUseId, 'File body')], { sessionId: 'local' })
    const view = render(run('first'))
    const activity = () => screen.getByTestId('activity-group')
    fireEvent.click(activity().querySelector('[data-chat-disclosure]')!)
    fireEvent.click(screen.getByText('second.ts'))
    expect(activity().querySelector('[data-tool-call-details]')).toBeVisible()
    view.rerender(run('second'))
    expect(activity()).toHaveAttribute('data-expanded', 'true')
    expect(activity().querySelector('[data-tool-call-details]')).toBeNull()
    view.rerender(run('first'))
    expect(activity().querySelector('[data-tool-call-details]')).toBeVisible()
    view.unmount()
    render(run('first', [{ ...stable, id: 'earlier', toolUseId: 'earlier' }]))
    expect(activity()).toHaveAttribute('data-expanded', 'true')
    expect(activity().querySelectorAll('[data-tool-call-details]')).toHaveLength(1)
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
    expect(header.querySelector('[data-agent-status]')).toHaveClass('bg-[var(--color-error-container)]', 'text-[var(--color-on-error-container)]')
    expect(header).not.toHaveTextContent('1ms')
    fireEvent.click(header)
    expect(screen.getByRole('img', { name: 'Failed' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Running' })).toBeTruthy()
    rerender(group(calls, [failed, result(second.id, 'Built')]))
    expect(header).toHaveAccessibleName(/1 failed · 1 done/)
    expect(screen.getByRole('img', { name: 'Done' })).toBeTruthy()
  })

  it('surfaces a failed dispatch while a running task update is stale', () => {
    const failure = result(first.id, 'Cannot launch agent', true)
    render(group([first], [failure], { agentTaskStatuses: { review: 'running' }, activityPresentation: 'sheet' }))
    const summary = screen.getByRole('button', { name: /dispatched an agent/i })
    expect(summary).toHaveTextContent('Failed')
    expect(summary).toHaveClass('min-h-11')
    fireEvent.click(summary)
    expect(screen.getByRole('img', { name: 'Failed' })).toBeVisible()
    expect(screen.getByText('Cannot launch agent')).toBeVisible()
  })

  it('shows the elapsed span of parallel results without timing a background launch as completion', () => {
    const calls = [first, { ...second, timestamp: 501 }]
    const review = result(first.id, 'Reviewed')
    const build = result(second.id, 'Built')
    review[1].timestamp = 1_501
    build[1].timestamp = 2_001
    const { rerender } = render(group(calls, [review, build]))
    const summary = screen.getByRole('button', { name: /dispatched 2 agents/ })
    expect(summary).toHaveTextContent('2.0s')
    rerender(group(calls, [review, result(second.id, 'Async agent launched successfully.')], {
      agentTaskStatuses: { build: 'completed' },
    }))
    expect(summary).toHaveTextContent('Done')
    expect(summary).not.toHaveTextContent(/\d+(\.\d+)?m?s/)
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
    expect(header.querySelector('[data-agent-status]')).toHaveClass('max-w-full', 'bg-[var(--color-warning-container)]')
    expect(header.querySelector('[data-agent-status]')?.parentElement).toHaveClass('flex-wrap')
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

describe('Memory tool summaries', () => {
  const originalLocale = useSettingsStore.getState().locale
  const originalSessions = useChatStore.getState().sessions
  const originalProjects = useMemoryStore.getState().projects
  const originalProjectCwd = useMemoryStore.getState().projectCwd
  const memoryDir = '/data/projects/app/memory'
  const memory: Call = { ...agent('read-memory'), toolName: 'Read', input: { file_path: `${memoryDir}/project.md` } }
  const pending: Call = { ...agent('next-memory'), toolName: 'Read', input: { file_path: `${memoryDir}/tasks.md` } }
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
    useMemoryStore.setState({ projects: [{ id: 'app', label: 'App', memoryDir, exists: true, isCurrent: true, fileCount: 2 }] })
  })
  afterEach(() => {
    act(() => {
      useSettingsStore.setState({ locale: originalLocale })
      useChatStore.setState({ sessions: originalSessions })
      useMemoryStore.setState({ projects: originalProjects, projectCwd: originalProjectCwd })
    })
  })

  it('keeps approval and failure visible with full technical details on touch', async () => {
    const user = userEvent.setup()
    useChatStore.setState({ sessions: { local: {
      ...createDefaultSessionState(),
      pendingPermission: { requestId: 'request', toolUseId: pending.id, toolName: 'Read', input: {} },
    } } })
    const calls = [memory, pending]
    const failed = result(memory.id, 'File unavailable', true)
    const props = { sessionId: 'local', isStreaming: true, activityPresentation: 'sheet' as const }
    const { rerender } = render(group(calls, [failed], props))
    const summary = screen.getByRole('button', { name: /Memory files.*Awaiting approval.*1 failed/ })
    expect(summary).toHaveAttribute('title', 'Memory files')
    expect(summary).toHaveClass('w-fit', 'max-w-full', 'min-h-11')
    expect(summary).toHaveAccessibleName(/Awaiting approval.*1 failed/)
    expect(summary).not.toHaveTextContent('Running')
    await user.tab()
    await user.keyboard('{Enter}')
    expect(summary).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('project.md')).toBeVisible()
    expect(screen.getByText('tasks.md')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Tool details' }))
    const timeline = screen.getByTestId('memory-tool-activity-card').querySelector('[data-tool-timeline]')
    expect(timeline).toHaveClass('bg-[var(--color-surface-container-lowest)]')
    expect(timeline?.querySelectorAll('[data-tool-call-chrome="row"]')).toHaveLength(2)
    expect(timeline?.querySelector('[data-tool-status="waiting"]')).toBeVisible()
    expect(timeline?.querySelector('[data-tool-status="error"]')).toBeVisible()

    rerender(group(calls, [failed, result(pending.id, 'Tasks')], { ...props, isStreaming: false }))
    expect(summary).toHaveAttribute('title', '1 memory reference(s)')
    expect(summary).not.toHaveTextContent(/Awaiting approval|Running/)
    expect(summary).toHaveTextContent('1 failed')
    expect(summary).toHaveTextContent('1ms')
    rerender(group(calls, [result(memory.id, 'Preferences'), result(pending.id, 'Tasks')], { ...props, isStreaming: false }))
    expect(screen.getByRole('button', { name: /2 memory reference/ })).toBe(summary)
  })

  it('restores memory details independently when an older page extends a mixed run', () => {
    const regular = { ...agent('regular'), toolName: 'Bash', input: { command: 'bun test' } }
    const calls = [memory, regular, { ...child, parentToolUseId: undefined }]
    const run = (sessionId: string, tools: Call[] = calls) => group(tools, [result(memory.id, 'Preferences')], { sessionId })
    const header = () => screen.getByRole('button', { name: /memory reference/ })
    const details = () => screen.getByRole('button', { name: 'Tool details' })
    const memoryRow = () => screen.getByTestId('memory-tool-activity-card').querySelector('[data-tool-call-chrome]')!
    const view = render(run('local'))
    fireEvent.click(header())
    fireEvent.click(details())
    fireEvent.click(memoryRow().querySelector('button[data-chat-disclosure]')!)
    expect(memoryRow().querySelector('[data-tool-call-details]')).toBeVisible()
    view.unmount()

    const restored = render(run('local', [pending, ...calls]))
    expect(header()).toHaveAttribute('aria-expanded', 'true')
    expect(details()).toHaveAttribute('data-chat-disclosure', 'true')
    expect(details()).toHaveAttribute('aria-expanded', 'true')
    const card = screen.getByTestId('memory-tool-activity-card')
    expect(card.querySelectorAll('[data-tool-call-details]')).toHaveLength(1)
    expect(card.querySelector('[data-tool-use-id="read-memory"] [data-tool-call-details]')).toBeVisible()
    expect(screen.getByTestId('activity-group')).toHaveAttribute('data-expanded', 'false')
    restored.rerender(run('branch'))
    expect(header()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(header())
    expect(details()).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps a thought separate from the memory summary across sessions and remounts', () => {
    const run = (sessionId: string) => group([memory], [result(memory.id, 'Preferences')], {
      sessionId,
      steps: [
        { kind: 'thinking', message: { id: 'thought', type: 'thinking', content: 'Review preferences.', timestamp: 0 } },
        { kind: 'tool', toolCall: memory },
      ],
    })
    const view = render(run('local'))
    fireEvent.click(screen.getByText('Review preferences.'))
    expect(view.container.querySelector('[data-thinking-content]')).toBeVisible()
    view.rerender(run('branch'))
    expect(view.container.querySelector('[data-thinking-content]')).toBeNull()
    view.unmount()

    const restored = render(run('local'))
    expect(restored.container.querySelector('[data-thinking-content]')).toBeVisible()
    expect(screen.getByRole('button', { name: /memory reference/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps completed memory separate from ongoing regular calls', () => {
    const regular = { ...agent('regular'), toolName: 'Bash', input: { command: 'bun test' } }
    render(group([memory, regular], [result(memory.id, 'Preferences')], { isStreaming: true, isLive: true }))
    const summary = screen.getByRole('button', { name: /1 memory reference/ })
    expect(summary).toHaveClass('w-fit', 'max-w-full', 'min-h-[28px]')
    expect(summary).toHaveAccessibleName(/Done.*1ms/)
    expect(summary.querySelector('.animate-pulse-dot, .animate-spin')).toBeNull()
    expect(screen.getByText('bun test').closest('[data-tool-status]')).toHaveAttribute('data-tool-status', 'running')
  })

  it('only reports a memory write as saved after a successful result', () => {
    const write = { ...memory, toolName: 'Write' }
    const { rerender } = render(group([write], [], { isLive: true }))
    const summary = screen.getByRole('button', { name: /memory/i })
    expect(summary).toHaveTextContent('Running')
    expect(summary).not.toHaveTextContent('Saved')
    rerender(group([write], [result(write.id, 'No permission', true)]))
    expect(summary).toHaveTextContent('1 failed')
    expect(summary).not.toHaveTextContent('Saved')
    rerender(group([write], [result(write.id, 'Written')]))
    expect(summary).toHaveAccessibleName(/Saved 1 memory item.*Done/)
  })

  it('counts only confirmed files alongside a failed edit, a read and a pending approval', () => {
    const save = { ...agent('save'), toolName: 'Write', input: { file_path: '/data/projects/app/memory/one.md' } }
    const edit = { ...agent('edit'), toolName: 'Edit', input: { file_path: '/data/projects/app/memory/two.md' } }
    const calls = [save, edit, memory, pending]
    const results = [result(save.id, 'Preferences'), result(edit.id, 'Access denied', true), result(memory.id, 'Notes')]
    useChatStore.setState({ sessions: { local: {
      ...createDefaultSessionState(),
      pendingPermission: { requestId: 'request', toolUseId: pending.id, toolName: 'Read', input: {} },
    } } })
    const { rerender } = render(group(calls, results, { sessionId: 'local', isLive: true }))
    const summary = screen.getByRole('button', { name: /Awaiting approval.*1 failed/ })
    expect(summary).toHaveTextContent('Saved 1 memory item')
    fireEvent.click(summary)
    expect(screen.getByTitle(save.input.file_path)).toHaveTextContent('Saved')
    expect(screen.getByTitle(edit.input.file_path)).not.toHaveTextContent('Saved')
    expect(screen.getByText('Notes')).toBeVisible()
    expect(screen.queryByText('Access denied')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Tool details' }))
    expect(document.querySelector('[data-tool-use-id="edit"]')).toHaveAttribute('data-tool-status', 'error')
    expect(document.querySelector('[data-tool-use-id="next-memory"]')).toHaveAttribute('data-tool-status', 'waiting')
    rerender(group(calls, [...results, result(pending.id, 'Read successfully')], { sessionId: 'local' }))
    expect(summary).toHaveAccessibleName(/Saved 1 memory item.*1 failed/)
    expect(summary).not.toHaveTextContent('Awaiting approval')
  })

  it('keeps the confirmed preview through a read and failed retry, then replaces it on success', () => {
    const directory = 'C:\\Work\\.claude\\projects\\project\\memory'
    useMemoryStore.setState({ projects: [{
      id: 'project', label: 'Project', memoryDir: directory, exists: true, isCurrent: true, fileCount: 1,
    }] })
    const file_path = `${directory}\\team\\topic.md`
    const write = { ...agent('save'), toolName: 'Write', input: { file_path } }
    const read = { ...agent('read'), toolName: 'Read', input: { file_path } }
    const retry = { ...agent('edit'), toolName: 'MultiEdit', input: { path: file_path.replaceAll('\\', '/').toLowerCase() } }
    const calls = [write, read, retry]
    const confirmed = [result(write.id, 'First confirmed'), result(read.id, 'Read contents')]
    const { rerender } = render(group(calls, [...confirmed, result(retry.id, 'Retry failed', true)]))
    const summary = screen.getByRole('button', { name: /1 failed/ })
    expect(summary).toHaveTextContent('Saved 1 memory item')
    fireEvent.click(summary)
    expect(screen.getAllByText('topic.md')).toHaveLength(1)
    expect(screen.getByTitle(file_path)).toHaveTextContent('First confirmed')
    expect(screen.queryByText('Retry failed')).toBeNull()
    rerender(group(calls, [...confirmed, result(retry.id, 'Final confirmed')]))
    expect(summary).toHaveAccessibleName(/Saved 1 memory item.*Done/)
    expect(screen.getByText('Final confirmed')).toBeVisible()
    expect(screen.queryByText('First confirmed')).toBeNull()
  })

  it('requires the successful result of the exact nonempty tool id to confirm a memory write', () => {
    const write = { ...memory, toolName: 'Write', toolUseId: 'run:write', originalToolUseId: 'write' }
    const { rerender } = render(group([write], [result('write', 'Different run')]))
    const summary = screen.getByRole('button', { name: /memory/i })
    expect(summary).not.toHaveTextContent('Saved')
    rerender(group([write], [[write.toolUseId, result('other', 'Unrelated')[1]]]))
    expect(summary).not.toHaveTextContent('Saved')
    rerender(group([{ ...write, toolUseId: '' }], [result('', 'Unidentified')]))
    expect(summary).not.toHaveTextContent('Saved')
    rerender(group([write], [result(write.toolUseId, 'Confirmed')]))
    expect(summary).toHaveAccessibleName(/Saved 1 memory item.*Done/)
  })

  it('keeps failed reads in tool details without claiming a memory reference', () => {
    render(group([memory], [result(memory.id, 'File unavailable', true)]))
    const summary = screen.getByRole('button', { name: /1 failed/ })
    expect(summary).toHaveAttribute('title', 'Memory files')
    fireEvent.click(summary)
    expect(screen.queryByText('File unavailable')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Tool details' }))
    const row = document.querySelector('[data-tool-use-id="read-memory"]')!
    expect(row).toHaveAttribute('data-tool-status', 'error')
    fireEvent.click(row.querySelector('button[data-chat-disclosure]')!)
    expect(row.querySelector('[data-tool-output-error]')).toHaveTextContent('File unavailable')
  })

  it('requires a matching nonempty call ID and a successful receipt to count a memory read', () => {
    const { rerender } = render(group([{ ...memory, toolUseId: '' }], [result('', 'Unidentified')]))
    const summary = screen.getByRole('button', { name: /memory/i })
    expect(summary).toHaveAttribute('title', 'Memory files')
    fireEvent.click(summary)
    expect(screen.queryByText('Unidentified')).toBeNull()
    rerender(group([memory]))
    expect(summary).toHaveAttribute('title', 'Memory files')
    rerender(group([memory], [[memory.toolUseId, result('other', 'Unrelated')[1]]]))
    expect(summary).toHaveAttribute('title', 'Memory files')
    expect(screen.queryByText('Unrelated')).toBeNull()
    rerender(group([memory], [result(memory.id, 'Preferences')]))
    expect(summary).toHaveAttribute('title', '1 memory reference(s)')
    expect(screen.getByText('Preferences')).toBeVisible()
  })

  it('counts a confirmed read once through a failed retry and another failed file', () => {
    const retry = { ...memory, id: 'retry', toolUseId: 'retry' }
    render(group([memory, retry, pending], [
      result(memory.id, 'Confirmed notes'), result(retry.id, 'Retry failed', true), result(pending.id, 'Not found', true),
    ]))
    const summary = screen.getByRole('button', { name: /2 failed/ })
    expect(summary).toHaveAttribute('title', '1 memory reference(s)')
    fireEvent.click(summary)
    expect(screen.getByText('Confirmed notes')).toBeVisible()
    expect(screen.getAllByText('project.md')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Tool details' }))
    expect(document.querySelectorAll('[data-tool-status="error"]')).toHaveLength(2)
    expect(document.querySelector('[data-tool-use-id="retry"]')).toHaveAttribute('data-tool-status', 'error')
  })

  it.each(['/work/memory/design.md', 'C:\\work\\memory\\design.md'])('keeps ordinary writes to %s out of memory summaries', file_path => {
    const call = { ...agent('ordinary'), toolName: 'Write', input: { file_path } }
    const view = render(group([call], [result(call.id, 'Saved document')]))
    expect(view.queryByTestId('memory-tool-activity-card')).toBeNull()
    expect(view.container.querySelector('[data-tool-status="done"]')).toBeVisible()
    act(() => useMemoryStore.setState({ projects: [] }))
    expect(view.queryByTestId('memory-tool-activity-card')).toBeNull()
  })

  it.each(['.claude', '.codex'])('checks %s project memory against the directories listed by the host', root => {
    const projects = useMemoryStore.getState().projects
    const directory = `/other/${root}/projects/demo/memory`
    const call = { ...agent('other'), toolName: 'Write', input: { file_path: `${directory}/design.md` } }
    useMemoryStore.setState({ projects: [], projectCwd: undefined })
    const view = render(group([call], [result(call.id, 'Saved document')]))
    expect(screen.getByRole('button', { name: /Saved 1 memory item/ })).toBeVisible()

    act(() => useMemoryStore.setState({ projects, projectCwd: '/app' }))
    expect(view.queryByTestId('memory-tool-activity-card')).toBeNull()
    expect(view.container.querySelector('[data-tool-use-id="other"]')).toHaveAttribute('data-tool-status', 'done')

    act(() => useMemoryStore.setState({ projects: [{
      id: 'demo', label: 'Demo', memoryDir: directory, exists: true, isCurrent: true, fileCount: 1,
    }] }))
    expect(screen.getByRole('button', { name: /Saved 1 memory item/ })).toBeVisible()
  })

  it('distinguishes an empty directory list for the default workspace from an unknown list', () => {
    useMemoryStore.setState({ projects: [], projectCwd: undefined })
    render(group([memory], [result(memory.id, 'Preferences')]))
    expect(screen.getByRole('button', { name: /1 memory reference/ })).toBeVisible()
    act(() => useMemoryStore.setState({ projectCwd: null }))
    expect(screen.queryByTestId('memory-tool-activity-card')).toBeNull()
  })

  it('keeps ordinary documents and paths leaving a memory directory in the file timeline', () => {
    for (const file_path of [
      '/repo/docs/memory/design.md', 'docs/memory/architecture.md', 'C:\\src\\wiki\\memory\\allocation.md',
      '/work/projects/app/memory/design.md', 'C:\\work\\projects\\app\\memory\\design.md',
      '/data/projects/app/memory/../unrelated.md', '/data/projects/app/docs/memory/topic.md',
      'repo/projects/app/memory/untrusted.md', '/data/projects/app/memory/topic.txt',
    ]) {
      const call = { ...agent('ordinary'), toolName: 'Write', input: { file_path } }
      const view = render(group([call], [result(call.id, 'Saved document')]))
      expect(view.queryByTestId('memory-tool-activity-card')).toBeNull()
      expect(view.container.querySelector('[data-tool-status="done"]')).toBeVisible()
      view.unmount()
    }
  })

  it('recognizes configured memory at the directory boundary only while its connection lists it', () => {
    const projects = useMemoryStore.getState().projects
    const call = { ...memory, input: { path: '/data/current/notes/team/rules.md' } }
    const other = { ...pending, input: { path: '/data/current/notes-archive/team/rules.md' } }
    const view = render(group([call, other], [result(call.id, 'Access'), result(other.id, 'Old')]))
    try {
      expect(screen.queryByTestId('memory-tool-activity-card')).toBeNull()
      act(() => useMemoryStore.setState({ projects: [{
        id: 'notes', label: 'Notes', memoryDir: '/data/current/notes/', exists: true, isCurrent: true, fileCount: 1,
      }] }))
      const summary = screen.getByTestId('memory-tool-activity-card')
      fireEvent.click(within(summary).getByRole('button', { name: /1 memory reference/ }))
      expect(within(summary).getByTitle(call.input.path)).toBeVisible()
      expect(summary).not.toHaveTextContent('Old')
      act(() => useMemoryStore.setState({ projects: [] }))
      expect(screen.queryByTestId('memory-tool-activity-card')).toBeNull()
    } finally {
      view.unmount()
      useMemoryStore.setState({ projects })
    }
  })

  it('recognizes legacy filePath inputs and keeps distinct files sharing a basename', () => {
    const projects = useMemoryStore.getState().projects
    useMemoryStore.setState({ projects: [] })
    const paths = ['/repo/.codex/memory/topic.md', '/repo/.claude/memory/topic.md', '/data/projects/app/memory/team/topic.md']
    const calls = paths.map((filePath, i) => ({ ...agent(String(i)), toolName: 'Edit', input: { filePath } }))
    render(group(calls, calls.map(call => result(call.id, 'Updated'))))
    fireEvent.click(screen.getByRole('button', { name: /Saved 3 memory item/ }))
    for (const path of paths) expect(screen.getByTitle(path)).toHaveTextContent('topic.md')
    act(() => useMemoryStore.setState({ projects }))
    expect(screen.getByRole('button', { name: /Saved 3 memory item/ })).toBeVisible()
    for (const path of paths) expect(screen.getByTitle(path)).toHaveTextContent('topic.md')
  })
})

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { ActivityGroup } from './ActivityGroup'
import { buildActivitySegments, formatActivitySummary, type ActivityStep } from './activityGroupModel'
import { clearDisclosureMemory } from '../../lib/disclosureMemory'
import { useSettingsStore } from '../../stores/settingsStore'
import { translate } from '../../i18n'
import type { UIMessage } from '../../types/chat'

type ToolCall = Extract<UIMessage, { type: 'tool_use' }>
type ToolResult = Extract<UIMessage, { type: 'tool_result' }>

function toolCall(overrides: Partial<ToolCall> & Pick<ToolCall, 'id' | 'toolUseId' | 'toolName'>): ToolCall {
  return {
    type: 'tool_use',
    input: {},
    timestamp: 0,
    ...overrides,
  }
}

function toolResult(overrides: Partial<ToolResult> & Pick<ToolResult, 'id' | 'toolUseId'>): ToolResult {
  return {
    type: 'tool_result',
    content: 'ok',
    isError: false,
    timestamp: 0,
    ...overrides,
  }
}

function thinkingStep(id: string, content: string, timestamp = 0): ActivityStep {
  return { kind: 'thinking', message: { id, type: 'thinking', content, timestamp } }
}

function resultsOf(results: ToolResult[]): Map<string, ToolResult> {
  return new Map(results.map((result) => [result.toolUseId, result]))
}

const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
  translate('en', key, params)

describe('ActivityGroup', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })
  afterEach(clearDisclosureMemory)

  const readCall = toolCall({
    id: 'use-read',
    toolUseId: 'read-1',
    toolName: 'Read',
    input: { file_path: '/repo/src/MessageList.tsx' },
    timestamp: 1_000,
  })
  const bashCall = toolCall({
    id: 'use-bash',
    toolUseId: 'bash-1',
    toolName: 'Bash',
    input: { command: 'bun run lint' },
    timestamp: 2_000,
  })

  it.each(['inline', 'sheet'] as const)('prioritizes approval and failure over live progress in the %s summary', (presentation) => {
    const steps: ActivityStep[] = [
      { kind: 'tool', toolCall: readCall },
      { kind: 'tool', toolCall: { ...bashCall, originalToolUseId: 'original-bash' } },
    ]
    const props = { presentation, steps, childToolCallsByParent: new Map(), isLive: true }
    const failed = resultsOf([toolResult({ id: 'failed-read', toolUseId: 'read-1', isError: true })])
    const { rerender } = render(
      <ActivityGroup {...props} resultMap={failed} awaitingToolUseIds={new Set(['original-bash'])} />,
    )
    const header = screen.getByRole('button', { name: /Read 1 file, ran a command/ })
    expect(header).toHaveAccessibleName(/Awaiting approval.*1 failed/)
    expect(within(header).getByText('Awaiting approval')).toHaveClass('bg-[var(--color-warning-container)]', 'text-[var(--color-on-warning-container)]')
    expect(within(header).getByText('1 failed')).toHaveClass('bg-[var(--color-error-container)]', 'text-[var(--color-on-error-container)]')
    expect(header).not.toHaveTextContent('Running')

    rerender(<ActivityGroup {...props} resultMap={failed} />)
    expect(header).toHaveTextContent('1 failed')
    expect(header).not.toHaveTextContent(/Awaiting approval|Running/)
    expect(header.querySelector('.animate-spin')).toBeNull()
    expect(screen.getByTestId('activity-group')).toHaveAttribute('data-running', 'true')
    expect(screen.getByText('bun run lint')).toBeVisible()

    rerender(<ActivityGroup {...props} resultMap={new Map()} />)
    expect(within(header).getByText('Running')).toHaveClass('bg-[var(--color-info-container)]', 'text-[var(--color-on-info-container)]')
    expect(header).not.toHaveTextContent('1 failed')
  })

  it('keeps the timing close to the action and opens the full timeline from the keyboard', async () => {
    const user = userEvent.setup()
    render(
      <ActivityGroup
        steps={[{ kind: 'tool', toolCall: readCall }, { kind: 'tool', toolCall: bashCall }]}
        resultMap={resultsOf([
          toolResult({ id: 'file', toolUseId: 'read-1', timestamp: 1_500 }),
          toolResult({ id: 'command', toolUseId: 'bash-1', timestamp: 3_000 }),
        ])}
        childToolCallsByParent={new Map()}
      />,
    )
    const header = screen.getByRole('button', { name: /Read 1 file, ran a command/ })
    expect(header).toHaveClass('w-fit', 'max-w-full', 'min-h-[28px]', 'pointer-coarse:min-h-11', '[[data-touch-h5]_&]:min-h-11')
    expect(header).toHaveClass('focus-visible:ring-2', 'focus-visible:ring-[var(--color-border-focus)]')
    expect(header).toHaveTextContent('2.0s')
    expect(header).toHaveAccessibleName(/Done/)
    expect(header.querySelector('.lucide-check')).toHaveClass('text-[var(--color-success)]')
    await user.tab()
    expect(header).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(header).toHaveAttribute('aria-expanded', 'true')
    const timeline = screen.getByText('bun run lint').closest('[data-tool-timeline]')
    expect(timeline).toHaveClass('bg-[var(--color-surface-container-lowest)]')
    expect(timeline?.parentElement).not.toHaveClass('w-fit')
    await user.keyboard(' ')
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('bun run lint')).toBeNull()
  })

  it('keeps stable tool anchors when an expanded group gains older steps', () => {
    const steps: ActivityStep[] = [{ kind: 'tool', toolCall: bashCall }]
    const props = { steps, resultMap: new Map(), childToolCallsByParent: new Map(), isStreaming: true, isLive: true }
    const view = render(<ActivityGroup {...props} />)
    expect(view.container.querySelector('[data-chat-anchor-id="use-bash"]')).not.toBeNull()
    view.rerender(<ActivityGroup {...props} steps={[{ kind: 'tool', toolCall: readCall }, ...steps]} />)
    expect(view.container.querySelector('[data-chat-anchor-id="use-bash"]')).not.toBeNull()
  })

  it.each(['inline', 'sheet'] as const)('restores thoughts and nested tool rows by session in the %s timeline', (presentation) => {
    const steps: ActivityStep[] = [
      thinkingStep('thought', 'Check the call sites.'),
      { kind: 'tool', toolCall: readCall },
    ]
    const props = {
      presentation,
      steps,
      isLive: true,
      childToolCallsByParent: new Map([[readCall.toolUseId, [{ ...bashCall, parentToolUseId: readCall.toolUseId }]]]),
      resultMap: resultsOf([
        toolResult({ id: 'read-result', toolUseId: readCall.toolUseId }),
        toolResult({ id: 'bash-result', toolUseId: bashCall.toolUseId }),
      ]),
    }
    const timeline = (sessionId: string) => <ActivityGroup {...props} sessionId={sessionId} />
    const openTimeline = () => {
      if (presentation === 'sheet') {
        expect(screen.queryByTestId('activity-timeline-sheet')).toBeNull()
        fireEvent.click(within(screen.getByTestId('activity-group')).getByRole('button'))
      }
    }
    const view = render(timeline('local'))
    openTimeline()
    fireEvent.click(screen.getByText('Check the call sites.'))
    fireEvent.click(screen.getByText('MessageList.tsx'))
    fireEvent.click(screen.getByText('bun run lint'))
    expect(document.querySelectorAll('[data-tool-call-details]')).toHaveLength(2)
    expect(document.querySelector('[data-thinking-content]')).toBeVisible()
    view.rerender(timeline('branch'))
    expect(document.querySelector('[data-tool-call-details]')).toBeNull()
    expect(document.querySelector('[data-thinking-content]')).toBeNull()
    view.unmount()

    render(timeline('local'))
    openTimeline()
    expect(document.querySelectorAll('[data-tool-call-details]')).toHaveLength(2)
    expect(document.querySelector('[data-thinking-content]')).toHaveTextContent('Check the call sites.')
  })

  it('remembers a collapsed plan only for that execution and opens a new plan by default', () => {
    const plan = (toolUseId: string) => (
      <ActivityGroup
        sessionId="local"
        steps={[{ kind: 'tool', toolCall: toolCall({
          id: 'plan', toolUseId, toolName: 'ExitPlanMode', input: { plan: 'Review the patch.' },
        }) }]}
        resultMap={new Map()}
        childToolCallsByParent={new Map()}
        awaitingToolUseIds={new Set([toolUseId])}
      />
    )
    const header = () => screen.getByRole('button', { name: t('permission.planReadyTitle') })
    const view = render(plan('first'))
    expect(screen.getByText('Review the patch.')).toBeVisible()
    fireEvent.click(header())
    expect(header()).toHaveAttribute('aria-expanded', 'false')
    view.unmount()

    const restored = render(plan('first'))
    expect(header()).toHaveAttribute('aria-expanded', 'false')
    restored.rerender(plan('second'))
    expect(screen.getByText('Review the patch.')).toBeVisible()
  })

  it('plays open while live, then folds itself into a counted summary', () => {
    const steps: ActivityStep[] = [
      thinkingStep('think-1', '- Locate the five call sites first.\nThen patch each file.', 500),
      thinkingStep('think-2', 'Then check the retry path.', 800),
      { kind: 'tool', toolCall: readCall },
      { kind: 'tool', toolCall: bashCall },
    ]
    const settled = resultsOf([
      toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 2_400 }),
      toolResult({ id: 'res-bash', toolUseId: 'bash-1', timestamp: 5_700 }),
    ])

    const { rerender } = render(
      <ActivityGroup steps={steps} resultMap={settled} childToolCallsByParent={new Map()} isLive />,
    )
    let group = screen.getByTestId('activity-group')
    expect(group.getAttribute('data-expanded')).toBe('true')
    expect(within(group).getByText('MessageList.tsx')).toBeTruthy()

    // The turn moves on: rows fold away and the counted digest stands in for
    // them, so finished machinery stops competing with the prose around it.
    rerender(
      <ActivityGroup steps={steps} resultMap={settled} childToolCallsByParent={new Map()} isLive={false} />,
    )
    group = screen.getByTestId('activity-group')
    expect(group.getAttribute('data-expanded')).toBe('false')
    expect(within(group).queryByText('MessageList.tsx')).toBeNull()

    // Counted per family, thinking included — scale is the point of the line.
    const summary = group.querySelector('[data-chat-disclosure="true"]')!
    expect(summary.textContent).toContain('Thought 2 times')
    expect(summary.textContent).toContain('Read 1 file')
    expect(summary.textContent).toContain('ran a command')
  })

  it('stays open across the gaps between one tool resolving and the next starting', () => {
    // The bug this pins: a live run folds and reopens on every step boundary,
    // because "a tool is executing right now" goes false in each gap. Six tools
    // meant six open/shut cycles under a reader trying to watch the work.
    const steps: ActivityStep[] = [
      { kind: 'tool', toolCall: readCall },
      { kind: 'tool', toolCall: bashCall },
    ]
    const renderWith = (resultMap: ReturnType<typeof resultsOf>) => (
      <ActivityGroup steps={steps} resultMap={resultMap} childToolCallsByParent={new Map()} isLive />
    )

    const { rerender } = render(renderWith(resultsOf([])))
    expect(screen.getByTestId('activity-group').getAttribute('data-expanded')).toBe('true')

    for (const resultMap of [
      // Everything resolved — the lull the group used to collapse into.
      resultsOf([
        toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 2_400 }),
        toolResult({ id: 'res-bash', toolUseId: 'bash-1', timestamp: 5_700 }),
      ]),
      // The next step starts, and the cycle would have repeated.
      resultsOf([toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 2_400 })]),
    ]) {
      rerender(renderWith(resultMap))
      expect(screen.getByTestId('activity-group').getAttribute('data-expanded')).toBe('true')
    }
  })

  it('keeps the reader\'s choice once they open a settled run', () => {
    const settled = {
      steps: [
        thinkingStep('think-1', 'Check the call sites.', 500),
        { kind: 'tool' as const, toolCall: readCall },
      ],
      resultMap: resultsOf([toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 2_400 })]),
      childToolCallsByParent: new Map(),
    }

    const { rerender } = render(<ActivityGroup {...settled} />)
    const group = screen.getByTestId('activity-group')
    expect(group.getAttribute('data-expanded')).toBe('false')

    fireEvent.click(group.querySelector('[data-chat-disclosure="true"]')!)
    expect(screen.getByTestId('activity-group').getAttribute('data-expanded')).toBe('true')

    // A later refresh must not snap it shut again under the reader.
    rerender(<ActivityGroup {...settled} />)
    expect(screen.getByTestId('activity-group').getAttribute('data-expanded')).toBe('true')

    fireEvent.click(screen.getByTestId('activity-group').querySelector('[data-chat-disclosure="true"]')!)
    expect(screen.getByTestId('activity-group').getAttribute('data-expanded')).toBe('false')
  })

  it('keeps real failures alongside interrupted steps and accepts later results for the same call', () => {
    const child = { ...bashCall, id: 'child', toolUseId: 'child', parentToolUseId: readCall.toolUseId }
    const props = {
      steps: [
        { kind: 'tool', toolCall: { ...readCall, status: 'stopped' } },
        { kind: 'tool', toolCall: { ...bashCall, status: 'stopped' } },
      ] satisfies ActivityStep[],
      childToolCallsByParent: new Map([[readCall.toolUseId, [child]]]),
    }
    const interrupted = toolResult({ id: 'read', toolUseId: readCall.toolUseId, content: 'Interrupted by user', isError: true })
    const failed = toolResult({ id: 'bash', toolUseId: bashCall.toolUseId, content: 'Exit code 1', isError: true })
    const nested = toolResult({ id: 'nested', toolUseId: child.toolUseId, content: '[Request interrupted by user for tool use]', isError: true })
    const { rerender } = render(<ActivityGroup {...props} resultMap={resultsOf([interrupted, failed, nested])} />)
    const summary = screen.getByRole('button', { name: /Read 1 file/ })
    expect(summary).toHaveTextContent('1 failed')
    fireEvent.click(summary)
    const group = screen.getByTestId('activity-group')
    expect(group.querySelectorAll('[data-tool-status="stopped"]')).toHaveLength(2)
    expect(group.querySelectorAll('[data-tool-status="error"]')).toHaveLength(1)

    const success = { ...failed, isError: false, content: 'ok' }
    rerender(<ActivityGroup {...props} resultMap={resultsOf([interrupted, success, nested])} />)
    expect(summary).toHaveAccessibleName(/Stopped/)
    expect(group.querySelectorAll('[data-tool-status="done"]')).toHaveLength(1)
    const completed = { ...interrupted, isError: false }
    rerender(<ActivityGroup {...props} resultMap={resultsOf([completed, success, nested])} />)
    expect(summary).toHaveAccessibleName(/Stopped/)
    expect(group.querySelectorAll('[data-tool-status="done"]')).toHaveLength(2)
    rerender(<ActivityGroup {...props} resultMap={resultsOf([interrupted, success, { ...nested, content: 'User rejected tool use' }])} />)
    expect(summary).toHaveTextContent('1 failed')
    expect(group.querySelector('[data-chat-anchor-id="child"] [data-tool-status]')).toHaveAttribute('data-tool-status', 'error')
  })

  it('restores a cancelled approval from the result alone without hiding a plan decision', () => {
    const content = 'Tool permission request failed: AbortError'
    const plan = toolCall({ id: 'plan', toolUseId: 'plan-1', toolName: 'ExitPlanMode' })
    const { container } = render(
      <ActivityGroup
        steps={[{ kind: 'tool', toolCall: readCall }, { kind: 'tool', toolCall: plan }]}
        resultMap={resultsOf([
          toolResult({ id: 'cancel', toolUseId: readCall.toolUseId, content, isError: true }),
          toolResult({ id: 'plan-result', toolUseId: plan.toolUseId, content, isError: true }),
        ])}
        childToolCallsByParent={new Map()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Read 1 file.*Stopped/ }))
    expect(container.querySelector('[data-chat-anchor-id="use-read"] [data-tool-status]')).toHaveAttribute('data-tool-status', 'stopped')
    expect(screen.getByText('Plan rejected')).toBeVisible()
    expect(container.querySelector('[data-chat-anchor-id="plan"]')).toHaveTextContent(content)
  })

  it('keeps each row openable for its own detail', () => {
    render(
      <ActivityGroup
        steps={[{ kind: 'tool', toolCall: bashCall }, { kind: 'tool', toolCall: readCall }]}
        resultMap={resultsOf([
          toolResult({ id: 'res-bash', toolUseId: 'bash-1', content: 'ok', timestamp: 3_000 }),
          toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 1_400 }),
        ])}
        childToolCallsByParent={new Map()}
      />,
    )

    const group = screen.getByTestId('activity-group')
    // Settled, so it starts folded; open the run before reaching for a row.
    fireEvent.click(group.querySelector('[data-chat-disclosure="true"]')!)
    expect(group.querySelectorAll('[data-tool-call-details]')).toHaveLength(0)

    fireEvent.click(within(group).getByText('bun run lint'))

    // Opening one row reveals that row's detail and leaves the others closed.
    expect(group.querySelectorAll('[data-tool-call-details]')).toHaveLength(1)
    expect(within(group).getByText('MessageList.tsx')).toBeTruthy()
  })

  it('makes a lone tool call its own header row rather than hiding it behind a summary', () => {
    render(
      <ActivityGroup
        steps={[{ kind: 'tool', toolCall: readCall }]}
        resultMap={resultsOf([toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 2_400 })])}
        childToolCallsByParent={new Map()}
      />,
    )

    const group = screen.getByTestId('activity-group')
    expect(group.getAttribute('data-single-step')).toBe('true')
    // The file is readable without a click; "Read 1 file" would say less.
    expect(within(group).getByText('MessageList.tsx')).toBeTruthy()
    expect(within(group).queryByText('Read 1 file')).toBeNull()
  })

  it('counts failed steps in the header while the run still reports its duration', () => {
    render(
      <ActivityGroup
        steps={[
          { kind: 'tool', toolCall: readCall },
          { kind: 'tool', toolCall: bashCall },
        ]}
        resultMap={resultsOf([
          toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 1_400 }),
          toolResult({
            id: 'res-bash',
            toolUseId: 'bash-1',
            content: 'IndentationError',
            isError: true,
            timestamp: 3_000,
          }),
        ])}
        childToolCallsByParent={new Map()}
      />,
    )

    expect(screen.getByText(t('toolGroup.failedCount', { count: 1 }))).toBeTruthy()
    expect(screen.getByRole('button', { name: /Read 1 file/ })).toHaveTextContent('2.0s')
  })

  it('reports the run as running while any step is still unresolved', () => {
    render(
      <ActivityGroup
        steps={[
          { kind: 'tool', toolCall: readCall },
          { kind: 'tool', toolCall: bashCall },
        ]}
        resultMap={resultsOf([toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 1_400 })])}
        childToolCallsByParent={new Map()}
      />,
    )

    // There is no whole-run duration to get wrong any more: each row times
    // itself, so an unfinished step simply has no time yet rather than
    // suppressing a total that covered finished steps too.
    expect(screen.getByTestId('activity-group').getAttribute('data-running')).toBe('true')
  })

  it('reports a run as finished once every step has a result', () => {
    render(
      <ActivityGroup
        steps={[
          { kind: 'tool', toolCall: readCall },
          { kind: 'tool', toolCall: bashCall },
        ]}
        resultMap={resultsOf([
          toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 1_400 }),
          toolResult({ id: 'res-bash', toolUseId: 'bash-1', timestamp: 3_000 }),
        ])}
        childToolCallsByParent={new Map()}
      />,
    )

    expect(screen.getByTestId('activity-group').getAttribute('data-running')).toBe('false')
  })

  it('hangs every row of an open run on one timeline rail', () => {
    const { container } = render(
      <ActivityGroup
        steps={[
          thinkingStep('think-1', 'Check the call sites.', 500),
          { kind: 'tool', toolCall: readCall },
          { kind: 'tool', toolCall: bashCall },
        ]}
        resultMap={resultsOf([
          toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 1_400 }),
          toolResult({ id: 'res-bash', toolUseId: 'bash-1', timestamp: 3_000 }),
        ])}
        childToolCallsByParent={new Map()}
        isLive
      />,
    )

    const rail = container.querySelector('[data-tool-timeline]')!
    expect(rail).toBeTruthy()
    // Each tool is a node on the rail, led by its verb, never its raw name.
    const rows = rail.querySelectorAll('[data-tool-call-chrome="row"]')
    expect(rows).toHaveLength(2)
    expect(rail.querySelectorAll('[data-tool-node]')).toHaveLength(2)
    expect(rows[0]?.textContent).toContain(t('toolVerb.read'))
    expect(rows[1]?.textContent).toContain(t('toolVerb.run'))
    expect(rows[1]?.textContent).not.toContain('Bash')
  })

  it('marks a call waiting on a permission prompt amber, in its row and in the header', () => {
    render(
      <ActivityGroup
        steps={[
          { kind: 'tool', toolCall: readCall },
          { kind: 'tool', toolCall: bashCall },
        ]}
        resultMap={resultsOf([toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 1_400 })])}
        childToolCallsByParent={new Map()}
        awaitingToolUseIds={new Set(['bash-1'])}
        isLive
      />,
    )

    const group = screen.getByTestId('activity-group')
    expect(group.querySelector('[data-chat-disclosure="true"]')?.textContent).toContain(t('permission.awaitingApproval'))
    const waiting = group.querySelector('[data-tool-status="waiting"]')
    expect(waiting?.closest('[data-chat-anchor-id]')?.getAttribute('data-chat-anchor-id')).toBe('use-bash')
    expect(group.querySelector('[data-tool-status="done"]')?.closest('[data-chat-anchor-id]')?.getAttribute('data-chat-anchor-id')).toBe('use-read')
  })

  it('shows a resultless call as running only while its run is live', () => {
    const props = {
      steps: [
        { kind: 'tool' as const, toolCall: readCall },
        { kind: 'tool' as const, toolCall: bashCall },
      ],
      resultMap: resultsOf([toolResult({ id: 'res-read', toolUseId: 'read-1', timestamp: 1_400 })]),
      childToolCallsByParent: new Map(),
    }
    const { rerender } = render(<ActivityGroup {...props} isLive />)
    let group = screen.getByTestId('activity-group')
    expect(group.querySelector('[data-tool-status="running"]')).toBeTruthy()
    expect(group.querySelector('[data-chat-disclosure="true"]')?.textContent).toContain(t('agentStatus.running'))

    // A replayed transcript whose last call never got a result is not running —
    // the process that would have produced it is gone.
    rerender(<ActivityGroup {...props} isLive={false} />)
    group = screen.getByTestId('activity-group')
    expect(group.querySelector('[data-chat-disclosure="true"]')?.textContent).not.toContain(t('agentStatus.running'))
    fireEvent.click(group.querySelector('[data-chat-disclosure="true"]')!)
    expect(group.querySelector('[data-tool-status="running"]')).toBeNull()
    expect(group.querySelector('[data-tool-status="idle"]')).toBeTruthy()
  })
})

describe('buildActivitySegments', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })

  it('keeps families in first-appearance order and counts repeats', () => {
    const segments = buildActivitySegments(
      [
        { kind: 'tool', toolCall: toolCall({ id: 'a', toolUseId: 'a', toolName: 'Bash' }) },
        { kind: 'tool', toolCall: toolCall({ id: 'b', toolUseId: 'b', toolName: 'Read' }) },
        { kind: 'tool', toolCall: toolCall({ id: 'c', toolUseId: 'c', toolName: 'Read' }) },
      ],
      t,
    )

    expect(segments.map((segment) => segment.label)).toEqual(['ran a command', 'Read 2 files'])
  })

  it('places thinking where it happened and counts it like any other family', () => {
    const segments = buildActivitySegments(
      [
        { kind: 'tool', toolCall: toolCall({ id: 'a', toolUseId: 'a', toolName: 'Bash' }) },
        thinkingStep('t1', 'first'),
        thinkingStep('t2', 'second'),
      ],
      t,
    )

    // Counted now that this line is all a settled run shows: going back and
    // forth twice is a different run from going straight through, and that is
    // exactly the kind of shape the summary exists to convey.
    expect(segments.map((segment) => segment.label)).toEqual(['ran a command', 'Thought 2 times'])
  })

  it('leaves a single thought uncounted', () => {
    const segments = buildActivitySegments([thinkingStep('t1', 'only once')], t)
    expect(segments.map((segment) => segment.label)).toEqual(['Thinking'])
  })

  it('names a verbless tool rather than hiding it behind a generic count', () => {
    const segments = buildActivitySegments(
      [
        { kind: 'tool', toolCall: toolCall({ id: 'a', toolUseId: 'a', toolName: 'mcp__linear__create_issue' }) },
        { kind: 'tool', toolCall: toolCall({ id: 'b', toolUseId: 'b', toolName: 'SendMessage' }) },
        { kind: 'tool', toolCall: toolCall({ id: 'c', toolUseId: 'c', toolName: 'SendMessage' }) },
      ],
      t,
    )

    // Which tool ran is the point; a single call drops the redundant "(1)".
    expect(segments.map((segment) => segment.label)).toEqual(['mcp__linear__create_issue', 'SendMessage (2)'])
  })

  it('says what happened to the todo list instead of printing TodoWrite', () => {
    const segments = buildActivitySegments(
      [
        { kind: 'tool', toolCall: toolCall({ id: 'a', toolUseId: 'a', toolName: 'TodoWrite' }) },
        { kind: 'tool', toolCall: toolCall({ id: 'b', toolUseId: 'b', toolName: 'TodoWrite' }) },
      ],
      t,
    )
    expect(segments.map((segment) => segment.label)).toEqual([t('toolGroup.updatedTodos')])
    expect(segments[0]?.label).not.toContain('TodoWrite')
  })

  it('folds the four task tools into one clause', () => {
    const segments = buildActivitySegments(
      ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskUpdate'].map((toolName, index) => (
        { kind: 'tool' as const, toolCall: toolCall({ id: `t${index}`, toolUseId: `t${index}`, toolName }) }
      )),
      t,
    )
    expect(segments.map((segment) => segment.label)).toEqual([t('toolGroup.managedTasks')])
  })

  it('joins clauses with the locale\'s own list mark', () => {
    const steps: ActivityStep[] = [
      { kind: 'tool', toolCall: toolCall({ id: 'a', toolUseId: 'a', toolName: 'Grep' }) },
      { kind: 'tool', toolCall: toolCall({ id: 'b', toolUseId: 'b', toolName: 'Read' }) },
      { kind: 'tool', toolCall: toolCall({ id: 'c', toolUseId: 'c', toolName: 'Read' }) },
    ]
    const zh = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate('zh', key, params)
    const zhSummary = formatActivitySummary(buildActivitySegments(steps, zh), zh)
    expect(zhSummary).toBe(`${zh('toolGroup.searchedOne')}、${zh('toolGroup.readMany', { count: 2 })}`)
    expect(zhSummary).not.toContain(',')
    expect(formatActivitySummary(buildActivitySegments(steps, t), t)).toBe(`${t('toolGroup.searchedOne')}, ${t('toolGroup.readMany', { count: 2 })}`)
  })
})

describe('ActivityGroup on a phone', () => {
  beforeEach(() => {
    useSettingsStore.setState({ locale: 'en' })
  })

  const read = toolCall({ id: 'use-read', toolUseId: 'read-1', toolName: 'Read', input: { file_path: '/repo/src/todo.ts' }, timestamp: 1_000 })
  const bash = toolCall({ id: 'use-bash', toolUseId: 'bash-1', toolName: 'Bash', input: { command: 'bun test' }, timestamp: 2_000 })
  const steps: ActivityStep[] = [{ kind: 'tool', toolCall: read }, { kind: 'tool', toolCall: bash }]

  it('keeps an aborted Write approval stopped after the error frame and cold history replay', () => {
    const write = toolCall({
      id: 'write', toolUseId: 'write-1', toolName: 'Write', input: { file_path: '/repo/new.txt', content: 'draft' },
    })
    const props = {
      presentation: 'sheet' as const,
      steps: [{ kind: 'tool', toolCall: write }] satisfies ActivityStep[],
      childToolCallsByParent: new Map(),
    }
    const { rerender } = render(
      <ActivityGroup {...props} isLive awaitingToolUseIds={new Set([write.toolUseId])} resultMap={new Map()} />,
    )
    const summary = screen.getByRole('button', { name: /created a file.*Awaiting approval/ })
    const stopped: ActivityStep[] = [{ kind: 'tool', toolCall: { ...write, status: 'stopped' } }]
    rerender(<ActivityGroup {...props} steps={stopped} resultMap={new Map()} />)
    expect(summary).toHaveAccessibleName(/Create file Stopped/)
    const result = toolResult({
      id: 'cancel', toolUseId: write.toolUseId, isError: true, content: 'Tool permission request failed: AbortError', timestamp: 41_000,
    })
    rerender(<ActivityGroup {...props} steps={stopped} resultMap={resultsOf([result])} />)
    expect(summary).toHaveAccessibleName(/Create file Stopped/)
    expect(summary).not.toHaveTextContent(/failed|Done/)
    expect(summary).toHaveTextContent('41s')

    // A cold transcript carries the result, without the optimistic stopped flag.
    rerender(<ActivityGroup {...props} resultMap={resultsOf([{ ...result }])} />)
    expect(summary).toHaveAccessibleName(/Create file Stopped/)
    fireEvent.click(summary)
    const sheet = screen.getByTestId('activity-timeline-sheet')
    expect(within(sheet).getByText('Stopped').closest('[data-tool-status]')).toHaveAttribute('data-tool-status', 'stopped')
    expect(sheet.querySelector('[data-tool-status="error"]')).toBeNull()

    const beforeLaunch = "The user doesn't want to take this action right now. STOP what you are doing and wait for the user to tell you how to proceed."
    rerender(<ActivityGroup {...props} resultMap={resultsOf([{ ...result, content: beforeLaunch }])} />)
    expect(summary).toHaveAccessibleName(/Create file Stopped/)
    rerender(<ActivityGroup {...props} steps={stopped} resultMap={resultsOf([{ ...result, content: 'ok', isError: false }])} />)
    expect(summary).toHaveAccessibleName(/created a file Done/)
    expect(sheet.querySelector('[data-tool-status="done"]')).toBeTruthy()
  })

  it.each([
    'Tool permission request failed: Error: Stream closed',
    'Tool permission request failed: AbortError: timeout',
    'Log: Interrupted by user',
    '<tool_use_error>Cancelled: parallel tool call errored</tool_use_error>',
  ])('keeps a genuine error after stop: %s', (content) => {
    render(
      <ActivityGroup
        presentation="sheet"
        steps={[{ kind: 'tool', toolCall: { ...read, status: 'stopped' } }]}
        childToolCallsByParent={new Map()}
        resultMap={resultsOf([toolResult({ id: 'failure', toolUseId: read.toolUseId, content, isError: true })])}
      />,
    )
    expect(screen.getByRole('button')).toHaveAccessibleName(/1 failed/)
  })

  it('folds a finished run into one card and opens the whole timeline in a sheet', () => {
    render(
      <ActivityGroup
        presentation="sheet"
        steps={steps}
        resultMap={resultsOf([
          toolResult({ id: 'r1', toolUseId: 'read-1', timestamp: 1_500 }),
          toolResult({ id: 'r2', toolUseId: 'bash-1', timestamp: 3_000 }),
        ])}
        childToolCallsByParent={new Map()}
      />,
    )

    const card = screen.getByTestId('activity-group')
    expect(card).toHaveAttribute('data-presentation', 'sheet')
    expect(within(card).getByRole('button')).toHaveClass('w-fit', 'max-w-full', 'min-h-11')
    expect(card).toHaveTextContent(formatActivitySummary(buildActivitySegments(steps, t), t))
    // Nothing unfolds in place: the transcript keeps its place on a small screen.
    expect(within(card).queryByText('bun test')).toBeNull()
    expect(screen.queryByTestId('activity-live-step')).toBeNull()

    fireEvent.click(within(card).getByRole('button'))
    const sheet = screen.getByTestId('activity-timeline-sheet')
    expect(within(sheet).getByText('bun test')).toBeTruthy()
  })

  it('shows the step under way while the run is live', () => {
    render(
      <ActivityGroup
        presentation="sheet"
        steps={steps}
        resultMap={resultsOf([toolResult({ id: 'r1', toolUseId: 'read-1', timestamp: 1_500 })])}
        childToolCallsByParent={new Map()}
        isLive
      />,
    )

    expect(screen.getByTestId('activity-group')).toHaveAttribute('data-running', 'true')
    expect(within(screen.getByTestId('activity-live-step')).getByText('bun test')).toBeTruthy()
  })

  it('keeps child approvals visible above a failed step and clears them when the child finishes', () => {
    const child = { ...bash, id: 'child', toolUseId: 'child-bash', parentToolUseId: read.toolUseId }
    const props = {
      presentation: 'sheet' as const,
      steps,
      childToolCallsByParent: new Map([[read.toolUseId, [child]]]),
      awaitingToolUseIds: new Set([child.toolUseId]),
      isLive: true,
    }
    const results = [
      toolResult({ id: 'read', toolUseId: read.toolUseId, timestamp: 1_500 }),
      toolResult({ id: 'fail', toolUseId: bash.toolUseId, timestamp: 2_500, isError: true }),
    ]
    const { rerender } = render(<ActivityGroup {...props} resultMap={resultsOf(results)} />)
    const summary = screen.getByRole('button', { name: /Read 1 file/ })
    expect(summary).toHaveAccessibleName(/Awaiting approval.*1 failed/)
    const settled = resultsOf([...results, toolResult({ id: 'ok', toolUseId: child.toolUseId, timestamp: 2_600 })])
    rerender(<ActivityGroup {...props} resultMap={settled} />)
    expect(summary).not.toHaveTextContent(/Running|Awaiting approval/)
    expect(summary).toHaveTextContent('1 failed')
    expect(summary).toHaveTextContent('1.5s')
  })

  it('does not mark a replayed unfinished call as completed', () => {
    render(<ActivityGroup presentation="sheet" steps={steps} resultMap={new Map()} childToolCallsByParent={new Map()} />)
    const summary = screen.getByRole('button', { name: /Read 1 file/ })
    expect(summary).not.toHaveAccessibleName(/Done|Running/)
    expect(summary.querySelector('.lucide-check, .animate-spin')).toBeNull()
  })

  it('gives even a single call the card, so every run reads the same', () => {
    render(
      <ActivityGroup
        presentation="sheet"
        steps={[{ kind: 'tool', toolCall: bash }]}
        resultMap={resultsOf([toolResult({ id: 'r2', toolUseId: 'bash-1', timestamp: 3_000 })])}
        childToolCallsByParent={new Map()}
      />,
    )
    expect(screen.getByTestId('activity-group')).toHaveAttribute('data-presentation', 'sheet')
  })
})

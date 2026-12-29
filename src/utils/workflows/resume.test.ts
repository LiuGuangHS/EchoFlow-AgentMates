import { describe, expect, test } from 'bun:test'
import { appendFile, mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { ToolUseContext } from '../../Tool.js'
import {
  buildSessionActivityModel,
} from '../../../desktop/src/components/activity/sessionActivityModel.js'
import { useChatStore } from '../../../desktop/src/stores/chatStore.js'
import {
  runsForSession,
  useWorkflowStore,
} from '../../../desktop/src/stores/workflowStore.js'
import { createWorkflowHarness } from './harness.js'
import { WorkflowJournal, type WorkflowJournalEntry } from './journal.js'
import type {
  WorkflowAgentRunParams,
  WorkflowAgentRunResult,
} from './runWorkflowAgent.js'
import { executeWorkflowScript, prepareWorkflowScript } from './runtime.js'
import { isWorkflowAgentEvent, type WorkflowProgressEvent } from './types.js'

function makeHarness(options: {
  journal?: WorkflowJournal
  journalSnapshot?: Awaited<ReturnType<WorkflowJournal['load']>>
  onRun?: (params: WorkflowAgentRunParams) => void
}) {
  const events: WorkflowProgressEvent[] = []
  let seq = 0
  const harness = createWorkflowHarness({
    toolUseContext: {
      options: { mainLoopModel: 'test-model' },
    } as unknown as ToolUseContext,
    canUseTool: (() => {}) as unknown as CanUseToolFn,
    runId: 'wf_temp0000-aaa',
    workflowName: 'cache-insertion',
    emit: event => events.push(event),
    onAgentController: () => {},
    journal: options.journal,
    journalSnapshot: options.journalSnapshot,
    runAgentImpl: async (
      params: WorkflowAgentRunParams,
    ): Promise<WorkflowAgentRunResult> => {
      options.onRun?.(params)
      return {
        agentId: `live-${++seq}`,
        value: `live:${params.prompt}`,
        tokens: 1,
        toolCalls: 0,
      }
    },
  })
  return { harness, events }
}

const firstKey = '|A|{}'
const secondKey = '|A|{}|B|{}'
const summaryKey = '|A|{}|B|{}|summary|{}'
const branches = [
  "const values = await parallel([() => agent('A'), () => agent('B')])",
  "return [values, await agent('summary')]",
].join('\n')

function started(key: string, agentId: string): WorkflowJournalEntry {
  return { type: 'started', key, agentId }
}

function result(key: string, agentId: string, value: unknown = agentId): WorkflowJournalEntry {
  return { type: 'result', key, agentId, result: value }
}

async function resumeFrom(entries: readonly WorkflowJournalEntry[], body: string, tail = '') {
  const dir = await mkdtemp(join(tmpdir(), 'wf-attempt-'))
  try {
    const journal = new WorkflowJournal(join(dir, 'journal.jsonl'))
    for (const entry of entries) await journal.append(entry)
    if (tail || !entries.length) await appendFile(journal.filePath, tail)
    const before = await readFile(journal.filePath, 'utf8')
    const script = prepareWorkflowScript(
      "export const meta = { name: 'resume', description: 'Test resume' }\n" + body,
    )
    if ('error' in script) throw new Error(script.error)
    const live: string[] = []
    const cached: string[] = []
    const outcome = await executeWorkflowScript({
      vmScript: script.vmScript,
      workflowName: script.meta.name,
      runId: 'wf_12345678-abc',
      toolUseContext: {
        abortController: new AbortController(),
        options: { mainLoopModel: 'test-model' },
      } as unknown as ToolUseContext,
      canUseTool: (() => {}) as unknown as CanUseToolFn,
      journal,
      journalSnapshot: await journal.load(),
      onAgentController: () => {},
      onProgress: event => {
        if (isWorkflowAgentEvent(event) && event.cached) cached.push(event.agentId!)
      },
      runAgentImpl: async params => {
        live.push(params.prompt)
        params.onAgentId('live')
        return { agentId: 'live', value: 'live', tokens: 1, toolCalls: 0 }
      },
    })
    const unchanged = await readFile(journal.filePath, 'utf8') === before
    return { outcome, live, cached, unchanged }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

describe('workflow resume attempts', () => {
  test('parallel B can report and finish before A receives an id, then both replay in call order', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-start-order-'))
    const path = join(dir, 'journal.jsonl')
    const bDone = Promise.withResolvers<void>()
    const calls: string[] = []
    const cached: string[] = []
    try {
      const script = prepareWorkflowScript(
        "export const meta = { name: 'parallel', description: 'Start order' }\n" + branches,
      )
      if ('error' in script) throw new Error(script.error)
      const run = async (resume: boolean) => {
        const journal = new WorkflowJournal(path)
        return executeWorkflowScript({
          vmScript: script.vmScript,
          workflowName: script.meta.name,
          runId: 'wf_parallel-abc',
          journal,
          journalSnapshot: resume ? await journal.load() : undefined,
          toolUseContext: {
            abortController: new AbortController(),
            options: { mainLoopModel: 'test-model' },
          } as unknown as ToolUseContext,
          canUseTool: (() => {}) as unknown as CanUseToolFn,
          onAgentController: () => {},
          onProgress: event => {
            if (!isWorkflowAgentEvent(event)) return
            if (event.state === 'done' && event.agentId === 'B') bDone.resolve()
            if (event.cached) cached.push(event.agentId!)
          },
          runAgentImpl: async params => {
            const id = params.prompt
            calls.push(id)
            if (id === 'A') await bDone.promise
            params.onAgentId(id)
            return { agentId: id, value: id, tokens: 1, toolCalls: 0 }
          },
        })
      }
      const first = await run(false)
      expect(first.result).toEqual([['A', 'B'], 'summary'])
      const original = await readFile(path, 'utf8')
      expect(original.trim().split('\n').map(line => JSON.parse(line).agentId))
        .toEqual(['B', 'B', 'A', 'A', 'summary', 'summary'])
      const replay = await run(true)
      expect(calls).toEqual(['A', 'B', 'summary'])
      expect(cached).toEqual(['A', 'B', 'summary'])
      expect(replay.error).toBeUndefined()
      expect(replay.result).toEqual(first.result)
      expect(await readFile(path, 'utf8')).toBe(original)
    } finally {
      bDone.resolve()
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('a missing intermediate start can arrive after a longer key without invalidating it', async () => {
    const run = await resumeFrom([
      started(firstKey, 'A'), started(summaryKey, 'C'), started(secondKey, 'B'),
      result(secondKey, 'B'), result(summaryKey, 'C'), result(firstKey, 'A'),
    ], branches)
    expect(run.live).toEqual([])
    expect(run.cached).toEqual(['A', 'B', 'C'])
    expect(run.outcome.result).toEqual([['A', 'B'], 'C'])
  })

  test.each(['missing', 'started'])('an unconfirmed earlier branch cannot dispatch again: %s', async reported => {
    const rows = [started(secondKey, 'B'), result(secondKey, 'B')]
    if (reported === 'started') rows.push(started(firstKey, 'A'))
    const replay = await resumeFrom(rows, branches)
    expect(replay.live).toEqual([])
    expect(replay.outcome.error).toMatch(/resume.*journal/i)
    expect(replay.unchanged).toBe(true)
  })

  test('reverse starts with delimiter-like prompts preserve only the current branch', async () => {
    const a = '|A|{}'
    const b = a + '|B|{}|text|{}'
    const c = b + '|C|{}'
    const rows = [
      started(c, 'C'), result(c, 'C'), started(b, 'B'), result(b, 'B'),
      started(a, 'A'), result(a, 'A'),
    ]
    const script = "return [await agent('A'), await agent('B|{}|text'), await agent('C')]"
    const replay = await resumeFrom(rows, script)
    expect(replay.outcome.result).toEqual(['A', 'B', 'C'])
    expect(replay.live).toEqual([])
    const edited = await resumeFrom([
      ...rows, started(a + '|X|{}', 'X'), result(a + '|X|{}', 'X'), result(c, 'C'),
    ], script)
    expect(edited.cached).toEqual(['A'])
    expect(edited.outcome.error).toMatch(/resume.*journal/i)
    expect(edited.live).toEqual([])
  })

  // The old VM reran the full suffix after the first branch failed.
  // Finish B2 before A2 to exercise out-of-order completions as well.
  const partial = [
    started(firstKey, 'A1'), started(secondKey, 'B1'), result(secondKey, 'B1'),
    started(summaryKey, 'summary1'), result(summaryKey, 'summary1'),
  ]
  const next = [
    ...partial, started(firstKey, 'A2'), started(secondKey, 'B2'),
    result(secondKey, 'B2'), result(firstKey, 'A2'),
  ]
  test.each(['before summary', 'during summary', 'late result'])(
    'a third resume cannot splice an obsolete summary into new branches: %s',
    async interruption => {
      const entries = [...next]
      if (interruption !== 'before summary') entries.push(started(summaryKey, 'summary2'))
      if (interruption === 'late result') entries.push(result(summaryKey, 'summary1'))
      const run = await resumeFrom(entries, branches)
      expect(run.live).toEqual([])
      expect(run.cached).toEqual(['A2', 'B2'])
      expect(run.outcome.result).toBeNull()
      expect(run.outcome.error).toMatch(/resume.*journal/i)
      expect(run.unchanged).toBe(true)
    },
  )

  test('only the current started agent can complete the summary, even after a late result', async () => {
    const run = await resumeFrom([
      ...next, started(summaryKey, 'summary2'), result(summaryKey, 'summary2'),
      result(summaryKey, 'summary1'),
    ], branches)
    expect(run.live).toEqual([])
    expect(run.outcome.result).toEqual([['A2', 'B2'], 'summary2'])
    expect(run.unchanged).toBe(true)
  })

  test.each([
    ['caught refusal', "try { await parallel([() => agent('A'), () => agent('B')]) } catch {}\nreturn agent('new summary')"],
    ['reordered branches', "return parallel([() => agent('B'), () => agent('A')])"],
    ['unsettled sibling', "return parallel([() => agent('A'), () => new Promise(() => {})])"],
    ['detached call', "void agent('A')\nreturn 'continued'"],
  ])('an unresolved branch stops replay and further calls: %s', async (_name, body) => {
    const run = await resumeFrom(partial, body)
    expect(run.live).toEqual([])
    expect(run.outcome.result).toBeNull()
    expect(run.outcome.error).toMatch(/resume.*journal/i)
    expect(run.unchanged).toBe(true)
  })

  test('the same serialized key at a different call position cannot replay', async () => {
    const run = await resumeFrom(next, "return agent('A|{}|B')")
    expect(run.live).toEqual([])
    expect(run.cached).toEqual([])
    expect(run.outcome.error).toMatch(/resume.*journal/i)
  })

  test('a new matching attempt resolves the earlier start even if the old agent finishes last', async () => {
    const run = await resumeFrom([
      started(firstKey, 'old'), started(firstKey, 'new'),
      result(firstKey, 'new'), result(firstKey, 'old'),
    ], "return agent('A')")
    expect(run.live).toEqual([])
    expect(run.outcome.result).toBe('new')
  })

  test('unambiguous result-only rows can replay even in reverse completion order', async () => {
    const run = await resumeFrom([
      result(secondKey, 'old-B', null), result(firstKey, 'old-A'),
    ], "return [await agent('A'), await agent('B')]")
    expect(run.live).toEqual([])
    expect(run.outcome.result).toEqual(['old-A', null])
    expect(run.unchanged).toBe(true)
  })

  test('a tracked completion replaces a legacy receipt even when the old result arrives late', async () => {
    const run = await resumeFrom([
      result(firstKey, 'legacy'), started(firstKey, 'current'),
      result(firstKey, 'current'), result(firstKey, 'legacy'),
    ], "return agent('A')")
    expect(run.live).toEqual([])
    expect(run.cached).toEqual(['current'])
    expect(run.outcome.result).toBe('current')
  })

  test.each(['unpaired result', 'displaced start'])('a script edit cannot clear missing evidence: %s', async gap => {
    const entries = [started(firstKey, 'A1'), result(firstKey, 'A1')]
    if (gap === 'unpaired result') entries.push(result(secondKey, 'old-B'))
    else entries.unshift(started('|X|{}', 'unknown'))
    const run = await resumeFrom(entries, "return [await agent('A'), await agent('new')]")
    expect(run.cached).toEqual(['A1'])
    expect(run.live).toEqual([])
    expect(run.outcome.error).toMatch(/resume.*journal/i)
    expect(run.unchanged).toBe(true)
  })

  test('a pipe in the prompt and options does not break a confirmed prefix', async () => {
    const run = await resumeFrom([
      result('|A|{test}|{"label":"B|{test}"}', 'legacy'),
    ], "return [await agent('A|{test}', { label: 'B|{test}' }), await agent('new')]")
    expect(run.cached).toEqual(['legacy'])
    expect(run.live).toEqual(['new'])
    expect(run.outcome.result).toEqual(['legacy', 'live'])
  })

  test('an old default-options key without a final newline supports a new suffix', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-legacy-'))
    try {
      const journal = new WorkflowJournal(join(dir, 'journal.jsonl'))
      await appendFile(journal.filePath, JSON.stringify(result('|A|null', 'old-A')))
      for (const round of [1, 2]) {
        const live: string[] = []
        const { harness } = makeHarness({
          journal,
          journalSnapshot: await journal.load(),
          onRun: params => live.push(params.prompt),
        })
        expect(await harness.agent('A')).toBe('old-A')
        expect(await harness.agent('B')).toBe('live:B')
        await journal.flush()
        expect(live).toEqual(round === 1 ? ['B'] : [])
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  const unverifiable: [string, WorkflowJournalEntry[], string?][] = [
    ['two result-only candidates', [result(firstKey, 'one'), result(firstKey, 'two')]],
    ['conflicting legacy values', [result(firstKey, 'one'), result(firstKey, 'one', 'changed')]],
    ['unmatched completion', [started(firstKey, 'one'), result(firstKey, 'two')]],
    ['unconfirmed legacy start', [started('|A|null', 'old')]],
    ['reused agent id', [started(firstKey, 'one'), started(firstKey, 'one'), result(firstKey, 'one')]],
    ['reused legacy agent across steps', [result(firstKey, 'one'), result(secondKey, 'one')]],
    ['reused legacy id followed by a later attempt', [
      result(firstKey, 'one'), result(secondKey, 'one'),
      started(firstKey, 'two'), result(firstKey, 'two'),
    ]],
    ['divergent result-only roots', [result(firstKey, 'old'), result('|X|{}', 'other')]],
    ['overlapping parent and child roots', [
      started(firstKey, 'parent'), result(firstKey, 'parent'),
      started(firstKey, 'child'), result(firstKey, 'child'),
    ]],
    ['damaged middle', [result(firstKey, 'old')], 'broken\n' + JSON.stringify(started(firstKey, 'new'))],
    ['truncated journal', [], '{"type":"started","key":'],
    ['empty existing journal', []],
    ['opaque legacy key', [result('unknown', 'old')]],
  ]
  for (const [name, entries, tail] of unverifiable) {
    test(`unverifiable journal cannot authorize new work: ${name}`, async () => {
      const run = await resumeFrom(entries, "return agent('A')", tail)
      expect(run.live).toEqual([])
      expect(run.cached).toEqual([])
      expect(run.outcome.error).toMatch(/resume.*journal/i)
      expect(run.unchanged).toBe(true)
    })
  }
})

describe('workflow resume', () => {
  test('a missing journal starts empty and a truncated final line preserves earlier results', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-journal-'))
    try {
      const journal = new WorkflowJournal(join(dir, 'journal.jsonl'))
      const empty = await journal.load()
      expect(empty.results.size).toBe(0)
      expect(empty.started.size).toBe(0)
      const first = makeHarness({ journal, journalSnapshot: empty })
      expect(await first.harness.agent('one')).toBe('live:one')
      await journal.flush()
      await appendFile(journal.filePath, '{"type":"started","key":')

      const liveRuns: string[] = []
      const resumed = makeHarness({
        journal,
        journalSnapshot: await journal.load(),
        onRun: params => liveRuns.push(params.prompt),
      })
      expect(await resumed.harness.agent('one')).toBe('live:one')
      expect(liveRuns).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('replays cached results and stops replaying at the first miss', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-journal-'))
    try {
      const journal = new WorkflowJournal(join(dir, 'journal.jsonl'))

      // First run: three agents, all recorded.
      const first = makeHarness({ journal })
      const a1 = await first.harness.agent('one')
      const a2 = await first.harness.agent('two')
      const a3 = await first.harness.agent('three')
      expect([a1, a2, a3]).toEqual(['live:one', 'live:two', 'live:three'])

      await journal.flush()
      const snapshot = await journal.load()
      expect(snapshot.results.size).toBe(3)

      // Second run: the middle prompt changed, so it and everything after it
      // must run live again even though the third call is byte-identical.
      const liveRuns: string[] = []
      const second = makeHarness({
        journal,
        journalSnapshot: snapshot,
        onRun: params => liveRuns.push(params.prompt),
      })
      const b1 = await second.harness.agent('one')
      const b2 = await second.harness.agent('CHANGED')
      const b3 = await second.harness.agent('three')

      expect(b1).toBe('live:one')
      expect(liveRuns).toEqual(['CHANGED', 'three'])
      expect(b2).toBe('live:CHANGED')
      expect(b3).toBe('live:three')

      const cachedEvents = second.events.filter(
        event => event.type === 'workflow_agent' && event.cached === true,
      )
      expect(cachedEvents).toHaveLength(1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('an unchanged script replays every agent from cache', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-journal-'))
    try {
      const journal = new WorkflowJournal(join(dir, 'journal.jsonl'))
      const first = makeHarness({ journal })
      await first.harness.agent('one')
      await first.harness.agent('two')

      await journal.flush()
      const snapshot = await journal.load()
      const liveRuns: string[] = []
      const second = makeHarness({
        journal,
        journalSnapshot: snapshot,
        onRun: params => liveRuns.push(params.prompt),
      })
      expect(await second.harness.agent('one')).toBe('live:one')
      expect(await second.harness.agent('two')).toBe('live:two')
      expect(liveRuns).toEqual([])
      expect(second.harness.getAgentCount()).toBe(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('inserting an agent preserves only the unchanged prefix cache', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-journal-'))
    try {
      const journal = new WorkflowJournal(join(dir, 'journal.jsonl'))
      const first = makeHarness({ journal })
      await first.harness.agent('A')
      await first.harness.agent('B')
      await first.harness.agent('C')

      await journal.flush()
      const snapshot = await journal.load()
      const liveRuns: string[] = []
      const resumed = makeHarness({
        journal,
        journalSnapshot: snapshot,
        onRun: params => liveRuns.push(params.prompt),
      })

      await resumed.harness.agent('A')
      await resumed.harness.agent('X')
      await resumed.harness.agent('B')
      await resumed.harness.agent('C')

      expect(liveRuns).toEqual(['X', 'B', 'C'])
      expect(
        resumed.events
          .filter(isWorkflowAgentEvent)
          .filter(event => event.state === 'done')
          .map(event => [event.label, event.cached === true]),
      ).toEqual([
        ['A', true],
        ['X', false],
        ['B', false],
        ['C', false],
      ])

      // Carry the runtime's real events through the same WebSocket transition
      // the desktop uses. Replaying the snapshot models reconnect without
      // constructing the resulting store or Activity rows by hand.
      const sessionId = 'session-cache-insertion'
      const workflowRunId = 'wf_cache-insertion'
      const handleServerMessage = useChatStore.getState().handleServerMessage
      useWorkflowStore.setState({ runs: {} })
      handleServerMessage(sessionId, {
        type: 'system_notification',
        subtype: 'task_started',
        data: {
          task_id: 'workflow-attempt-1',
          task_type: 'local_workflow',
          workflow_name: 'cache-insertion',
          workflow_run_id: workflowRunId,
        },
      })
      handleServerMessage(sessionId, {
        type: 'system_notification',
        subtype: 'task_notification',
        data: {
          task_id: 'workflow-attempt-1',
          workflow_run_id: workflowRunId,
          status: 'stopped',
        },
      })
      handleServerMessage(sessionId, {
        type: 'system_notification',
        subtype: 'task_started',
        data: {
          task_id: 'workflow-attempt-2',
          task_type: 'local_workflow',
          workflow_name: 'cache-insertion',
          workflow_run_id: workflowRunId,
        },
      })
      for (const event of resumed.events) {
        const message = {
          type: 'system_notification' as const,
          subtype: 'task_progress' as const,
          data: {
            task_id: 'workflow-attempt-2',
            workflow_run_id: workflowRunId,
            workflow_progress: [event],
          },
        }
        handleServerMessage(sessionId, message)
        handleServerMessage(sessionId, message)
      }

      const workflowRuns = runsForSession(
        useWorkflowStore.getState(),
        sessionId,
      )
      const activity = buildSessionActivityModel({
        sessionId,
        tasks: [],
        completedAndDismissed: false,
        backgroundTasks: [],
        agentNotifications: [],
        workflowRuns,
      })
      const agentRows = activity.sections.workflow.rows.filter(
        row => !row.groupProgress,
      )

      expect(workflowRuns).toHaveLength(1)
      expect(agentRows.map(row => [row.label, row.cached === true])).toEqual([
        ['A', true],
        ['X', false],
        ['B', false],
        ['C', false],
      ])
    } finally {
      useWorkflowStore.setState({ runs: {} })
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('an agent that started but never finished is not replayed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-journal-'))
    try {
      const path = join(dir, 'journal.jsonl')
      const journal = new WorkflowJournal(path)
      await journal.append({
        type: 'started',
        key: '|one|null',
        agentId: 'interrupted',
      })

      const snapshot = await journal.load()
      expect(snapshot.results.size).toBe(0)
      expect(snapshot.started.get('|one|null')).toEqual(['interrupted'])

      const liveRuns: string[] = []
      const { harness } = makeHarness({
        journal,
        journalSnapshot: snapshot,
        onRun: params => liveRuns.push(params.prompt),
      })
      await harness.agent('one')
      expect(liveRuns).toEqual(['one'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

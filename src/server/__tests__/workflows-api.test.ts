import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as streams from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  buildSessionActivityModel,
} from '../../../desktop/src/components/activity/sessionActivityModel.js'
import {
  getDefaultBaseUrl,
  setBaseUrl,
} from '../../../desktop/src/api/client.js'
import {
  runsForSession,
  useWorkflowStore,
} from '../../../desktop/src/stores/workflowStore.js'
import { getDefaultAppState, type AppState } from '../../state/AppStateStore.js'
import { createStore } from '../../state/store.js'
import type { SetAppState } from '../../Task.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Command } from '../../types/command.js'
import { createAbortController } from '../../utils/abortController.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import { cleanupTaskOutput } from '../../utils/task/diskOutput.js'
import {
  completeWorkflowTask,
  registerWorkflowTask,
  updateWorkflowProgressBatch,
} from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { getClaudeTempDir } from '../../utils/permissions/filesystem.js'
import { createWorkflowHarness } from '../../utils/workflows/harness.js'
import { WorkflowJournal } from '../../utils/workflows/journal.js'
import type { WorkflowProgressEvent } from '../../utils/workflows/types.js'
import { handleWorkflowsApi } from '../api/workflows.js'
import { sessionService } from '../services/sessionService.js'
import { workflowService } from '../services/workflowService.js'
import { offlineFetch } from './helpers/offlineFetch.js'

let tmpHome: string
let projectDir: string
let originalConfigDir: string | undefined
let taskOutputRoot: string | undefined

function request(
  urlStr: string,
  init?: { method?: string; body?: unknown },
): { req: Request; url: URL; segments: string[] } {
  const url = new URL(urlStr, 'http://localhost:3456')
  const req = new Request(url.toString(), {
    method: init?.method ?? 'GET',
    ...(init?.body !== undefined
      ? {
          body: JSON.stringify(init.body),
          headers: { 'content-type': 'application/json' },
        }
      : {}),
  })
  return { req, url, segments: url.pathname.split('/').filter(Boolean) }
}

function call(
  urlStr: string,
  init?: { method?: string; body?: unknown },
): Promise<Response> {
  const { req, url, segments } = request(urlStr, init)
  return handleWorkflowsApi(req, url, segments)
}

const VALID_SCRIPT = [
  "export const meta = { name: 'my-audit', description: 'Audit the routes', phases: [{ title: 'Scan' }] }",
  "const out = await agent('scan')",
  'return out',
].join('\n')

function makeToolUseContext(commands: Command[] = []): ToolUseContext {
  const store = createStore(getDefaultAppState())
  return {
    options: {
      commands,
      tools: [],
      mainLoopModel: 'test-model',
      debug: false,
      verbose: false,
      thinkingConfig: { type: 'disabled' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: true,
      agentDefinitions: store.getState().agentDefinitions,
    },
    abortController: createAbortController(),
    readFileState: createFileStateCacheWithSizeLimit(1),
    getAppState: store.getState,
    setAppState: store.setState,
    messages: [],
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  }
}

function makeRuntimeHarness(
  runId: string,
  journal: WorkflowJournal,
  journalSnapshot?: Awaited<ReturnType<WorkflowJournal['load']>>,
) {
  const events: WorkflowProgressEvent[] = []
  let sequence = 0
  return {
    events,
    harness: createWorkflowHarness({
      toolUseContext: makeToolUseContext(),
      canUseTool: (() => {}) as unknown as CanUseToolFn,
      runId,
      workflowName: 'my-audit',
      emit: event => events.push(event),
      onAgentController: () => {},
      journal,
      journalSnapshot,
      runAgentImpl: async params => ({
        agentId: `live-${params.prompt}-${++sequence}`,
        value: `live:${params.prompt}`,
        tokens: 1,
        toolCalls: 0,
      }),
    }),
  }
}

async function writeRuntimeTaskOutput(params: {
  taskId: string
  runId: string
  outputFile: string
  events: WorkflowProgressEvent[]
}): Promise<void> {
  const task = registerWorkflowTask({
    taskId: params.taskId,
    script: VALID_SCRIPT,
    workflowName: 'my-audit',
    workflowRunId: params.runId,
  })
  let state = { tasks: { [task.id]: task } } as unknown as AppState
  const setAppState: SetAppState = update => {
    state = update(state)
  }
  updateWorkflowProgressBatch(task.id, params.events, setAppState)
  try {
    await completeWorkflowTask(task.id, 'done', 4, [], setAppState)
    await fs.copyFile(task.outputFile, params.outputFile)
  } finally {
    await cleanupTaskOutput(task.id)
  }
}

describe('Workflows API', () => {
  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-api-'))
    projectDir = path.join(tmpHome, 'project')
    await fs.mkdir(path.join(projectDir, '.git'), { recursive: true })
    originalConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = path.join(tmpHome, 'claude')
    resetSettingsCache()
    taskOutputRoot = path.join(
      getClaudeTempDir(),
      `wf-api-${path.basename(tmpHome)}`,
    )
  })

  afterEach(async () => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    resetSettingsCache()
    if (taskOutputRoot) {
      await fs.rm(taskOutputRoot, { recursive: true, force: true })
    }
    await fs.rm(tmpHome, { recursive: true, force: true })
  })

  it('lists the bundled workflow', async () => {
    const response = await call(`/api/workflows?cwd=${encodeURIComponent(projectDir)}`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      workflows: Array<{ name: string; source: string; phases?: unknown[] }>
    }
    const deepResearch = body.workflows.find(w => w.name === 'deep-research')
    expect(deepResearch?.source).toBe('built-in')
    expect(deepResearch?.phases?.length).toBeGreaterThan(0)
    // The list stays small: no script bodies.
    expect(body.workflows.every(w => !('script' in w) || w.script === undefined)).toBe(true)
  })

  it('returns the script on the detail endpoint', async () => {
    const response = await call(
      `/api/workflows/deep-research?cwd=${encodeURIComponent(projectDir)}`,
    )
    const body = (await response.json()) as { script?: string }
    expect(body.script).toContain('export const meta')
  })

  it('validates a script without running it', async () => {
    const ok = await (
      await call('/api/workflows/validate', {
        method: 'POST',
        body: { script: VALID_SCRIPT },
      })
    ).json()
    expect(ok).toMatchObject({ ok: true, name: 'my-audit' })

    const nondeterministic = await (
      await call('/api/workflows/validate', {
        method: 'POST',
        body: {
          script:
            "export const meta = { name: 'x', description: 'y' }\nconst t = Date.now()\nreturn t\n",
        },
      })
    ).json()
    expect(nondeterministic).toMatchObject({ ok: true })
    expect((nondeterministic as { warnings: string[] }).warnings[0]).toContain(
      'Date.now()',
    )

    const bad = await (
      await call('/api/workflows/validate', {
        method: 'POST',
        body: { script: 'const x = 1\n' },
      })
    ).json()
    expect(bad).toMatchObject({ ok: false })
    expect((bad as { error: string }).error).toContain('FIRST statement')
  })

  it('saves a workflow and then lists and deletes it', async () => {
    const saved = await (
      await call('/api/workflows/save', {
        method: 'POST',
        body: { script: VALID_SCRIPT, scope: 'project', cwd: projectDir },
      })
    ).json()
    expect(saved).toMatchObject({ ok: true, name: 'my-audit' })
    expect((saved as { filePath: string }).filePath).toBe(
      path.join(projectDir, '.claude', 'workflows', 'my-audit.js'),
    )

    const listed = (await (
      await call(`/api/workflows?cwd=${encodeURIComponent(projectDir)}`)
    ).json()) as { workflows: Array<{ name: string; source: string }> }
    expect(
      listed.workflows.find(w => w.name === 'my-audit')?.source,
    ).toBe('projectSettings')

    const deleted = await call(
      `/api/workflows/my-audit?scope=project&cwd=${encodeURIComponent(projectDir)}`,
      { method: 'DELETE' },
    )
    expect(deleted.status).toBe(200)
    const after = (await (
      await call(`/api/workflows?cwd=${encodeURIComponent(projectDir)}`)
    ).json()) as { workflows: Array<{ name: string }> }
    expect(after.workflows.find(w => w.name === 'my-audit')).toBeUndefined()
  })

  it('saves a completed script under a user-chosen name and makes it invocable', async () => {
    const sessionId = '99999999-aaaa-bbbb-cccc-dddddddddddd'
    const runId = 'wf_save-run-abc'
    const sessionDir = path.join(
      tmpHome,
      'claude',
      'projects',
      '-tmp-project',
      sessionId,
    )
    await fs.mkdir(path.join(sessionDir, 'workflows'), { recursive: true })
    await fs.writeFile(
      path.join(sessionDir, 'workflows', `my-audit.${runId}.js`),
      VALID_SCRIPT,
      'utf8',
    )
    const journal = new WorkflowJournal(
      path.join(sessionDir, 'subagents', 'workflows', runId, 'journal.jsonl'),
    )
    const completed = makeRuntimeHarness(runId, journal)
    completed.harness.phase('Scan')
    await completed.harness.agent('scan')
    await journal.flush()

    const detailResponse = await call(
      `/api/workflows/runs/${sessionId}/${runId}`,
    )
    expect(detailResponse.status).toBe(200)
    const detail = (await detailResponse.json()) as {
      script: string
      agents: Array<{ result: unknown }>
    }
    expect(detail.agents).toHaveLength(1)

    const saved = await (
      await call('/api/workflows/save', {
        method: 'POST',
        body: {
          script: detail.script,
          name: 'release-audit',
          scope: 'project',
          cwd: projectDir,
        },
      })
    ).json()
    expect(saved).toMatchObject({ ok: true, name: 'release-audit' })
    expect((saved as { filePath: string }).filePath).toBe(
      path.join(projectDir, '.claude', 'workflows', 'release-audit.js'),
    )

    const originalApiKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'test-key'
    const { clearCommandMemoizationCaches, getCommands } = await import(
      '../../commands.js'
    )
    try {
      // A new desktop session spawns a fresh CLI process. Clearing the module
      // memo here models that process boundary before command discovery.
      clearCommandMemoizationCaches()
      const command = (await getCommands(projectDir)).find(
        candidate => candidate.name === 'release-audit',
      )
      expect(command).toBeDefined()
      expect(command?.type).toBe('prompt')
      if (command?.type === 'prompt') {
        const context = makeToolUseContext([command])
        expect(await command.getPromptForCommand('src/routes', context)).toEqual([
          expect.objectContaining({
            type: 'text',
            text: expect.stringContaining('{ name: "release-audit" }'),
          }),
        ])
      }
    } finally {
      clearCommandMemoizationCaches()
      if (originalApiKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = originalApiKey
    }
  })

  it('rejects non-string names instead of saving under the script name', async () => {
    for (const name of [null, false, 0, ['audit'], { name: 'audit' }]) {
      const response = await call('/api/workflows/save', {
        method: 'POST',
        body: { script: VALID_SCRIPT, name },
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        error: 'BAD_REQUEST',
        message: '`name` must be a string',
      })
    }
    await expect(fs.stat(path.join(tmpHome, 'claude', 'workflows', 'my-audit.js')))
      .rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a name intercepted by the desktop command router', async () => {
    const response = await call('/api/workflows/save', {
      method: 'POST',
      body: {
        script: VALID_SCRIPT,
        name: 'save-workflow',
        scope: 'project',
        cwd: projectDir,
      },
    })

    expect(response.status).toBe(400)
    expect(await response.text()).toContain('reserved by the desktop')
  })

  it('rejects saving a script that does not compile', async () => {
    const response = await call('/api/workflows/save', {
      method: 'POST',
      body: {
        script:
          "export const meta = { name: 'broken', description: 'x' }\nconst a: string = 1\n",
        scope: 'user',
      },
    })
    expect(response.status).toBe(400)
  })

  it('reports a compile error on validate and refuses to save the script', async () => {
    // A second export parses as a module but cannot compile inside the workflow function.
    const script = "export const meta = { name: 'broken', description: 'x' }\nexport const extra = 1"
    const validate = await call('/api/workflows/validate', { method: 'POST', body: { script } })
    expect(validate.status).toBe(200)
    expect(await validate.json()).toEqual({ ok: false, error: expect.stringMatching(/^SyntaxError:/) })

    const save = await call('/api/workflows/save', { method: 'POST', body: { script } })
    expect(save.status).toBe(400)
    expect(await save.json()).toEqual({ error: 'BAD_REQUEST', message: expect.stringMatching(/^SyntaxError:/) })
    await expect(fs.stat(path.join(tmpHome, 'claude', 'workflows', 'broken.js')))
      .rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('uses the CLI project scope when saving from a nested worktree', async () => {
    const packageRoot = path.join(projectDir, 'packages', 'api')
    const nestedCwd = path.join(packageRoot, 'src', 'routes')
    const workflowsDir = path.join(packageRoot, '.claude', 'workflows')
    await fs.mkdir(nestedCwd, { recursive: true })
    await fs.mkdir(workflowsDir, { recursive: true })

    const response = await call('/api/workflows/save', {
      method: 'POST',
      body: {
        script: VALID_SCRIPT,
        name: 'nested-audit',
        scope: 'project',
        cwd: nestedCwd,
      },
    })
    expect(response.status).toBe(200)
    const saved = (await response.json()) as { filePath: string }
    expect(saved.filePath).toBe(path.join(workflowsDir, 'nested-audit.js'))
    expect(await fs.readFile(saved.filePath, 'utf8')).toContain(
      "name: 'nested-audit'",
    )

    const deleted = await call(
      `/api/workflows/nested-audit?scope=project&cwd=${encodeURIComponent(nestedCwd)}`,
      { method: 'DELETE' },
    )
    expect(deleted.status).toBe(200)
    await expect(fs.stat(saved.filePath)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('reconstructs a past run from its script and journal', async () => {
    const sessionId = '11111111-2222-3333-4444-555555555555'
    const sessionDir = path.join(
      tmpHome,
      'claude',
      'projects',
      '-tmp-project',
      sessionId,
    )
    await fs.mkdir(path.join(sessionDir, 'workflows'), { recursive: true })
    await fs.writeFile(
      path.join(sessionDir, 'workflows', 'my-audit.wf_abc12345-def.js'),
      VALID_SCRIPT,
      'utf8',
    )
    const journalDir = path.join(
      sessionDir,
      'subagents',
      'workflows',
      'wf_abc12345-def',
    )
    await fs.mkdir(journalDir, { recursive: true })
    await fs.writeFile(
      path.join(journalDir, 'journal.jsonl'),
      [
        JSON.stringify({ type: 'started', key: '|scan|null', agentId: 'a1' }),
        JSON.stringify({
          type: 'result',
          key: '|scan|null',
          agentId: 'a1',
          result: 'found nothing',
        }),
        'not json at all',
      ].join('\n'),
      'utf8',
    )

    const runs = (await (await call('/api/workflows/runs')).json()) as {
      runs: Array<{ runId: string; workflowName: string; completedAgents: number }>
    }
    expect(runs.runs).toHaveLength(1)
    expect(runs.runs[0]).toMatchObject({
      runId: 'wf_abc12345-def',
      workflowName: 'my-audit',
      completedAgents: 1,
    })

    const detail = (await (
      await call(`/api/workflows/runs/${sessionId}/wf_abc12345-def`)
    ).json()) as {
      script: string
      description?: string
      agents: Array<{ agentId: string; result: unknown; key: string }>
    }
    expect(detail.script).toBe(VALID_SCRIPT)
    expect(detail.description).toBe('Audit the routes')
    expect(detail.agents).toHaveLength(1)
    expect(detail.agents[0]?.result).toBe('found nothing')
    // The raw journal key chains every prior prompt — the API must not leak it.
    expect(detail.agents[0]?.key).not.toContain('scan')
  })

  const firstKey = '|private-first|{}'
  const secondKey = firstKey + '|private-second|{}'
  const summaryKey = secondKey + '|private-summary|{}'
  const start = (key: string, agentId: string) => ({ type: 'started', key, agentId })
  const finish = (key: string, agentId: string) => ({ type: 'result', key, agentId, result: agentId })
  const staleRound = [
    start(firstKey, 'A1'), start(secondKey, 'B1'), finish(secondKey, 'B1'),
    start(summaryKey, 'S1'), finish(summaryKey, 'S1'),
  ]
  const currentRound = [
    ...staleRound, start(firstKey, 'A2'), start(secondKey, 'B2'),
    finish(secondKey, 'B2'), finish(firstKey, 'A2'),
  ]
  async function writeHistory(run: string, entries: unknown[], session = 'journal-session') {
    const project = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    const dir = path.join(project, session)
    const scripts = path.join(dir, 'workflows')
    const workers = path.join(dir, 'subagents')
    const journal = path.join(workers, 'workflows', run, 'journal.jsonl')
    await fs.mkdir(scripts, { recursive: true })
    await fs.mkdir(path.dirname(journal), { recursive: true })
    await fs.writeFile(path.join(scripts, `audit.${run}.js`), VALID_SCRIPT)
    const bytes = entries.map(row => JSON.stringify(row)).join('\n') + '\n'
    await fs.writeFile(journal, bytes)
    return { session, workers, journal, bytes, transcript: path.join(project, session + '.jsonl') }
  }

  it.each(['before summary', 'during summary', 'stale receipt', 'current receipt'])(
    'uses only the current attempt in streamed workflow history: %s',
    async phase => {
      const run = 'wf_current'
      const rows = [...currentRound]
      if (phase !== 'before summary') rows.push(start(summaryKey, 'S2'))
      if (phase === 'current receipt') rows.push(finish(summaryKey, 'S2'))
      if (phase.endsWith('receipt')) rows.push(finish(summaryKey, 'S1'))
      const { session, workers, journal, bytes } = await writeHistory(run, rows)
      for (const [index, id] of ['A2', 'B2', 'S1'].entries()) {
        await fs.writeFile(path.join(workers, `agent-${id}.meta.json`), JSON.stringify({
          workflow: { runId: run, agentIndex: index + 1, phaseIndex: 0 },
        }))
      }
      const readFile = new Proxy(fs.readFile, {
        async apply(target, receiver: unknown, args: unknown[]) {
          if (args[0] === journal) throw new Error('journal must be streamed')
          return Reflect.apply(target, receiver, args)
        },
      })
      const reads = spyOn(fs, 'readFile').mockImplementation(readFile)
      try {
        const expected = phase === 'current receipt' ? ['A2', 'B2', 'S2'] : ['A2', 'B2']
        const list = await (await call('/api/workflows/runs')).json()
        const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
        const history = await (await call(`/api/workflows/session-runs/${session}`)).json()
        expect(list).toMatchObject({ runs: [{ completedAgents: expected.length }] })
        expect(detail.completedAgents).toBe(expected.length)
        expect(detail.agents.map((agent: { agentId: string }) => agent.agentId)).toEqual(expected)
        expect(detail.agents.map((agent: { result: unknown }) => agent.result)).toEqual(expected)
        expect(JSON.stringify([list, detail, history])).not.toContain('private-')
        expect(history.runs[0].agents.map((agent: { agentId: string }) => agent.agentId)).toEqual(['A2', 'B2'])
        expect(await workflowService.getAgentRunState(session, 'S1')).toBeNull()
      } finally {
        reads.mockRestore()
      }
      expect(await fs.readFile(journal, 'utf8')).toBe(bytes)
    },
  )

  it('orders a later reporting predecessor without losing the earlier completion', async () => {
    const run = 'wf_out-of-order'
    const { session } = await writeHistory(run, [
      start(secondKey, 'B1'), finish(secondKey, 'B1'),
      start(firstKey, 'A1'), finish(firstKey, 'A1'),
      start(summaryKey, 'S1'), finish(summaryKey, 'S1'),
    ])
    const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
    expect(detail.agents.map((entry: { agentId: string }) => entry.agentId)).toEqual(['A1', 'B1', 'S1'])
  })

  it('reads one ordered journal when a session is copied between project directories', async () => {
    const run = 'wf_copied-run'
    const { session, workers, journal } = await writeHistory(run, currentRound)
    const project = path.join(tmpHome, 'claude', 'projects', 'other-project')
    const copy = path.join(project, session)
    await fs.cp(path.dirname(workers), copy, { recursive: true })
    const script = path.join(path.dirname(workers), 'workflows', `audit.${run}.js`)
    await fs.utimes(script, 100, 100)
    const copied = path.join(copy, 'subagents', 'workflows', run, 'journal.jsonl')
    for (const phase of ['mirror', 'older copy', 'only copy']) {
      if (phase === 'older copy') {
        await fs.writeFile(journal, staleRound.map(row => JSON.stringify(row)).join('\n'))
      }
      if (phase === 'only copy') {
        await fs.copyFile(copied, journal)
        await fs.unlink(copied)
      }
      const list = await (await call('/api/workflows/runs')).json()
      const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
      expect(list.runs).toMatchObject([{ completedAgents: 2 }])
      expect(detail.agents.map((agent: { agentId: string }) => agent.agentId)).toEqual(['A2', 'B2'])
    }
  })

  it('keeps opaque legacy receipts while matching later starts by key and agent', async () => {
    const run = 'wf_legacy'
    const { session } = await writeHistory(run, [
      finish('old-key', 'before'), finish('separate-key', 'other'),
      start('old-key', 'current'), finish('old-key', 'before'),
    ])
    const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
    expect(detail.agents).toMatchObject([{ agentId: 'other', result: 'other' }])
    expect(detail.completedAgents).toBe(1)
  })

  it('preserves independent old receipts alongside a started opaque key', async () => {
    const run = 'wf_mixed-legacy'
    const { session } = await writeHistory(run, [
      finish('|opaque-1', 'first'), start('|opaque-2', 'pending'), finish(firstKey, 'second'),
    ])
    const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
    expect(detail.completedAgents).toBe(2)
    expect(detail.agents.map((agent: { agentId: string }) => agent.agentId).sort()).toEqual(['first', 'second'])
  })

  it('keeps a confirmed receipt after an empty marker without accepting a superseded attempt', async () => {
    const run = 'wf_marker'
    const { session, transcript, journal, bytes } = await writeHistory(run, [
      start(firstKey, 'old'), { type: 'result', key: firstKey, agentId: 'old' },
      start(firstKey, 'current'), { type: 'result', key: firstKey, agentId: 'current' },
      finish(firstKey, 'old'), { ...finish(firstKey, 'current'), result: null },
      finish(firstKey, 'current'),
    ])
    await fs.writeFile(transcript, '{"type":')
    const detail = await call(`/api/workflows/runs/${session}/${run}`)
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
      status: 'unknown', completedAgents: 1, agents: [{ agentId: 'current', result: null }],
    })
    expect((await call(`/api/workflows/session-runs/${session}`)).status).toBe(503)
    expect(await fs.readFile(journal, 'utf8')).toBe(bytes)
  })

  it('does not let an unpaired empty marker retire a later matching start', async () => {
    const run = 'wf_early-marker'
    const { session } = await writeHistory(run, [
      { type: 'result', key: firstKey, agentId: 'A' },
      start(firstKey, 'A'), finish(firstKey, 'A'),
      start(secondKey, 'B'), finish(secondKey, 'B'),
    ])
    const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
    expect(detail.agents).toMatchObject([{ agentId: 'A', result: 'A' }, { agentId: 'B', result: 'B' }])
  })

  it('ignores blank identities and weaker receipts without losing explicit falsy values', async () => {
    const run = 'wf_legacy-values'
    const { session, transcript } = await writeHistory(run, [
      { ...finish('one', 'A'), result: false }, finish('one', ''),
      { ...finish('two', 'B'), result: 0 }, { type: 'result', key: 'two', agentId: 'other' },
      { ...finish('three', 'C'), result: '' }, start('three', '  '),
      finish('', 'no-key'), finish('  ', 'blank-key'),
    ])
    await fs.writeFile(transcript, '{"type":')
    const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
    expect(detail).toMatchObject({
      status: 'unknown', completedAgents: 3,
      agents: [{ agentId: 'A', result: false }, { agentId: 'B', result: 0 }, { agentId: 'C', result: '' }],
    })
    expect(await (await call('/api/workflows/runs')).json()).toMatchObject({
      runs: [{ status: 'unknown', completedAgents: 3 }],
    })
  })

  it('keeps legacy marker counts and id-only member state without claiming a value', async () => {
    const run = 'wf_legacy-markers'
    const { session, transcript, workers } = await writeHistory(run, [
      { type: 'result', agentId: 'id-only' },
      start(firstKey, 'A'), { type: 'result', key: firstKey, agentId: 'A' },
      start(secondKey, 'B'), { type: 'result', key: secondKey, agentId: 'stale' },
      { type: 'result', key: 42, agentId: 'malformed' },
    ])
    for (const [agentIndex, id] of ['id-only', 'A', 'B', 'malformed'].entries()) {
      await fs.writeFile(path.join(workers, `agent-${id}.meta.json`), JSON.stringify({
        workflow: { runId: run, agentIndex: agentIndex + 1, phaseIndex: 0 },
      }))
    }
    const history = await (await call(`/api/workflows/session-runs/${session}`)).json()
    expect(history.runs[0].agents).toMatchObject([
      { agentId: 'id-only', state: 'done' }, { agentId: 'A', state: 'done' },
      { agentId: 'B', state: 'progress' }, { agentId: 'malformed', state: 'start' },
    ])
    await fs.writeFile(transcript, '{"type":')
    expect(await (await call('/api/workflows/runs')).json()).toMatchObject({
      runs: [{ status: 'unknown', completedAgents: 1 }],
    })
    expect((await call(`/api/workflows/runs/${session}/${run}`)).status).toBe(503)
  })

  it('preserves the display order of mixed old receipts when the last one has no value', async () => {
    const run = 'wf_legacy-order'
    const { session } = await writeHistory(run, [
      { type: 'result', key: 'first', agentId: 'A' },
      finish('second', 'B'), { type: 'result', key: 'second', agentId: 'stale' },
    ])
    const detail = await (await call(`/api/workflows/runs/${session}/${run}`)).json()
    expect(detail.agents).toMatchObject([{ agentId: 'A' }, { agentId: 'B', result: 'B' }])
    expect(detail.agents[0]).not.toHaveProperty('result')
  })

  it('uses the matching attempt when the superseded sidecar was touched later', async () => {
    const run = 'wf_sidecar-order'
    const { workers, session } = await writeHistory(run, currentRound)
    for (const [id, time] of [['A1', 200], ['A2', 100]] as const) {
      const file = path.join(workers, `agent-${id}.meta.json`)
      await fs.writeFile(file, JSON.stringify({ workflow: { runId: run, agentIndex: 1, phaseIndex: 0 } }))
      await fs.utimes(file, time, time)
    }
    const history = await (await call(`/api/workflows/session-runs/${session}`)).json()
    expect(history.runs[0].agents).toMatchObject([{ agentId: 'A2', state: 'done' }])
  })

  it('shows confirmed values for two runs through an unfinished transcript tail and refreshes after append', async () => {
    const runs = ['wf_left-run', 'wf_right-run']
    const first = await writeHistory(runs[0]!, [start(firstKey, 'A'), finish(firstKey, 'A')])
    const second = await writeHistory(runs[1]!, [finish('old-key', 'B')])
    const terminal = JSON.stringify({
      type: 'agentmates-task-notification',
      taskNotification: { taskId: 'task-left', workflowRunId: 'wf_left-run', status: 'completed' },
    })
    await fs.writeFile(first.transcript, '{}\n' + terminal.slice(0, -2))
    await fs.appendFile(first.journal, '{"type":')
    const details = () => Promise.all(runs.map(async run => {
      const response = await call(`/api/workflows/runs/${first.session}/${run}`)
      expect(response.status).toBe(200)
      return response.json()
    }))
    for (const phase of ['partial', 'cached', 'repaired']) {
      if (phase === 'repaired') await fs.appendFile(first.transcript, terminal.slice(-2) + '\n')
      const [left, right] = await details()
      expect(left).toMatchObject({
        status: phase === 'repaired' ? 'completed' : 'unknown',
        completedAgents: 1, agents: [{ agentId: 'A', result: 'A' }],
      })
      expect(right).toMatchObject({
        status: phase === 'repaired' ? 'running' : 'unknown',
        completedAgents: 1, agents: [{ agentId: 'B', result: 'B' }],
      })
      const list = await (await call('/api/workflows/runs')).json()
      expect(list.runs).toHaveLength(2)
      for (const item of list.runs) {
        expect(item.completedAgents).toBe(1)
        expect(item.status).toBe(item.runId === left.runId ? left.status : right.status)
      }
      const history = await call(`/api/workflows/session-runs/${first.session}`)
      expect(history.status).toBe(phase === 'repaired' ? 200 : 503)
      expect(await fs.readFile(first.journal, 'utf8')).toBe(first.bytes + '{"type":')
      expect(await fs.readFile(second.journal, 'utf8')).toBe(second.bytes)
    }
  })

  it('keeps strict detail checks for a damaged middle or an oversized record even with a valid journal', async () => {
    const run = 'wf_strict'
    const { session, transcript } = await writeHistory(run, [finish(firstKey, 'A')])
    const oversized = JSON.stringify({ body: 'x'.repeat(1024 * 1024) })
    for (const contents of ['{}\nbroken\n{}\n', oversized + '\n', oversized]) {
      await fs.writeFile(transcript, contents)
      expect((await call(`/api/workflows/runs/${session}/${run}`)).status).toBe(503)
      expect((await call(`/api/workflows/session-runs/${session}`)).status).toBe(503)
    }
  })

  it('keeps other workflow histories usable when one transcript is unfinished or damaged', async () => {
    const project = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    for (const session of ['healthy', 'partial']) {
      const scripts = path.join(project, session, 'workflows')
      await fs.mkdir(scripts, { recursive: true })
      await fs.writeFile(path.join(scripts, 'audit.wf_shared.js'), VALID_SCRIPT)
      await fs.writeFile(path.join(project, session + '.jsonl'), session === 'partial' ? '{"type":' : '{}\n')
    }
    const file = path.join(project, 'partial.jsonl')
    const journal = path.join(project, 'partial', 'subagents', 'workflows', 'wf_shared')
    await fs.mkdir(journal, { recursive: true })
    await fs.writeFile(path.join(journal, 'journal.jsonl'), JSON.stringify({ type: 'result', key: 'one', agentId: 'a1' }))
    const list = await call('/api/workflows/runs')
    expect(list.status).toBe(200)
    const { runs } = await list.json() as { runs: Array<{ sessionId: string; status: string }> }
    expect(runs).toHaveLength(2)
    expect(runs.find(run => run.sessionId === 'healthy')).toMatchObject({ status: 'running' })
    expect(runs.find(run => run.sessionId === 'partial')).toMatchObject({ status: 'unknown', completedAgents: 1 })
    expect((await call('/api/workflows/runs/partial/wf_shared')).status).toBe(503)

    const filtered = '/api/workflows/runs?sessionId=partial'
    await fs.appendFile(file, '"user"}\n')
    expect(await (await call(filtered)).json()).toMatchObject({ runs: [{ status: 'running' }] })
    await fs.appendFile(file, 'invalid\n')
    expect(await (await call(filtered)).json()).toMatchObject({ runs: [{ status: 'unknown' }] })
  })

  it('cancels a workflow listing without turning cancellation into unknown statuses', async () => {
    const { req, url, segments } = request('/api/workflows/runs')
    const cancelled = new Request(req, { signal: AbortSignal.abort() })
    expect((await handleWorkflowsApi(cancelled, url, segments)).status).toBe(499)
    const expired = new Request(req, { signal: AbortSignal.abort(new DOMException('expired', 'TimeoutError')) })
    expect((await handleWorkflowsApi(expired, url, segments)).status).toBe(504)
    expect((await call('/api/workflows/runs')).status).toBe(200)
  })

  it('closes a cancelled journal stream and allows a new listing', async () => {
    const { journal } = await writeHistory('wf_cancel-stream', [
      finish(firstKey, 'A'), { ...finish(secondKey, 'B'), result: 'x'.repeat(128 * 1024) },
    ])
    const controller = new AbortController()
    const open = streams.createReadStream
    let reader: streams.ReadStream | undefined
    const reads = spyOn(streams, 'createReadStream').mockImplementation((file, options) => {
      const stream = open(file, options)
      if (file === journal) {
        reader = stream
        stream.once('data', () => controller.abort())
      }
      return stream
    })
    try {
      const { req, url, segments } = request('/api/workflows/runs')
      const response = await handleWorkflowsApi(new Request(req, { signal: controller.signal }), url, segments)
      expect(response.status).toBe(499)
      expect(reader?.destroyed).toBe(true)
    } finally {
      reads.mockRestore()
    }
    expect(await (await call('/api/workflows/runs')).json()).toMatchObject({ runs: [{ completedAgents: 2 }] })
  })

  it('deduplicates renamed scripts before applying the history limit and returns the latest result per journal key', async () => {
    const session = 'history-renamed'
    const dir = path.join(tmpHome, 'claude', 'projects', '-tmp-project', session)
    const scripts = path.join(dir, 'workflows')
    const journal = path.join(dir, 'subagents', 'workflows', 'wf_renamed')
    await fs.mkdir(scripts, { recursive: true })
    await fs.mkdir(journal, { recursive: true })
    for (const [i, name] of ['other.wf_another.js', 'old.wf_renamed.js', 'new.wf_renamed.js'].entries()) {
      const file = path.join(scripts, name)
      await fs.writeFile(file, VALID_SCRIPT)
      await fs.utimes(file, 100 + i, 100 + i)
    }
    await fs.writeFile(path.join(journal, 'journal.jsonl'), [
      { type: 'result', key: 'first-key', agentId: 'stale', result: 'old' },
      { type: 'result', key: 'first-key', agentId: 'fresh', result: 'new' },
      { type: 'result', key: 'second-key', agentId: 'other', result: 'new' },
    ].map(row => JSON.stringify(row)).join('\n') + '\n{"type":')
    const list = await (await call('/api/workflows/runs?limit=2')).json()
    expect(list).toMatchObject({ runs: [
      { workflowName: 'new', runId: 'wf_renamed', completedAgents: 2 },
      { workflowName: 'other', runId: 'wf_another' },
    ] })
    const detail = await (await call('/api/workflows/runs/history-renamed/wf_renamed')).json()
    expect(detail).toMatchObject({ agents: [{ agentId: 'fresh', result: 'new' }, { agentId: 'other' }] })
    expect(JSON.stringify(detail)).not.toContain('first-key')
  })

  it('matches each tool result, accepts only the first terminal and respects same-time resume boundaries', async () => {
    const project = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    const session = 'workflow-multi'
    await fs.mkdir(project, { recursive: true })
    const timestamp = '2026-04-01T00:00:00Z'
    const start = (taskId: string, runId: string) => ({
      type: 'tool_result', tool_use_id: 'tool-' + taskId,
      content: JSON.stringify({ taskType: 'local_workflow', status: 'async_launched', taskId, runId }),
    })
    const launch = (...content: unknown[]) => ({ type: 'user', timestamp, message: { role: 'user', content } })
    const end = (taskId: string, workflowRunId: string, status: string, second: number) => ({
      type: 'echoflow-code-task-notification', timestamp: '2026-04-01T00:00:0' + second + 'Z',
      taskNotification: { toolUseId: 'tool-' + taskId, taskId, workflowRunId, status },
    })
    await fs.writeFile(path.join(project, session + '.jsonl'), [
      launch(start('a', 'wf_first01'), start('b', 'wf_second1'), start('old', 'wf_resume1')),
      launch(start('new', 'wf_resume1')),
      end('a', 'wf_other01', 'failed', 1),
      end('b', 'wf_second1', 'stopped', 1),
      end('b', 'wf_second1', 'completed', 2),
      end('old', 'wf_resume1', 'completed', 3),
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const data = await (await call('/api/workflows/session-runs/' + session)).json() as {
      runs: Array<{ runId: string; taskId: string; status: string }>
    }
    const byId = new Map(data.runs.map(run => [run.runId, run]))
    expect(byId.get('wf_first01')).toMatchObject({ status: 'running' })
    expect(byId.get('wf_second1')).toMatchObject({ status: 'stopped', endedAt: Date.parse('2026-04-01T00:00:01Z') })
    expect(byId.get('wf_resume1')).toMatchObject({ taskId: 'new', status: 'running' })
  })

  it('uses the resumed tool identity when a workflow reuses its task and timestamp', async () => {
    const session = 'workflow-reused-task'
    const project = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    const scripts = path.join(project, session, 'workflows')
    await fs.mkdir(scripts, { recursive: true })
    await fs.writeFile(path.join(scripts, 'again.wf_reused1.js'), VALID_SCRIPT)
    const timestamp = '2026-04-01T00:00:00Z'
    const file = path.join(project, session + '.jsonl')
    const start = (tool: string) => JSON.stringify({ type: 'user', timestamp, message: { role: 'user', content: [{
      type: 'tool_result', tool_use_id: tool, content: { status: 'async_launched', taskId: 'same', runId: 'wf_reused1' },
    }] } })
    const end = (toolUseId: string, status: string) => JSON.stringify({
      type: 'agentmates-task-notification', timestamp,
      taskNotification: { toolUseId, taskId: 'same', workflowRunId: 'wf_reused1', status },
    })
    await fs.writeFile(file, [start('old'), start('new'), end('old', 'failed'), ''].join('\n'))
    for (const status of ['running', 'completed']) {
      if (status === 'completed') await fs.appendFile(file, end('new', status) + '\n' + end('old', 'stopped') + '\n')
      for (const route of ['session-runs/' + session, 'runs?sessionId=' + session]) {
        expect(await (await call('/api/workflows/' + route)).json()).toMatchObject({ runs: [{ runId: 'wf_reused1', status }] })
      }
      expect(await (await call('/api/workflows/runs/' + session + '/wf_reused1')).json()).toMatchObject({ status })
    }
  })

  it('recovers queued XML receipts and deduplicates terminal progress before trimming', async () => {
    const project = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    const session = 'workflow-queue'
    const scripts = path.join(project, session, 'workflows')
    const output = path.join(taskOutputRoot!, session, 'tasks', 'task-q.output')
    await fs.mkdir(scripts, { recursive: true })
    await fs.mkdir(path.dirname(output), { recursive: true })
    await fs.writeFile(path.join(scripts, 'queue.wf_queued1.js'), VALID_SCRIPT)
    await fs.writeFile(path.join(scripts, 'sent.wf_queued2.js'), VALID_SCRIPT)
    const row = { type: 'workflow_agent', index: 2, label: 'waiting', state: 'progress' }
    await fs.writeFile(output, JSON.stringify({
      workflowRunId: 'wf_queued1',
      workflowProgress: [{ ...row, index: 1, state: 'done', cached: true }, ...Array(510).fill(row)],
    }))
    const xml = '<task-notification><task-id>task-q</task-id><tool-use-id>tool-q</tool-use-id>' +
      '<workflow-run-id>wf_queued1</workflow-run-id><owner-agent-id>owner</owner-agent-id>' +
      '<output-file>' + output + '</output-file><status>killed</status></task-notification>'
    await fs.writeFile(path.join(project, session + '.jsonl'), [
      { type: 'queue-operation', content: xml },
      { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification',
        prompt: xml.replace('wf_queued1', 'wf_queued2').replace('task-q', 'task-p').replace('killed', 'completed') } },
    ].map(value => JSON.stringify(value)).join('\n') + '\n')
    const data = await (await call('/api/workflows/session-runs/' + session)).json() as {
      runs: Array<{ runId: string; status: string }>
    }
    expect(data.runs.find(run => run.runId === 'wf_queued1')).toMatchObject({
      taskId: 'task-q', ownerAgentId: 'owner', status: 'stopped',
      progress: [{ index: 1, state: 'done', cached: true }, { index: 2, state: 'error', skipped: true }],
    })
    expect(data.runs.find(run => run.runId === 'wf_queued2')).toMatchObject({ taskId: 'task-p', status: 'completed' })
    const list = await (await call('/api/workflows/runs?sessionId=' + session)).json() as { runs: typeof data.runs }
    expect(list.runs.find(run => run.runId === 'wf_queued1')?.status).toBe('stopped')
  })

  it('keeps exact member outcomes and the run stop reason separate on cold recovery', async () => {
    const project = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    const session = 'workflow-outcomes'
    const runId = 'wf_outcomes'
    const subagents = path.join(project, session, 'subagents')
    const scripts = path.join(project, session, 'workflows')
    await fs.mkdir(scripts, { recursive: true })
    await fs.writeFile(path.join(scripts, 'review.wf_outcomes.js'), VALID_SCRIPT)
    const output = path.join(taskOutputRoot!, session, 'tasks', 'task-outcomes.output')
    await fs.mkdir(subagents, { recursive: true })
    await fs.mkdir(path.dirname(output), { recursive: true })
    for (const agentIndex of [1, 2, 3, 4]) {
      await fs.writeFile(path.join(subagents, `agent-member-${agentIndex}.meta.json`), JSON.stringify({
        workflow: { runId, agentIndex, name: 'review' },
      }))
    }
    const row = { type: 'workflow_agent', label: 'Review', state: 'error' }
    await fs.writeFile(output, JSON.stringify({
      workflowRunId: runId,
      workflowProgress: [
        { ...row, index: 1, agentId: 'member-1', state: 'done', cached: true },
        { ...row, index: 2, agentId: 'member-2', error: 'compile error' },
        { ...row, index: 2, agentId: 'member-2', state: 'progress' },
        { ...row, index: 3, agentId: 'member-3', error: 'skipped by user', skipped: true },
        { ...row, index: 4, agentId: 'different', error: 'other member' },
        { ...row, index: 5, state: 'progress', startedAt: 20 },
        { ...row, index: 5, state: 'start', queuedAt: 10 },
      ],
    }))
    await fs.writeFile(path.join(project, session + '.jsonl'), JSON.stringify({
      type: 'agentmates-task-notification',
      taskNotification: {
        taskId: 'task-outcomes', toolUseId: 'tool-outcomes', workflowRunId: runId, outputFile: output,
        status: 'stopped', summary: 'review stopped', timestamp: '2026-08-10T01:01:00.000Z',
      },
    }) + '\n')
    const data = await (await call('/api/workflows/session-runs/' + session)).json() as {
      runs: Awaited<ReturnType<typeof workflowService.reconstructSessionRuns>>
    }
    const run = data.runs[0]!
    expect(run).toMatchObject({ status: 'stopped', error: 'review stopped' })
    expect(run.progress).toMatchObject([
      { state: 'done', cached: true }, { state: 'error', error: 'compile error' },
      { skipped: true, error: 'skipped by user' }, { error: 'other member' },
      { state: 'error', skipped: true, startedAt: 20 },
    ])
    expect(run.agents).toMatchObject([
      { state: 'done' }, { state: 'error', error: 'compile error' },
      { state: 'error', skipped: true, error: 'skipped by user' },
      { state: 'error', skipped: true },
    ])
    expect(run.agents[3]).not.toHaveProperty('error')
  })

  it('restores root and agent-owned run status from persisted lifecycle transitions', async () => {
    const sessionId = '77777777-2222-3333-4444-555555555555'
    const configProjectDir = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    const sessionDir = path.join(configProjectDir, sessionId)
    const workflowsDir = path.join(sessionDir, 'workflows')
    const subagentsDir = path.join(sessionDir, 'subagents')
    await fs.mkdir(workflowsDir, { recursive: true })
    await fs.mkdir(subagentsDir, { recursive: true })

    const definitions = [
      { runId: 'wf_complete-123', taskId: 'task-complete', name: 'complete-run', agentId: 'worker-complete', ownerAgentId: undefined },
      { runId: 'wf_failed-123', taskId: 'task-failed', name: 'failed-run', agentId: 'worker-failed', ownerAgentId: 'owner-fragment-a' },
      { runId: 'wf_stopped-123', taskId: 'task-stopped', name: 'stopped-run', agentId: 'worker-stopped', ownerAgentId: 'owner-fragment-a' },
      { runId: 'wf_running-123', taskId: 'task-running', name: 'running-run', agentId: 'worker-running', ownerAgentId: undefined },
      { runId: 'wf_owner-running-123', taskId: 'task-failed', name: 'owner-running-run', agentId: 'worker-owner-running', ownerAgentId: 'owner-fragment-b' },
    ]
    for (const [index, definition] of definitions.entries()) {
      await fs.writeFile(
        path.join(workflowsDir, `${definition.name}.${definition.runId}.js`),
        VALID_SCRIPT,
        'utf8',
      )
      await fs.writeFile(
        path.join(subagentsDir, `agent-${definition.agentId}.meta.json`),
        JSON.stringify({
          agentType: 'general-purpose',
          workflow: {
            runId: definition.runId,
            name: definition.name,
            phaseIndex: 1,
            phaseTitle: 'Review',
            agentIndex: index + 1,
          },
        }),
        'utf8',
      )
      const journalDir = path.join(subagentsDir, 'workflows', definition.runId)
      await fs.mkdir(journalDir, { recursive: true })
      await fs.writeFile(
        path.join(journalDir, 'journal.jsonl'),
        `${JSON.stringify({ type: 'started', key: `key-${index}`, agentId: definition.agentId })}\n${
          definition.runId === 'wf_complete-123'
            ? `${JSON.stringify({ type: 'result', key: `key-${index}`, agentId: definition.agentId, result: 'ok' })}\n`
            : ''
        }`,
        'utf8',
      )
    }
    await fs.writeFile(
      path.join(subagentsDir, 'agent-worker-caught.meta.json'),
      JSON.stringify({
        agentType: 'general-purpose',
        workflow: {
          runId: definitions[0]!.runId,
          name: definitions[0]!.name,
          phaseIndex: 1,
          phaseTitle: 'Review',
          agentIndex: definitions.length + 1,
        },
      }),
      'utf8',
    )
    await fs.appendFile(
      path.join(subagentsDir, 'workflows', definitions[0]!.runId, 'journal.jsonl'),
      `${JSON.stringify({ type: 'started', key: 'key-caught', agentId: 'worker-caught' })}\n`,
      'utf8',
    )

    const launchEntry = (
      definition: typeof definitions[number],
      timestamp: string,
    ) => ({
      type: 'user',
      uuid: `launch-${definition.taskId}`,
      timestamp,
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: `tool-${definition.taskId}`,
          content: JSON.stringify({
            status: 'async_launched',
            taskId: definition.taskId,
            taskType: 'local_workflow',
            workflowName: definition.name,
            runId: definition.runId,
          }),
        }],
      },
    })
    const terminalEntry = (
      definition: typeof definitions[number],
      status: 'completed' | 'failed' | 'stopped',
      timestamp: string,
    ) => ({
      type: 'agentmates-task-notification',
      isMeta: true,
      timestamp,
      taskNotification: {
        taskId: definition.taskId,
        toolUseId: `tool-${definition.taskId}`,
        ...(definition.ownerAgentId ? { ownerAgentId: definition.ownerAgentId } : {}),
        status,
        summary: `${definition.name} ${status}`,
        timestamp,
      },
    })

    await fs.writeFile(
      path.join(configProjectDir, `${sessionId}.jsonl`),
      [
        launchEntry(definitions[0]!, '2026-01-01T00:00:01.000Z'),
        terminalEntry(definitions[0]!, 'completed', '2026-01-01T00:00:02.000Z'),
        launchEntry(definitions[3]!, '2026-01-01T00:00:07.000Z'),
        terminalEntry(definitions[1]!, 'failed', '2026-01-01T00:00:04.000Z'),
        terminalEntry(definitions[2]!, 'stopped', '2026-01-01T00:00:06.000Z'),
      ].map(entry => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    )
    await fs.writeFile(
      path.join(subagentsDir, 'agent-owner-fragment-a.jsonl'),
      [
        launchEntry(definitions[1]!, '2026-01-01T00:00:03.000Z'),
        launchEntry(definitions[2]!, '2026-01-01T00:00:05.000Z'),
      ].map(entry => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    )
    await fs.writeFile(
      path.join(subagentsDir, 'agent-owner-fragment-b.jsonl'),
      `${JSON.stringify(launchEntry(definitions[4]!, '2026-01-01T00:00:08.000Z'))}\n`,
      'utf8',
    )

    const response = await call(`/api/workflows/session-runs/${sessionId}`)
    expect(response.status).toBe(200)
    const body = await response.json() as {
      runs: Array<{
        runId: string
        taskId: string
        ownerAgentId?: string
        status: string
        agents: Array<{ agentId: string; state: string; skipped?: boolean }>
      }>
    }
    const byRunId = new Map(body.runs.map(run => [run.runId, run]))
    expect(byRunId.get('wf_complete-123')).toMatchObject({
      taskId: 'task-complete',
      status: 'completed',
    })
    expect(byRunId.get('wf_complete-123')?.agents).toContainEqual(expect.objectContaining({
      agentId: 'worker-complete',
      state: 'done',
    }))
    expect(byRunId.get('wf_complete-123')?.agents).toContainEqual(expect.objectContaining({
      agentId: 'worker-caught',
      state: 'done',
      skipped: true,
    }))
    expect(byRunId.get('wf_failed-123')).toMatchObject({
      taskId: 'task-failed',
      ownerAgentId: 'owner-fragment-a',
      status: 'failed',
      agents: [{ state: 'error' }],
    })
    expect(byRunId.get('wf_stopped-123')).toMatchObject({
      taskId: 'task-stopped',
      ownerAgentId: 'owner-fragment-a',
      status: 'stopped',
      agents: [{ state: 'error', skipped: true }],
    })
    expect(byRunId.get('wf_running-123')).toMatchObject({
      taskId: 'task-running',
      status: 'running',
      agents: [{ state: 'progress' }],
    })
    expect(byRunId.get('wf_owner-running-123')).toMatchObject({
      taskId: 'task-failed',
      ownerAgentId: 'owner-fragment-b',
      status: 'running',
      agents: [{ state: 'progress' }],
    })
  })

  it('keeps a failed transcript-only run that ended before its first agent', async () => {
    const sessionId = '88888888-2222-3333-4444-555555555555'
    const runId = 'wf_zero-agent-123'
    const taskId = 'task-zero-agent'
    const projectDir = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    await fs.mkdir(projectDir, { recursive: true })
    await fs.writeFile(
      path.join(projectDir, `${sessionId}.jsonl`),
      [
        {
          type: 'user',
          timestamp: '2026-01-01T00:00:01.000Z',
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'tool-zero-agent',
              content: JSON.stringify({
                status: 'async_launched',
                taskId,
                taskType: 'local_workflow',
                workflowName: 'zero-agent-run',
                runId,
              }),
            }],
          },
        },
        {
          type: 'agentmates-task-notification',
          isMeta: true,
          timestamp: '2026-01-01T00:00:02.000Z',
          taskNotification: {
            taskId,
            toolUseId: 'tool-zero-agent',
            status: 'failed',
            summary: 'validation failed before spawn',
            timestamp: '2026-01-01T00:00:02.000Z',
          },
        },
      ].map(entry => JSON.stringify(entry)).join('\n') + '\n',
      'utf8',
    )

    const response = await call(`/api/workflows/session-runs/${sessionId}`)
    expect(response.status).toBe(200)
    const body = await response.json() as {
      runs: Array<{
        runId: string
        taskId: string
        status: string
        error?: string
        agents: unknown[]
      }>
    }
    expect(body.runs).toEqual([expect.objectContaining({
      runId,
      taskId,
      status: 'failed',
      error: 'validation failed before spawn',
      agents: [],
    })])
  })

  it('bounds the canvas but still resolves an older agent from the detail route', async () => {
    const session = 'workflow-large'
    const dir = path.join(tmpHome, 'claude', 'projects', '-tmp-project', session)
    const agents = path.join(dir, 'subagents')
    await fs.mkdir(path.join(dir, 'workflows'), { recursive: true })
    await fs.mkdir(agents, { recursive: true })
    const runId = 'wf_large01'
    await fs.writeFile(path.join(dir, 'workflows', 'large.' + runId + '.js'), VALID_SCRIPT)
    for (let start = 0; start < 510; start += 30) {
      await Promise.all(Array.from({ length: 30 }, (_, i) => {
        const agentIndex = start + i + 1
        return fs.writeFile(path.join(agents, 'agent-worker' + agentIndex + '.meta.json'),
          JSON.stringify({ workflow: { runId, agentIndex, phaseIndex: 1 } }))
      }))
    }
    const data = await (await call('/api/workflows/session-runs/' + session)).json() as { runs: Array<{ agents: unknown[] }> }
    expect(data.runs[0]?.agents).toHaveLength(500)
    expect(await workflowService.getAgentRunState(session, 'worker1')).toMatchObject({
      agent: { agentId: 'worker1', state: 'start' }, run: { status: 'running' },
    })
  })

  it('uses the newest sidecar for an agent index after a resumed insertion', async () => {
    const sessionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
    const runId = 'wf_sidecar1-abc'
    const sessionDir = path.join(
      tmpHome,
      'claude',
      'projects',
      '-tmp-project',
      sessionId,
    )
    const workflowsDir = path.join(sessionDir, 'workflows')
    const subagentsDir = path.join(sessionDir, 'subagents')
    await fs.mkdir(workflowsDir, { recursive: true })
    await fs.mkdir(subagentsDir, { recursive: true })
    await fs.writeFile(
      path.join(workflowsDir, `my-audit.${runId}.js`),
      VALID_SCRIPT,
      'utf8',
    )
    const projectRoot = path.dirname(sessionDir)
    await fs.writeFile(path.join(projectRoot, `${sessionId}.jsonl`), '', 'utf8')

    // The latest attempt is authoritative even when its output is missing.
    // An older, readable output must not put the pre-resume shape back on top
    // of the newest sidecars.
    const oldTaskId = 'woldside1'
    const latestTaskId = 'wnewside1'
    const outputDir = path.join(taskOutputRoot!, sessionId, 'tasks')
    const oldOutput = path.join(outputDir, `${oldTaskId}.output`)
    await fs.mkdir(outputDir, { recursive: true })
    const staleJournal = new WorkflowJournal(
      path.join(sessionDir, 'subagents', 'workflows', runId, 'journal.jsonl'),
    )
    const stale = makeRuntimeHarness(runId, staleJournal)
    stale.harness.phase('Run')
    await stale.harness.agent('STALE')
    await staleJournal.flush()
    await writeRuntimeTaskOutput({
      taskId: oldTaskId,
      runId,
      outputFile: oldOutput,
      events: stale.events,
    })
    await sessionService.appendSessionTaskNotification(sessionId, {
      taskId: oldTaskId,
      toolUseId: 'tool-old-sidecar',
      workflowRunId: runId,
      status: 'stopped',
      outputFile: oldOutput,
      timestamp: '2026-08-10T01:00:00.000Z',
    })
    await fs.appendFile(
      path.join(projectRoot, `${sessionId}.jsonl`),
      `${JSON.stringify({
        type: 'user',
        uuid: 'launch-latest-sidecar',
        timestamp: '2026-08-10T01:01:00.000Z',
        message: {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'tool-new-sidecar',
            content: JSON.stringify({
              status: 'async_launched',
              taskId: latestTaskId,
              taskType: 'local_workflow',
              workflowName: 'my-audit',
              runId,
            }),
          }],
        },
      })}\n`,
      'utf8',
    )

    const writeSidecar = async (
      agentId: string,
      label: string,
      agentIndex: number,
      modifiedAt: Date,
    ) => {
      const filePath = path.join(subagentsDir, `agent-${agentId}.meta.json`)
      await fs.writeFile(
        filePath,
        JSON.stringify({
          description: label,
          workflow: {
            runId,
            name: 'my-audit',
            phaseIndex: 1,
            phaseTitle: 'Run',
            agentIndex,
          },
        }),
        'utf8',
      )
      await fs.utimes(filePath, modifiedAt, modifiedAt)
    }

    const oldTime = new Date('2026-08-10T01:00:00.000Z')
    const resumedTime = new Date('2026-08-10T01:01:00.000Z')
    await writeSidecar('00-old-a', 'A', 1, oldTime)
    await writeSidecar('00-old-b', 'B', 2, oldTime)
    await writeSidecar('00-old-c', 'C', 3, oldTime)
    await writeSidecar('00-old-d', 'D', 5, oldTime)
    await writeSidecar('zz-new-x', 'X', 2, resumedTime)
    await writeSidecar('zz-new-b', 'B', 3, resumedTime)
    await writeSidecar('zz-new-c', 'C', 4, resumedTime)

    const response = await call(`/api/workflows/session-runs/${sessionId}`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      runs: Array<{
        runId: string
        taskId: string
        status: string
        progress?: Array<{ type: string; label?: string }>
        agents: Array<{ agentId: string; label: string; agentIndex: number }>
      }>
    }
    expect(body.runs).toHaveLength(1)
    expect(body.runs[0]?.runId).toBe(runId)
    expect(body.runs[0]?.taskId).toBe(latestTaskId)
    expect(body.runs[0]?.status).toBe('running')
    expect(body.runs[0]?.progress).toBeUndefined()
    expect(
      body.runs[0]?.agents.map(agent => [
        agent.agentIndex,
        agent.label,
        agent.agentId,
      ]),
    ).toEqual([
      [1, 'A', '00-old-a'],
      [2, 'X', 'zz-new-x'],
      [3, 'B', 'zz-new-b'],
      [4, 'C', 'zz-new-c'],
    ])
  })

  it('reconstructs the latest resume snapshot with one cached prefix', async () => {
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const runId = 'wf_resume12-abc'
    const projectRoot = path.join(tmpHome, 'claude', 'projects', '-tmp-project')
    const sessionDir = path.join(projectRoot, sessionId)
    await fs.mkdir(path.join(sessionDir, 'workflows'), { recursive: true })
    await fs.writeFile(
      path.join(sessionDir, 'workflows', `my-audit.${runId}.js`),
      VALID_SCRIPT,
      'utf8',
    )
    // The task-notification transition appends to the parent session
    // transcript; run artifacts live in its sibling directory.
    await fs.writeFile(path.join(projectRoot, `${sessionId}.jsonl`), '', 'utf8')

    const oldTaskId = 'wold12345'
    const resumedTaskId = 'wnew12345'
    const outputDir = path.join(taskOutputRoot!, sessionId, 'tasks')
    await fs.mkdir(outputDir, { recursive: true })
    const oldOutput = path.join(outputDir, `${oldTaskId}.output`)
    const resumedOutput = path.join(outputDir, `${resumedTaskId}.output`)
    const journal = new WorkflowJournal(
      path.join(sessionDir, 'subagents', 'workflows', runId, 'journal.jsonl'),
    )
    const first = makeRuntimeHarness(runId, journal)
    first.harness.phase('Run')
    await first.harness.agent('A')
    await first.harness.agent('B')
    await first.harness.agent('C')
    await journal.flush()
    await writeRuntimeTaskOutput({
      taskId: oldTaskId,
      runId,
      outputFile: oldOutput,
      events: first.events,
    })

    const resumed = makeRuntimeHarness(runId, journal, await journal.load())
    resumed.harness.phase('Run')
    await resumed.harness.agent('A')
    await resumed.harness.agent('X')
    await resumed.harness.agent('B')
    await resumed.harness.agent('C')
    await journal.flush()
    await writeRuntimeTaskOutput({
      taskId: resumedTaskId,
      runId,
      outputFile: resumedOutput,
      events: resumed.events,
    })
    await sessionService.appendSessionTaskNotification(sessionId, {
      taskId: oldTaskId,
      toolUseId: 'tool-old',
      workflowRunId: runId,
      status: 'stopped',
      outputFile: oldOutput,
      timestamp: '2026-08-10T01:00:00.000Z',
    })
    await sessionService.appendSessionTaskNotification(sessionId, {
      taskId: resumedTaskId,
      toolUseId: 'tool-new',
      workflowRunId: runId,
      status: 'completed',
      outputFile: resumedOutput,
      timestamp: '2026-08-10T01:01:00.000Z',
    })

    const response = await call(`/api/workflows/session-runs/${sessionId}`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      runs: Array<{
        runId: string
        progress: Array<{ type: string; label?: string; cached?: boolean }>
      }>
    }
    expect(body.runs).toHaveLength(1)
    expect(body.runs[0]?.runId).toBe(runId)
    expect(body.runs[0]).toMatchObject({
      taskId: resumedTaskId,
      status: 'completed',
      endedAt: Date.parse('2026-08-10T01:01:00.000Z'),
    })
    const agents = body.runs[0]!.progress.filter(
      event => event.type === 'workflow_agent',
    )
    expect(agents.map(agent => agent.label)).toEqual(['A', 'X', 'B', 'C'])
    expect(agents.filter(agent => agent.cached).map(agent => agent.label)).toEqual(['A'])

    const originalFetch = globalThis.fetch
    try {
      setBaseUrl('http://workflow.test')
      globalThis.fetch = offlineFetch(async (input, init) => {
        const request = new Request(input, init)
        const url = new URL(request.url)
        return handleWorkflowsApi(
          request,
          url,
          url.pathname.split('/').filter(Boolean),
        )
      })
      useWorkflowStore.setState({ runs: {} })
      await useWorkflowStore.getState().hydrateSession(sessionId)
      await useWorkflowStore.getState().hydrateSession(sessionId)

      const hydratedRuns = runsForSession(
        useWorkflowStore.getState(),
        sessionId,
      )
      const activity = buildSessionActivityModel({
        sessionId,
        tasks: [],
        completedAndDismissed: false,
        backgroundTasks: [],
        agentNotifications: [],
        workflowRuns: hydratedRuns,
      })
      const hydratedAgents = activity.sections.workflow.rows.filter(
        row => !row.groupProgress,
      )
      expect(hydratedRuns).toHaveLength(1)
      expect(
        hydratedAgents.map(row => [row.label, row.cached === true]),
      ).toEqual([
        ['A', true],
        ['X', false],
        ['B', false],
        ['C', false],
      ])
    } finally {
      useWorkflowStore.setState({ runs: {} })
      globalThis.fetch = originalFetch
      setBaseUrl(getDefaultBaseUrl())
    }
  })

  it('404s an unknown run', async () => {
    const response = await call('/api/workflows/runs/nope/wf_000000-aaa')
    expect(response.status).toBe(404)
  })

  it('refuses to write through a symlinked target', async () => {
    const workflowsDir = path.join(tmpHome, 'claude', 'workflows')
    await fs.mkdir(workflowsDir, { recursive: true })
    const outside = path.join(tmpHome, 'outside.js')
    await fs.writeFile(outside, '// pre-existing\n', 'utf8')
    await fs.symlink(outside, path.join(workflowsDir, 'my-audit.js'))

    const response = await call('/api/workflows/save', {
      method: 'POST',
      body: { script: VALID_SCRIPT, scope: 'user' },
    })
    expect(response.status).toBe(400)
    expect(await fs.readFile(outside, 'utf8')).toBe('// pre-existing\n')
  })

  it('403s every route when workflows are disabled', async () => {
    await fs.mkdir(path.join(tmpHome, 'claude'), { recursive: true })
    await fs.writeFile(
      path.join(tmpHome, 'claude', 'settings.json'),
      JSON.stringify({ disableWorkflows: true }),
      'utf8',
    )
    resetSettingsCache()

    expect((await call('/api/workflows')).status).toBe(403)
    expect((await call('/api/workflows/runs')).status).toBe(403)
  })
})

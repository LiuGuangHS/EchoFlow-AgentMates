import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { getEventListeners } from 'node:events'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { createElement } from 'react'
import { createToolUseContext, loadToolCaller } from '../../../tests/fixtures/toolUseContext.js'
import {
  resetStateForTests,
  setIsInteractive,
  switchSession,
} from '../../bootstrap/state.js'
import { WorkflowDetailDialog } from '../../components/tasks/WorkflowDetailDialog.js'
import { getDefaultAppState, type AppState } from '../../state/AppStateStore.js'
import { isTerminalTaskStatus } from '../../Task.js'
import type { ToolUseContext } from '../../Tool.js'
import { asAgentId, asSessionId, type AgentId } from '../../types/ids.js'
import {
  getCommandQueue,
  resetCommandQueue,
} from '../../utils/messageQueueManager.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import { drainSdkEvents } from '../../utils/sdkEventQueue.js'
import { getTranscriptPath, resetProjectForTesting, writeAgentMetadata } from '../../utils/sessionStorage.js'
import { renderToString } from '../../utils/staticRender.js'
import { applyTaskOffsetsAndEvictions, generateTaskAttachments } from '../../utils/task/framework.js'
import {
  _clearOutputsForTest,
  _resetTaskOutputDirForTest,
  cleanupTaskOutput,
  getTaskOutputPath,
} from '../../utils/task/diskOutput.js'
import { createAgentId } from '../../utils/uuid.js'
import { WORKFLOW_PREVIEW_MAX_CHARS, WORKFLOW_PROGRESS_BATCH_MS } from '../../utils/workflows/constants.js'
import { WorkflowBudgetExceededError } from '../../utils/workflows/harness.js'
import {
  createRunJournal,
  WorkflowJournal,
  type WorkflowJournalSnapshot,
} from '../../utils/workflows/journal.js'
import {
  getUserWorkflowsDir,
  getWorkflowJournalPath,
  getWorkflowScriptPath,
  getWorkflowTranscriptDir,
} from '../../utils/workflows/paths.js'
import * as workflowAgents from '../../utils/workflows/runWorkflowAgent.js'
import { prepareWorkflowScript } from '../../utils/workflows/runtime.js'
import {
  isLocalWorkflowTask,
  killWorkflowTask,
  pauseWorkflowTask,
  skipWorkflowAgent,
  type LocalWorkflowTaskState,
} from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { launchWorkflow } from './launchWorkflow.js'
import { WorkflowTool } from './WorkflowTool.js'

const originalConfigDir = process.env.CLAUDE_CONFIG_DIR

describe('launchWorkflow lifecycle ownership', () => {
  let configDir = ''
  let launchedTaskIds = new Set<string>()

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-owner-'))
    launchedTaskIds = new Set()
    process.env.CLAUDE_CONFIG_DIR = configDir
    _resetTaskOutputDirForTest()
    resetProjectForTesting()
    resetStateForTests()
    resetCommandQueue()
    setIsInteractive(false)
    switchSession(asSessionId('workflow-owner-test'), path.join(configDir, 'project'))
    drainSdkEvents()
  })

  afterEach(async () => {
    await _clearOutputsForTest()
    await Promise.all([...launchedTaskIds].map(cleanupTaskOutput))
    _resetTaskOutputDirForTest()
    drainSdkEvents()
    resetCommandQueue()
    resetStateForTests()
    resetProjectForTesting()
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
    await fs.rm(configDir, { recursive: true, force: true })
  })

  function launch(options: {
    taskId: string
    scriptBody: string
    resumeFromRunId?: string
    ownerAgentId?: AgentId
    isolatedTaskView?: boolean
    isResume?: boolean
    messages?: ToolUseContext['messages']
  }): {
    published: Promise<LocalWorkflowTaskState>
    context: ToolUseContext
    setAppState: (updater: (state: AppState) => AppState) => void
  } {
    launchedTaskIds.add(options.taskId)
    const script = [
      "export const meta = { name: 'owner-test', description: 'Owner test' }",
      options.scriptBody,
    ].join('\n')
    const prepared = prepareWorkflowScript(script)
    if (prepared.ok === false) throw new Error(prepared.error)
    const base = createToolUseContext(getDefaultAppState(), {
      mainLoopModel: 'test-model',
      tools: [WorkflowTool],
    })
    const published = Promise.withResolvers<LocalWorkflowTaskState>()
    const setAppState = (updater: (current: AppState) => AppState): void => {
      base.setAppState(updater)
      const task = base.getAppState().tasks[options.taskId]
      if (isLocalWorkflowTask(task) && isTerminalTaskStatus(task.status) && task.notified) {
        published.resolve(task)
      }
    }
    const context: ToolUseContext = {
      ...base,
      agentId: options.ownerAgentId,
      messages: options.messages ?? [],
      toolUseId: 'workflow-leaf-tool',
      setAppState,
      getAppState: options.isolatedTaskView ? () => ({ ...base.getAppState(), tasks: {} }) : base.getAppState,
      setAppStateForTasks: options.isolatedTaskView ? setAppState : undefined,
    }

    const launched = launchWorkflow({
      taskId: options.taskId,
      workflowRunId: options.resumeFromRunId ?? `wf_${options.taskId}-owner`,
      script,
      scriptPath: path.join(configDir, `${options.taskId}.js`),
      meta: prepared.meta,
      vmScript: prepared.vmScript,
      toolUseContext: context,
      canUseTool: hasPermissionsToUseTool,
      toolUseId: 'workflow-leaf-tool',
      isResume: options.isResume ?? (options.resumeFromRunId !== undefined),
    })
    return {
      published: launched.then(() => published.promise),
      context,
      setAppState,
    }
  }

  test('the tool rejects concurrent and foreign resumes, then replaces its own paused attempt once', async () => {
    const owner = createAgentId('parent')
    const callTool = await loadToolCaller()
    const run = launch({ taskId: 'w-resume', ownerAgentId: owner, scriptBody: 'await new Promise(() => {})' })
    const script = "export const meta = { name: 'again', description: 'Again' }\nreturn 'resumed'"
    const resume = async (agentId: AgentId) => {
      const reply = await callTool(WorkflowTool, {
        script,
        resumeFromRunId: 'wf_w-resume-owner',
      }, { ...run.context, agentId })
      const { taskId, status, runId } = WorkflowTool.outputSchema.parse(reply.data)
      launchedTaskIds.add(taskId)
      expect(status).toBe('async_launched')
      expect(runId).toBe('wf_w-resume-owner')
      return taskId
    }
    await expect(resume(owner)).rejects.toThrow(/running/i)
    const prepared = prepareWorkflowScript(script)
    if (prepared.ok === false) throw new Error(prepared.error)
    const retry = (taskId: string) => launchWorkflow({
      taskId,
      workflowRunId: 'wf_w-resume-owner',
      script,
      meta: prepared.meta,
      vmScript: prepared.vmScript,
      toolUseContext: run.context,
      canUseTool: hasPermissionsToUseTool,
      toolUseId: 'workflow-retry',
      isResume: true,
    })
    const activePath = getTaskOutputPath('w-resume')
    const rejectedPath = getTaskOutputPath('w-declined')
    await expect(retry('w-resume')).rejects.toThrow(/already in use/i)
    await expect(retry('w-declined')).rejects.toThrow(/running/i)
    switchSession(asSessionId('after-rejected-resume'))
    try {
      expect(getTaskOutputPath('w-resume')).toBe(activePath)
      expect(getTaskOutputPath('w-declined')).not.toBe(rejectedPath)
    } finally {
      switchSession(asSessionId('workflow-owner-test'), path.join(configDir, 'project'))
    }
    expect(pauseWorkflowTask('w-resume', run.setAppState)).toBe(true)
    await expect(resume(createAgentId('other'))).rejects.toThrow(/owner/i)
    expect(run.context.getAppState().tasks['w-resume']?.status).toBe('paused')
    const previousPath = getTaskOutputPath('w-resume')
    const resumedId = await resume(owner)
    const deadline = Date.now() + 2000
    while (!run.context.getAppState().tasks[resumedId]?.notified && Date.now() < deadline) await Bun.sleep(5)
    expect(Object.keys(run.context.getAppState().tasks)).toEqual([resumedId])
    expect(run.context.getAppState().tasks[resumedId]?.status).toBe('completed')
    expect(drainSdkEvents().filter(e => e.subtype === 'task_notification')).toMatchObject([
      { task_id: resumedId, owner_agent_id: owner, workflow_run_id: 'wf_w-resume-owner' },
    ])
    const resumedPath = getTaskOutputPath(resumedId)
    switchSession(asSessionId('after-workflow'))
    try {
      expect(getTaskOutputPath(resumedId)).toBe(resumedPath)
      expect(getTaskOutputPath('w-resume')).not.toBe(previousPath)
    } finally {
      switchSession(asSessionId('workflow-owner-test'), path.join(configDir, 'project'))
    }
  })

  async function saveChildScript(body: string) {
    await fs.mkdir(getUserWorkflowsDir(), { recursive: true })
    await fs.writeFile(path.join(getUserWorkflowsDir(), 'child.js'), [
      "export const meta = { name: 'child', description: 'Saved child' }",
      body,
    ].join('\n'))
  }

  function saveChild(prompt: string) {
    return saveChildScript(`return await agent(${JSON.stringify(prompt)})`)
  }

  test('reports nested slot failures once in the root notification and keeps partial results', async () => {
    await saveChildScript(`
      log('parallel[9] failed: log only')
      return pipeline(['ok', 'bad'], item => {
        if (item === 'bad') throw new Error('stage failed')
        return parallel([() => item, () => null, () => { throw new Error('A & B </failures>') }])
      })
    `)
    const task = await launch({
      taskId: 'w-nested-slots',
      scriptBody: "return parallel([() => workflow('child'), () => { throw new Error('parent failed') }])",
    }).published
    expect(task.status).toBe('completed')
    expect(task.result).toEqual([[['ok', null, null], null], null])
    expect(task.agentCount).toBe(0)
    const queue = getCommandQueue()
    expect(queue).toHaveLength(1)
    expect(queue[0]?.mode).toBe('task-notification')
    expect(queue[0]?.agentId).toBeUndefined()
    const xml = String(queue[0]?.value)
    expect(xml).toContain('<status>completed</status>')
    expect(xml.match(/<\/?failures>/g)).toEqual(['<failures>', '</failures>'])
    const failures = xml.match(/<failures>\n([\s\S]*?)\n<\/failures>/)?.[1]
    expect(failures?.split('\n').sort()).toEqual([
      'parallel[1] failed: parent failed',
      'workflow(child): parallel[2] failed: A &amp; B &lt;/failures&gt;',
      'workflow(child): pipeline[1] failed: stage failed',
    ])
  })

  test('nested slot failures keep identical siblings and a child exception distinct', async () => {
    await saveChildScript(`
      const values = await parallel([() => { throw new Error('same') }])
      if (args) throw new Error('child stopped')
      return values
    `)
    const task = await launch({
      taskId: 'w-siblings',
      scriptBody: "return parallel([() => workflow('child', false), () => workflow('child', true)])",
    }).published
    expect(task).toMatchObject({ status: 'completed', result: [[null], null] })
    const xml = String(getCommandQueue()[0]?.value)
    expect(xml.match(/workflow\(child\): parallel\[0\] failed: same/g)).toHaveLength(2)
    expect(xml.match(/parallel\[1\] failed: workflow\(child\): child stopped/g)).toHaveLength(1)
  })

  test.each(['parent', 'child'])('nested slot failures survive a terminal %s exception', async origin => {
    await saveChildScript(`
      await parallel([() => { throw new Error('partial') }])
      if (args) return workflow('grandchild')
    `)
    const task = await launch({
      taskId: `w-terminal-${origin}`,
      scriptBody: `await workflow('child', ${origin === 'child'})\nthrow new Error('parent stopped')`,
    }).published
    expect(task.status).toBe('failed')
    expect(task.error).toBe(origin === 'child'
      ? 'workflow(child): workflow() is not available in this run'
      : 'parent stopped')
    expect(getCommandQueue()).toHaveLength(1)
    expect(getCommandQueue()[0]?.value).toContain(
      '<failures>\nworkflow(child): parallel[0] failed: partial\n</failures>',
    )
  })

  test('nested slot failures count budget drops but exclude a user skip and a fulfilled null', async () => {
    await saveChildScript("return parallel([() => agent('skip'), () => agent('budget'), () => null])")
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    using agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      if (params.prompt === 'budget') throw new WorkflowBudgetExceededError(1, 1)
      started.resolve()
      await release.promise
      return { agentId: 'skipped', value: 'late', tokens: 0, toolCalls: 0 }
    })
    const taskId = 'w-slot-skip'
    const run = launch({ taskId, scriptBody: "return workflow('child')" })
    await started.promise
    try {
      expect(skipWorkflowAgent(taskId, `wf_${taskId}-owner-1`, run.setAppState)).toBe(true)
    } finally {
      release.resolve()
    }
    const task = await run.published
    expect(task.result).toEqual([null, null, null])
    expect(task.workflowProgress).toContainEqual(expect.objectContaining({ skipped: true }))
    expect(agent).toHaveBeenCalledTimes(2)
    expect(getCommandQueue()[0]?.value).toContain(
      '<failures>\nworkflow(child): parallel: 1 slot dropped — token budget exceeded\n</failures>',
    )
  })

  test('nested slot failures share one preview while root failures and progress details stay complete', async () => {
    const detail = '😃'.repeat(WORKFLOW_PREVIEW_MAX_CHARS) + 'detail end'
    const root = 'r'.repeat(8193)
    await saveChildScript(`
      return parallel([() => { throw new Error('${detail}') }, () => { throw new Error('extra') }])
    `)
    const task = await launch({
      taskId: 'w-slot-preview',
      scriptBody: `
        await workflow('child')
        await workflow('child')
        return parallel([() => { throw new Error('${root} & </failures>') }])
      `,
    }).published
    expect(task.result).toEqual([null])
    expect(task.workflowProgress).toContainEqual({
      type: 'workflow_log', message: `parallel[0] failed: ${detail}`,
    })
    const xml = String(getCommandQueue()[0]?.value)
    const lines = xml.match(/<failures>\n([\s\S]*?)\n<\/failures>/)?.[1]?.split('\n') ?? []
    expect(lines).toHaveLength(3)
    expect(lines).toContain(`parallel[0] failed: ${root} &amp; &lt;/failures&gt;`)
    expect(lines).toContain(`… 3 omitted (${WORKFLOW_PREVIEW_MAX_CHARS}-character nested failure preview limit)`)
    const preview = lines.find(line => line.startsWith('workflow(child)'))
    expect(preview).toMatch(/^workflow\(child\): parallel\[0\] failed: (😃)+…$/u)
    expect(preview?.length).toBeLessThanOrEqual(WORKFLOW_PREVIEW_MAX_CHARS)
  })

  test.each(['return', 'kill'])('nested slot failures cannot arrive after parent %s', async stop => {
    await saveChildScript(`
      await parallel([() => { throw new Error('unfinished child') }])
      return agent('pending')
    `)
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    using agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      if (params.prompt === 'pending') {
        ready.resolve()
        await release.promise
        params.onAgentId('late')
        params.onProgress({ tokens: 99, toolCalls: 3 })
      } else {
        await ready.promise
      }
      return { agentId: params.prompt, value: params.prompt, tokens: 0, toolCalls: 0 }
    })
    const taskId = `w-unfinished-${stop}`
    const run = launch({
      taskId,
      scriptBody: [
        "void parallel([() => workflow('child')])",
        stop === 'return' ? "return agent('parent')" : 'return new Promise(() => {})',
      ].join('\n'),
    })
    try {
      await ready.promise
      if (stop === 'kill') expect(killWorkflowTask(taskId, run.setAppState)).toBe(true)
      const task = await run.published
      expect(task.status).toBe(stop === 'kill' ? 'killed' : 'completed')
      const queue = getCommandQueue()
      expect(queue).toHaveLength(1)
      expect(queue[0]?.value).not.toContain('<failures>')
      release.resolve()
      await Bun.sleep(0)
      expect(getCommandQueue()).toEqual(queue)
      expect(run.context.getAppState().tasks[taskId]).toBe(task)
      expect(task.totalTokens).toBe(0)
      expect(task.agentControllers).toBeUndefined()
      expect(agent).toHaveBeenCalledTimes(stop === 'kill' ? 1 : 2)
    } finally {
      release.resolve()
    }
  })

  const nestedScript = "return [await agent('same'), await workflow('child'), await agent('last')]"

  test('a resume returns each completed parent and child result once, even with identical prompts', async () => {
    await saveChild('same')
    using dispatch = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      const agentId = createAgentId()
      params.onAgentId(agentId)
      return { agentId, value: params.workflow?.name, tokens: 1, toolCalls: 0 }
    })
    const first = await launch({ taskId: 'w-original', scriptBody: nestedScript }).published
    expect(first.result).toEqual(['owner-test', 'child', 'owner-test'])
    expect(dispatch).toHaveBeenCalledTimes(3)
    const resume = { scriptBody: nestedScript, resumeFromRunId: first.workflowRunId }
    const resumed = await launch({ taskId: 'w-resumed', ...resume }).published
    expect(dispatch).toHaveBeenCalledTimes(3)
    expect(resumed.result).toEqual(first.result)
    expect(resumed.workflowProgress.filter(event => event.type === 'workflow_agent')
      .map(event => event.cached)).toEqual([true, true, true])

    const moved = await launch({
      taskId: 'w-moved', resumeFromRunId: first.workflowRunId,
      scriptBody: "return [await agent('same'), await agent('same')]",
    }).published
    expect(moved.status).toBe('failed')
    expect(moved.error).toMatch(/resume.*journal/i)
    expect(dispatch).toHaveBeenCalledTimes(3)

    await saveChild('edited')
    const edited = await launch({ taskId: 'w-edited', ...resume }).published
    expect(edited.status).toBe('completed')
    expect(dispatch.mock.calls.slice(3).map(([params]) => params.prompt)).toEqual(['edited', 'last'])
  })

  test('a pre-upgrade journal with separate parent and child chains resumes in start order', async () => {
    await saveChild('same')
    const resumeFromRunId = 'wf_before-upgrade'
    const journal = createRunJournal(resumeFromRunId)
    // The old child started its own chain at the same key as the parent.
    const rows = [
      { key: '|same|{}', agentId: createAgentId(), result: 'parent' },
      { key: '|same|{}', agentId: createAgentId(), result: 'child' },
      { key: '|same|{}|same|{}', agentId: createAgentId(), result: 'tail' },
    ]
    for (const [index, { key, agentId }] of rows.entries()) {
      await journal.append({ type: 'started', key, agentId })
      await writeAgentMetadata(agentId, {
        agentType: 'workflow-subagent',
        workflow: {
          runId: resumeFromRunId, name: index === 1 ? 'child' : 'owner-test',
          phaseIndex: 0, agentIndex: index + 1,
        },
      })
    }
    for (const row of rows.toReversed()) await journal.append({ type: 'result', ...row })
    using dispatch = spyOn(workflowAgents, 'runWorkflowAgent').mockRejectedValue(new Error('unexpected dispatch'))
    const resumed = await launch({
      taskId: 'w-legacy',
      scriptBody: "return [await agent('same'), await workflow('child'), await agent('same')]",
      resumeFromRunId,
      messages: originalLaunch(resumeFromRunId) as unknown as ToolUseContext['messages'],
    }).published
    expect(dispatch).not.toHaveBeenCalled()
    expect(resumed.result).toEqual(['parent', 'child', 'tail'])

    await saveChild('edited')
    const refused = await launch({
      taskId: 'w-legacy-edit',
      scriptBody: "await agent('same'); return parallel([() => workflow('child'), () => new Promise(() => {})])",
      resumeFromRunId,
    }).published
    expect(refused.status).toBe('failed')
    expect(refused.error).toMatch(/resume.*journal/i)
    expect(dispatch).not.toHaveBeenCalled()
  })

  test('a split journal cannot lend an unidentified last worker to the root', async () => {
    const runId = 'wf_partial-positions'
    const journal = createRunJournal(runId)
    for (const [index, name] of ['owner-test', 'child', undefined].entries()) {
      const agentId = createAgentId()
      const key = '|step ' + (index + 1) + '|{}'
      await journal.append({ type: 'started', key, agentId })
      await journal.append({ type: 'result', key, agentId, result: index })
      if (name) {
        await writeAgentMetadata(agentId, {
          agentType: 'workflow-subagent',
          workflow: { runId, name, phaseIndex: 0, agentIndex: index + 1 },
        })
      }
    }
    const before = await fs.readFile(journal.filePath, 'utf8')
    using dispatch = spyOn(workflowAgents, 'runWorkflowAgent').mockRejectedValue(new Error('unexpected dispatch'))
    const task = await launch({
      taskId: 'w-partial', resumeFromRunId: runId, scriptBody: "return agent('step 3')",
      messages: originalLaunch(runId) as unknown as ToolUseContext['messages'],
    }).published
    expect(task.status).toBe('failed')
    expect(task.error).toMatch(/resume.*journal/i)
    expect(task.workflowProgress).toEqual([])
    expect(dispatch).not.toHaveBeenCalled()
    expect(await fs.readFile(journal.filePath, 'utf8')).toBe(before)
  })

  test.each(['EISDIR', 'EACCES', 'EIO'])('a journal read failure (%s) blocks replay until explicit recovery', async code => {
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId('worker')
      return { agentId: 'worker', value: 'done', tokens: 1, toolCalls: 0 }
    })
    try {
      const ownerAgentId = code === 'EISDIR' ? undefined : asAgentId('parent')
      const run = launch({
        taskId: 'w-journal', ownerAgentId, scriptBody: "return await agent('once')",
      })
      const first = await run.published
      expect(first.status).toBe('completed')
      const runId = first.workflowRunId
      const journal = getWorkflowJournalPath(runId)
      const original = await fs.readFile(journal, 'utf8')
      expect(original.trim().split('\n').map(line => JSON.parse(line).type)).toEqual(['started', 'result'])
      const scriptPath = getWorkflowScriptPath(runId, first.workflowName!)
      await fs.mkdir(path.dirname(scriptPath), { recursive: true })
      await fs.writeFile(scriptPath, first.script)
      drainSdkEvents()
      resetCommandQueue()

      const saved = journal + '.saved'
      if (code === 'EISDIR') {
        await fs.rename(journal, saved)
        await fs.mkdir(journal)
      }
      const readFile = new Proxy(fs.readFile, {
        async apply(target, receiver: unknown, args: unknown[]) {
          if (args[0] === journal && code !== 'EISDIR') {
            throw Object.assign(new Error(code + ': fixture read failure'), { code })
          }
          return Reflect.apply(target, receiver, args)
        },
      })
      const read = spyOn(fs, 'readFile').mockImplementation(readFile)
      let failed: LocalWorkflowTaskState
      try {
        failed = await resumeRun(run, first, { script: first.script + '\n// attempted edit' })
      } finally {
        read.mockRestore()
        if (code === 'EISDIR') {
          await fs.rmdir(journal)
          await fs.rename(saved, journal)
        }
      }
      expect(agent).toHaveBeenCalledTimes(1)
      expect(failed.status).toBe('failed')
      expect(failed.error).toMatch(/read.*journal/i)
      expect(failed.error).toContain(code)
      expect(failed.agentCount).toBe(0)
      expect(failed.workflowProgress).toEqual([])
      expect(failed.abortController).toBeUndefined()
      expect(failed.agentControllers).toBeUndefined()
      expect(JSON.parse(await fs.readFile(failed.outputFile, 'utf8')).error).toBe(failed.error)
      expect(getCommandQueue()).toHaveLength(1)
      expect(getCommandQueue()[0]).toMatchObject({ agentId: ownerAgentId })
      expect(getCommandQueue()[0]?.value).toContain(failed.error!)
      // Root notifications reach the SDK when the queue is drained.
      expect(drainSdkEvents().map(event => event.subtype)).toEqual(
        ownerAgentId ? ['task_started', 'task_notification'] : ['task_started'],
      )
      expect(await fs.readFile(scriptPath, 'utf8')).toBe(first.script)
      expect(await fs.readFile(journal, 'utf8')).toBe(original)

      const recovered = await resumeRun(run, first, { scriptPath })
      expect(recovered).toMatchObject({ status: 'completed', result: 'done' })
      expect(recovered.workflowProgress).toMatchObject([{ type: 'workflow_agent', cached: true }])
      expect(agent).toHaveBeenCalledTimes(1)
    } finally {
      agent.mockRestore()
    }
  })

  async function resumeRun(
    run: ReturnType<typeof launch>,
    first: LocalWorkflowTaskState,
    input?: { script: string } | { scriptPath: string },
  ) {
    if (!input) await fs.writeFile(first.scriptPath!, first.script)
    const callTool = await loadToolCaller()
    const { data } = await callTool(
      WorkflowTool, { ...(input ?? { scriptPath: first.scriptPath! }), resumeFromRunId: first.workflowRunId },
      run.context,
    )
    const { taskId: id } = WorkflowTool.outputSchema.parse(data)
    launchedTaskIds.add(id)
    const current = () => run.context.getAppState().tasks[id] as LocalWorkflowTaskState
    const deadline = Date.now() + 2000
    while (!current().notified && Date.now() < deadline) await Bun.sleep(5)
    expect(current().notified).toBe(true)
    return current()
  }

  async function evict(run: ReturnType<typeof launch>) {
    const { updatedTaskOffsets, evictedTaskIds } = await generateTaskAttachments(run.context.getAppState())
    applyTaskOffsetsAndEvictions(run.setAppState, updatedTaskOffsets, evictedTaskIds)
    expect(Object.keys(run.context.getAppState().tasks)).toEqual([])
    drainSdkEvents()
    resetCommandQueue()
  }

  test.each([
    ['agent to agent', 'parent', 'other'],
    ['agent to root', 'parent', undefined],
    ['root to agent', undefined, 'other'],
  ] as const)('eviction retains the original workflow owner: %s', async (_, owner, other) => {
    const worker = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId('worker')
      return { agentId: 'worker', value: 'private', tokens: 1, toolCalls: 0 }
    })
    try {
      const run = launch({ taskId: 'w-evicted', ownerAgentId: owner ? asAgentId(owner) : undefined, scriptBody: "return agent('original')" })
      const first = await run.published
      const journal = getWorkflowJournalPath(first.workflowRunId)
      const before = await fs.readFile(journal, 'utf8')
      const saved = getWorkflowScriptPath(first.workflowRunId, first.workflowName!)
      await fs.mkdir(path.dirname(saved), { recursive: true })
      await fs.writeFile(saved, first.script)
      await evict(run)
      const foreign = {
        ...run,
        context: { ...run.context, agentId: other ? asAgentId(other) : undefined },
      }
      for (const script of [first.script, first.script.replace('original', 'edit')]) {
        await expect(resumeRun(foreign, first, { script })).rejects.toThrow(/owner/i)
      }
      expect(drainSdkEvents()).toEqual([])
      expect(getCommandQueue()).toEqual([])
      expect(Object.keys(run.context.getAppState().tasks)).toEqual([])
      expect(await fs.readFile(saved, 'utf8')).toBe(first.script)
      expect(await fs.readFile(journal, 'utf8')).toBe(before)
      const replay = await resumeRun(run, first, { scriptPath: saved })
      expect(replay.result).toBe('private')
      expect(replay.workflowProgress).toMatchObject([{ cached: true }])
      expect(worker).toHaveBeenCalledTimes(1)
    } finally {
      worker.mockRestore()
    }
  })

  test('eviction cannot turn a missing journal into a second execution', async () => {
    const worker = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId('worker')
      return { agentId: 'worker', value: 'done', tokens: 1, toolCalls: 0 }
    })
    try {
      const run = launch({ taskId: 'w-gone', scriptBody: "return agent('once')" })
      const first = await run.published
      await evict(run)
      const file = getWorkflowJournalPath(first.workflowRunId)
      await fs.rename(file, file + '.saved')
      const failed = await resumeRun(run, first)
      expect(failed.status).toBe('failed')
      expect(failed.error).toMatch(/journal/i)
      expect(failed.agentControllers).toBeUndefined()
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
      await fs.rename(file + '.saved', file)
      expect((await resumeRun(run, first)).result).toBe('done')
      expect(worker).toHaveBeenCalledTimes(1)
    } finally {
      worker.mockRestore()
    }
  })

  test('eviction does not authorize a truncated prefix to repeat its lost suffix', async () => {
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId(params.prompt)
      return { agentId: params.prompt, value: params.prompt, tokens: 1, toolCalls: 0 }
    })
    try {
      const run = launch({ taskId: 'w-short', scriptBody: "return [await agent('A'), await agent('B')]" })
      const first = await run.published
      await evict(run)
      const file = getWorkflowJournalPath(first.workflowRunId)
      const original = await fs.readFile(file, 'utf8')
      const prefix = original.split('\n').slice(0, 2).join('\n') + '\n'
      await fs.writeFile(file, prefix)
      const failed = await resumeRun(run, first)
      expect(failed.status).toBe('failed')
      expect(failed.error).toMatch(/journal/i)
      expect(await fs.readFile(file, 'utf8')).toBe(prefix)
      await fs.writeFile(file, original)
      expect((await resumeRun(run, first)).result).toEqual(['A', 'B'])
      expect(agent).toHaveBeenCalledTimes(2)
    } finally {
      agent.mockRestore()
    }
  })

  function originalLaunch(runId: string, input: Record<string, string> = { script: 'original' }) {
    const uuid = '01234567-1111-4111-8111-000000000001'
    const stamp = { sessionId: 'workflow-owner-test', isSidechain: false }
    const receipt = {
      status: 'async_launched' as const, taskType: 'local_workflow' as const,
      taskId: 'woriginal', runId, transcriptDir: getWorkflowTranscriptDir(runId),
    }
    return [
      { ...stamp, type: 'assistant', uuid, parentUuid: null,
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'launch', name: 'Workflow', input }] } },
      { ...stamp, type: 'user', uuid: '01234567-1111-4111-8111-000000000002',
        parentUuid: uuid, sourceToolAssistantUUID: uuid, toolUseResult: receipt,
        message: { role: 'user', content: [WorkflowTool.mapToolResultToToolResultBlockParam(receipt, 'launch')] } },
    ]
  }

  test.each([
    'same', 'foreign', 'root', 'root with receipt', 'conflicting root launch',
    'other step', 'missing step', 'no owner', 'no index',
  ])(
    'cold workflow owner is checked against the recorded workers: %s',
    async mode => {
      const run = launch({ taskId: 'w-context', scriptBody: 'return 1' })
      const first = await run.published
      await evict(run)
      const runId = 'wf_cold-workers'
      const journal = new WorkflowJournal(getWorkflowJournalPath(runId))
      const ids = [asAgentId('a0123456789abcdef'), asAgentId('a0123456789abcdee')]
      for (const [index, agentId] of ids.entries()) {
        const key = index === 0 ? '|A|{}' : '|A|{}|B|{}'
        await journal.append({ type: 'started', key, agentId })
        await journal.append({ type: 'result', key, agentId, result: index })
        if (mode === 'missing step' && index === 1) continue
        const workflow = { runId, name: 'owner-test', phaseIndex: 0, agentIndex: index + 1 }
        if (mode === 'no index' && index === 1) Reflect.deleteProperty(workflow, 'agentIndex')
        await writeAgentMetadata(agentId, {
          agentType: 'workflow-subagent',
          ownerAgentId: mode === 'no owner' ? undefined : mode === 'other step' && index === 1 ? 'other' : 'parent',
          workflow,
        })
      }
      const before = await fs.readFile(journal.filePath, 'utf8')
      const owner = mode.startsWith('root') ? undefined : asAgentId(mode === 'foreign' ? 'other' : 'parent')
      const target = { ...run, context: { ...run.context, agentId: owner } }
      if (mode === 'root with receipt') {
        target.context.messages = originalLaunch(runId) as unknown as ToolUseContext['messages']
      }
      if (mode === 'conflicting root launch') {
        await fs.writeFile(getTranscriptPath(), originalLaunch(runId).map(row => JSON.stringify(row)).join('\n') + '\n')
      }
      const script = first.script.replace('return 1', "return [await agent('A'), await agent('B')]")
      const replay = resumeRun(target, { ...first, workflowRunId: runId }, { script })
      if (mode === 'same') {
        const task = await replay
        expect(task.result).toEqual([0, 1])
        expect(task.workflowProgress).toMatchObject([{ cached: true }, { cached: true }])
      } else {
        await expect(replay).rejects.toThrow(/owner/i)
        expect(drainSdkEvents()).toEqual([])
        expect(getCommandQueue()).toEqual([])
        expect(Object.keys(run.context.getAppState().tasks)).toEqual([])
      }
      expect(await fs.readFile(journal.filePath, 'utf8')).toBe(before)
    },
  )

  test.each([
    'original', 'disk', 'missing', 'wrong session', 'resume only', 'copied',
    'wrong tool', 'sidechain', 'unpaired', 'missing tool id',
  ])(
    'legacy receipts require the original root workflow launch: %s',
    async source => {
      const run = launch({ taskId: 'w-context', scriptBody: 'return 1' })
      const first = await run.published
      await evict(run)
      const runId = 'wf_old-receipts'
      const journal = new WorkflowJournal(getWorkflowJournalPath(runId))
      await journal.append({ type: 'result', key: '|A|{}', agentId: 'legacy', result: 'old' })
      const before = await fs.readFile(journal.filePath, 'utf8')
      const messages = originalLaunch(runId, source === 'resume only' ? { resumeFromRunId: runId } : undefined)
      if (source === 'wrong session') messages[1]!.sessionId = 'another-session'
      if (source === 'wrong tool') Object.assign(messages[0]!.message.content[0]!, { name: 'Read' })
      if (source === 'sidechain') messages[0]!.isSidechain = true
      if (source === 'unpaired') messages[0]!.uuid = '01234567-1111-4111-8111-000000000003'
      if (source === 'missing tool id') {
        Reflect.deleteProperty(messages[0]!.message.content[0]!, 'id')
        Reflect.deleteProperty(messages[1]!.message.content[0]!, 'tool_use_id')
      }
      if (source === 'disk') await fs.writeFile(getTranscriptPath(), messages.map(row => JSON.stringify(row)).join('\n') + '\n')
      const context = {
        ...run.context, agentId: source === 'copied' ? asAgentId('child') : undefined,
        messages: (source === 'missing' || source === 'disk' ? [] : messages) as unknown as ToolUseContext['messages'],
      }
      const script = first.script.replace('return 1', "return agent('A')")
      const replay = resumeRun({ ...run, context }, { ...first, workflowRunId: runId }, { script })
      if (source === 'original' || source === 'disk') {
        const task = await replay
        expect(task.result).toBe('old')
        expect(task.workflowProgress).toMatchObject([{ cached: true }])
      } else {
        await expect(replay).rejects.toThrow(/owner/i)
        expect(Object.keys(run.context.getAppState().tasks)).toEqual([])
        expect(drainSdkEvents()).toEqual([])
        expect(getCommandQueue()).toEqual([])
      }
      expect(await fs.readFile(journal.filePath, 'utf8')).toBe(before)
    },
  )

  test('a verified result-only journal without a trailing newline can grow by one new step', async () => {
    const run = launch({ taskId: 'w-context', scriptBody: 'return 1' })
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId(params.prompt)
      return { agentId: params.prompt, value: params.prompt, tokens: 1, toolCalls: 0 }
    })
    try {
      const first = await run.published
      await evict(run)
      const runId = 'wf_legacy-suffix'
      const file = getWorkflowJournalPath(runId)
      await fs.mkdir(path.dirname(file), { recursive: true })
      const old = JSON.stringify({ type: 'result', key: '|A|{}', agentId: 'legacy', result: 'old' })
      await fs.writeFile(file, old)
      run.context.messages = originalLaunch(runId) as unknown as ToolUseContext['messages']
      const script = first.script.replace('return 1', "return [await agent('A'), await agent('B')]")
      const task = await resumeRun(run, { ...first, workflowRunId: runId }, { script })
      expect(task.result).toEqual(['old', 'B'])
      expect((await fs.readFile(file, 'utf8')).split('\n')).toEqual([
        old, expect.stringContaining('"started"'), expect.stringContaining('"result"'), '',
      ])
      await evict(run)
      expect((await resumeRun(run, task)).result).toEqual(['old', 'B'])
      expect(agent).toHaveBeenCalledTimes(1)
    } finally {
      agent.mockRestore()
    }
  })

  test.each(['cancel', 'switch', 'race'])('a pending cold resume cannot outlive its request: %s', async mode => {
    const run = launch({ taskId: 'w-context', scriptBody: 'return 1' })
    const first = await run.published
    await evict(run)
    const runId = 'wf_cold-pending'
    const journal = new WorkflowJournal(getWorkflowJournalPath(runId))
    await journal.append({ type: 'result', key: '|A|{}', agentId: 'legacy', result: 'old' })
    run.context.messages = originalLaunch(runId) as unknown as ToolUseContext['messages']
    const pending = Promise.withResolvers<void>()
    const loading = Promise.withResolvers<void>()
    const journalLoad = WorkflowJournal.prototype.load
    const load = spyOn(WorkflowJournal.prototype, 'load').mockImplementationOnce(async function (this: WorkflowJournal) {
      const snapshot = await journalLoad.call(this)
      loading.resolve()
      await pending.promise
      return snapshot
    })
    const script = first.script.replace('return 1', "return agent('A')")
    const resume = () => resumeRun(run, { ...first, workflowRunId: runId }, { script })
    const delayed = resume()
    try {
      await loading.promise
      if (mode === 'switch') switchSession(asSessionId('switched'), path.join(configDir, 'project'))
      if (mode === 'cancel') run.context.abortController.abort()
      if (mode === 'race') {
        expect((await resume()).result).toBe('old')
        await evict(run)
      }
      pending.resolve()
      await expect(delayed).rejects.toThrow(/session|abort|changed|running/i)
      expect(Object.keys(run.context.getAppState().tasks)).toEqual([])
      expect(drainSdkEvents()).toEqual([])
      expect(getCommandQueue()).toEqual([])
    } finally {
      pending.resolve()
      await delayed.catch(() => {})
      load.mockRestore()
    }
  })

  test('a known pause before the first agent may resume without a journal', async () => {
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId('first')
      return { agentId: 'first', value: 'done', tokens: 1, toolCalls: 0 }
    })
    try {
      const run = launch({ taskId: 'w-ready', scriptBody: 'await new Promise(() => {})' })
      expect(pauseWorkflowTask('w-ready', run.setAppState)).toBe(true)
      const first = run.context.getAppState().tasks['w-ready'] as LocalWorkflowTaskState
      await expect(fs.stat(getWorkflowJournalPath(first.workflowRunId))).rejects.toMatchObject({ code: 'ENOENT' })
      const script = first.script.replace('await new Promise(() => {})', "return agent('first')")
      const task = await resumeRun(run, first, { script })
      expect(task.result).toBe('done')
      expect(agent).toHaveBeenCalledTimes(1)
    } finally {
      agent.mockRestore()
    }
  })

  test('a resume after pause waits for the in-flight start record before dispatch', async () => {
    const writing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const appendFile = fs.appendFile.bind(fs)
    const journal = getWorkflowJournalPath('wf_w-pending-owner')
    const append = spyOn(fs, 'appendFile').mockImplementation(async (...args) => {
      if (args[0] === journal) {
        writing.resolve()
        await release.promise
      }
      return appendFile(...args)
    })
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId('pending')
      await release.promise
      return { agentId: 'pending', value: 'late', tokens: 1, toolCalls: 0 }
    })
    const load = spyOn(WorkflowJournal.prototype, 'load')
    try {
      const run = launch({ taskId: 'w-pending', scriptBody: "return agent('once')" })
      await writing.promise
      expect(pauseWorkflowTask('w-pending', run.setAppState)).toBe(true)
      const first = run.context.getAppState().tasks['w-pending'] as LocalWorkflowTaskState
      const resumed = resumeRun(run, first)
      const deadline = Date.now() + 2000
      while (!load.mock.calls.length && Date.now() < deadline) await Bun.sleep(5)
      expect(load).toHaveBeenCalledTimes(1)
      release.resolve()
      const settled = await resumed
      expect(agent).toHaveBeenCalledTimes(1)
      expect(settled.status).toBe('failed')
      expect(settled.error).toMatch(/resume.*journal/i)
      expect(settled.agentControllers).toBeUndefined()
      expect((await fs.readFile(journal, 'utf8')).trim().split('\n')).toHaveLength(1)
    } finally {
      release.resolve()
      load.mockRestore()
      agent.mockRestore()
      append.mockRestore()
    }
  })

  test.each(['skip', 'kill'])('a %s with a pending agent cannot replay work or overwrite the saved script', async action => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId(params.prompt)
      if (params.prompt === 'pending') {
        started.resolve()
        await release.promise
      }
      return { agentId: params.prompt, value: params.prompt, tokens: 1, toolCalls: 0 }
    })
    try {
      const taskId = 'w-' + action
      const run = launch({ taskId, scriptBody: "return [await agent('done'), await agent('pending')]" })
      await started.promise
      if (action === 'skip') {
        expect(skipWorkflowAgent(taskId, `wf_${taskId}-owner-2`, run.setAppState)).toBe(true)
      } else {
        expect(killWorkflowTask(taskId, run.setAppState)).toBe(true)
      }
      release.resolve()
      const first = await run.published
      if (action === 'skip') {
        expect(first.result).toEqual(['done', null])
        expect(first.workflowProgress).toContainEqual(expect.objectContaining({ skipped: true }))
      } else {
        expect(first.status).toBe('killed')
      }
      const savedPath = getWorkflowScriptPath(first.workflowRunId, first.workflowName!)
      await fs.mkdir(path.dirname(savedPath), { recursive: true })
      await fs.writeFile(savedPath, first.script)
      resetCommandQueue()
      const resumed = await resumeRun(run, first, { script: first.script + '\n// attempted edit' })
      expect(agent).toHaveBeenCalledTimes(2)
      expect(resumed.status).toBe('failed')
      expect(resumed.error).toMatch(/resume.*journal/i)
      expect(resumed.agentControllers).toBeUndefined()
      expect(getCommandQueue()).toHaveLength(1)
      expect(await fs.readFile(savedPath, 'utf8')).toBe(first.script)
    } finally {
      release.resolve()
      agent.mockRestore()
    }
  })

  test('an accepted inline edit persists the verified script and only runs a new suffix once', async () => {
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      params.onAgentId(params.prompt)
      return { agentId: params.prompt, value: params.prompt, tokens: 1, toolCalls: 0 }
    })
    try {
      const run = launch({ taskId: 'w-edits', scriptBody: "return [await agent('first')]" })
      const first = await run.published
      const script = first.script.replace("agent('first')", "agent('first'), await agent('next')")
      const edited = await resumeRun(run, first, { script })
      expect(edited.result).toEqual(['first', 'next'])
      expect(await fs.readFile(edited.scriptPath!, 'utf8')).toBe(script)
      const postprocess = script + '.reverse()'
      const replay = await resumeRun(run, edited, { script: postprocess })
      expect(replay.result).toEqual(['next', 'first'])
      expect(await fs.readFile(replay.scriptPath!, 'utf8')).toBe(postprocess)
      expect(agent).toHaveBeenCalledTimes(2)
    } finally {
      agent.mockRestore()
    }
  })

  test.each(['matching', 'legacy', 'child', 'foreign run'])('a cold resume checks the replacement root metadata: %s', async source => {
    const runId = 'wf_w-cold-owner'
    const agentId = asAgentId('a0123456789abcdef')
    const journal = new WorkflowJournal(getWorkflowJournalPath(runId))
    await journal.append({ type: 'started', key: '|original|{}', agentId: 'first' })
    await journal.append({ type: 'result', key: '|original|{}', agentId: 'first', result: 'old' })
    await journal.append({ type: 'started', key: '|replacement|{}', agentId })
    await journal.append({ type: 'result', key: '|replacement|{}', agentId, result: 'saved' })
    if (source !== 'legacy') {
      await writeAgentMetadata(agentId, {
        agentType: 'workflow-subagent',
        workflow: {
          runId: source === 'foreign run' ? 'wf_other-run' : runId,
          name: 'owner-test',
          phaseIndex: 0,
          agentIndex: source === 'child' ? 2 : 1,
        },
      })
    }
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockRejectedValue(new Error('unexpected dispatch'))
    try {
      const run = launch({
        taskId: 'w-cold', scriptBody: "return agent('replacement')", isResume: true,
        messages: originalLaunch(runId) as unknown as ToolUseContext['messages'],
      })
      if (source === 'foreign run') {
        await expect(run.published).rejects.toThrow(/resume.*journal.*another run/i)
        expect(run.context.getAppState().tasks).toEqual({})
        expect(drainSdkEvents()).toEqual([])
        expect(agent).not.toHaveBeenCalled()
        return
      }
      const task = await run.published
      expect(agent).not.toHaveBeenCalled()
      if (source === 'matching' || source === 'legacy') {
        expect(task.result).toBe('saved')
      } else {
        expect(task.status).toBe('failed')
        expect(task.error).toMatch(/resume.*journal/i)
        expect(task.workflowProgress).toEqual([])
      }
    } finally {
      agent.mockRestore()
    }
  })

  test.each(['same', 'different'])('a resume cannot claim or rerun an unscoped nested agent with a %s prompt', async prompt => {
    const childPath = path.join(configDir, 'child.js')
    await fs.writeFile(childPath, [
      "export const meta = { name: 'owner-test', description: 'Nested' }",
      "return agent(" + JSON.stringify(prompt) + ")",
    ].join('\n'))
    const calls: string[] = []
    const agent = spyOn(workflowAgents, 'runWorkflowAgent').mockImplementation(async params => {
      calls.push(params.prompt)
      const agentId = 'worker-' + calls.length
      params.onAgentId(agentId)
      return { agentId, value: agentId, tokens: 1, toolCalls: 0 }
    })
    try {
      const run = launch({
        taskId: 'w-nested',
        scriptBody: [
          "const own = await agent('same')",
          "return [own, await workflow({scriptPath: " + JSON.stringify(childPath) + "})]",
        ].join('\n'),
      })
      const first = await run.published
      expect(first.result).toEqual(['worker-1', 'worker-2'])
      const journal = getWorkflowJournalPath(first.workflowRunId)
      const before = await fs.readFile(journal, 'utf8')
      resetCommandQueue()
      const settled = await resumeRun(run, first)
      expect(calls).toEqual(['same', prompt])
      expect(settled.status).toBe('failed')
      expect(settled.error).toMatch(/resume.*journal/i)
      expect(settled.workflowProgress).not.toContainEqual(expect.objectContaining({ agentId: 'worker-2' }))
      expect(settled.agentControllers).toBeUndefined()
      expect(getCommandQueue()).toHaveLength(1)
      expect(await fs.readFile(journal, 'utf8')).toBe(before)
    } finally {
      agent.mockRestore()
    }
  })

  test('a late journal read error cannot replace a stop or publish a second terminal', async () => {
    const original = launch({ taskId: 'w-read-stop', ownerAgentId: asAgentId('parent'), scriptBody: 'return 1' })
    await original.published
    await evict(original)
    const pending = Promise.withResolvers<WorkflowJournalSnapshot>()
    const load = spyOn(WorkflowJournal.prototype, 'load').mockReturnValueOnce(pending.promise)
    try {
      const run = launch({
        taskId: 'w-read-stop', ownerAgentId: asAgentId('parent'), isResume: true, scriptBody: "phase('late')",
      })
      const task = run.context.getAppState().tasks['w-read-stop'] as LocalWorkflowTaskState
      const signal = task.abortController!.signal
      expect(load).toHaveBeenCalledTimes(1)
      expect(killWorkflowTask(task.id, run.setAppState)).toBe(true)
      pending.reject(new Error('EIO'))
      await run.published
      await Bun.sleep(0)
      expect(run.context.getAppState().tasks[task.id]?.status).toBe('killed')
      expect(signal.aborted).toBe(true)
      expect(getEventListeners(signal, 'abort')).toHaveLength(0)
      expect(getCommandQueue()).toHaveLength(1)
      expect(drainSdkEvents().map(event => event.subtype)).toEqual(['task_started', 'task_notification'])
    } finally {
      pending.resolve({ results: new Map(), started: new Map() })
      load.mockRestore()
    }
  })

  test('a hard stop synchronously cancels the pending panel batch and any VM timers', async () => {
    const timers = spyOn(globalThis, 'setTimeout')
    const cleared = spyOn(globalThis, 'clearTimeout')
    try {
      const run = launch({
        taskId: 'w-timer', ownerAgentId: createAgentId('parent'),
        scriptBody: "phase('first')\nawait new Promise(resolve => setTimeout(resolve, 4501))\nphase('late')",
      })
      const scheduled = timers.mock.calls.flatMap((args, i) =>
        args[1] === 4501 || args[1] === WORKFLOW_PROGRESS_BATCH_MS ? [timers.mock.results[i]?.value] : [])
      expect(scheduled).toHaveLength(2)
      expect(killWorkflowTask('w-timer', run.setAppState)).toBe(true)
      for (const timer of scheduled) expect(cleared.mock.calls.some(args => args[0] === timer)).toBe(true)
      await run.published
      await Bun.sleep(WORKFLOW_PROGRESS_BATCH_MS * 2)
      expect(drainSdkEvents().map(e => e.subtype)).toEqual(['task_started', 'task_notification'])
      expect(getCommandQueue()).toHaveLength(1)
    } finally {
      timers.mockRestore()
      cleared.mockRestore()
    }
  })

  test('settles through the task writer even when a nested context has an isolated view', async () => {
    const run = launch({ taskId: 'w-isolated', ownerAgentId: createAgentId('worker'), isolatedTaskView: true,
      scriptBody: "phase('started')\nreturn 'done'" })
    const task = await Promise.race([run.published, Bun.sleep(500).then(() => undefined)])
    expect(task?.status).toBe('completed')
    expect(drainSdkEvents().map(e => e.subtype)).toEqual(['task_started', 'task_progress', 'task_notification'])
  })

  test('a completed workflow shows its recorded duration when opened later', async () => {
    const run = launch({ taskId: 'w-elapsed', scriptBody: "return 'done'" })
    const completed = await run.published
    const workflow = { ...completed, startTime: 1000, endTime: 84000 }
    const text = await renderToString(createElement(WorkflowDetailDialog, { workflow, onDone() {} }), 100)
    expect(text).toContain('1m 23s')
    expect(text).not.toContain('NaN')
  })

  test('throwing an empty string still produces a single failure receipt', async () => {
    const run = launch({ taskId: 'w-empty-failure', scriptBody: "throw ''" })
    expect((await run.published).status).toBe('failed')
    expect(getCommandQueue()).toHaveLength(1)
  })

  test('keeps a nested workflow owned from start through progress and completion', async () => {
    const owner = createAgentId('parent')
    const run = launch({
      taskId: 'w-owned-complete',
      ownerAgentId: owner,
      scriptBody: "phase('Scan')\nreturn 'done'",
    })
    expect((await run.published).status).toBe('completed')

    const lifecycle = drainSdkEvents().filter(event => (
      'task_id' in event && event.task_id === 'w-owned-complete'
    ))
    expect(lifecycle.map(event => event.subtype)).toEqual([
      'task_started',
      'task_progress',
      'task_notification',
    ])
    expect(lifecycle.every(event => (
      'owner_agent_id' in event && event.owner_agent_id === owner
    ))).toBe(true)
    expect(lifecycle.at(-1)).toMatchObject({ workflow_run_id: 'wf_w-owned-complete-owner' })
    expect(getCommandQueue()[0]?.agentId).toBe(owner)
  })

  test('keeps nested failure and kill terminal bookends owned', async () => {
    const owner = createAgentId('parent')
    const failed = launch({
      taskId: 'w-owned-failed',
      ownerAgentId: owner,
      scriptBody: "throw new Error('workflow exploded')",
    })
    expect((await failed.published).status).toBe('failed')

    const killed = launch({
      taskId: 'w-owned-killed',
      ownerAgentId: owner,
      scriptBody: "return 'too late'",
    })
    expect(killWorkflowTask('w-owned-killed', killed.setAppState)).toBe(true)
    expect((await killed.published).status).toBe('killed')

    const terminals = drainSdkEvents().filter(event => (
      event.subtype === 'task_notification' &&
      'task_id' in event &&
      (event.task_id === 'w-owned-failed' || event.task_id === 'w-owned-killed')
    ))
    expect(terminals).toEqual([
      expect.objectContaining({
        task_id: 'w-owned-failed',
        status: 'failed',
        owner_agent_id: owner,
      }),
      expect.objectContaining({
        task_id: 'w-owned-killed',
        status: 'stopped',
        owner_agent_id: owner,
      }),
    ])
    expect(getCommandQueue().map(command => command.agentId)).toEqual([owner, owner])
  })

  test('leaves a root workflow on the legacy root notification path', async () => {
    const run = launch({
      taskId: 'w-root-complete',
      scriptBody: "phase('Root')\nreturn 'done'",
    })
    expect((await run.published).status).toBe('completed')

    const lifecycle = drainSdkEvents().filter(event => (
      'task_id' in event && event.task_id === 'w-root-complete'
    ))
    expect(lifecycle.map(event => event.subtype)).toEqual([
      'task_started',
      'task_progress',
    ])
    expect(lifecycle.every(event => !('owner_agent_id' in event))).toBe(true)
    expect(getCommandQueue()[0]?.agentId).toBeUndefined()
  })
})

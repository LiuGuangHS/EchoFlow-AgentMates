import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServerTestSandbox } from '../../../scripts/pr/test-environment.js'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import {
  getCwdState,
  getOriginalCwd,
  setCwdState,
  setOriginalCwd,
} from '../../bootstrap/state.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import * as agents from '../../tools/AgentTool/runAgent.js'
import { resetGitFileWatcher } from '../git/gitFilesystem.js'
import { hasPermissionsToUseTool } from '../permissions/permissions.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import { createWorkflowSharedCounters } from './harness.js'
import {
  runWorkflowAgent,
  type WorkflowAgentRunParams,
  type WorkflowAgentRunResult,
} from './runWorkflowAgent.js'
import { executeWorkflowScript, prepareWorkflowScript } from './runtime.js'
import type { WorkflowAgentEvent, WorkflowProgressEvent } from './types.js'

const SCRIPT = [
  "export const meta = { name: 'iso', description: 'isolation probe' }",
  "await agent('first', { isolation: 'worktree' })",
  "await agent('second', { isolation: 'worktree' })",
  "return 'done'",
].join('\n')

let tempDir = ''
let savedWorkingDirectory: string
let savedCwdState: string
let savedOriginalCwd: string
let savedConfigDir: string | undefined

function runGit(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(['git', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr))
  }
}

/** A repo with a local bare origin, so worktree creation never hits a network. */
function createRepo(): string {
  const repoDir = join(tempDir, 'repo')
  const originDir = join(tempDir, 'origin.git')
  mkdirSync(repoDir, { recursive: true })
  runGit(repoDir, ['init', '-b', 'main'])
  runGit(repoDir, ['config', 'user.email', 'workflow-test@example.com'])
  runGit(repoDir, ['config', 'user.name', 'Workflow Test'])
  writeFileSync(join(repoDir, 'README.md'), '# workflow isolation test\n')
  runGit(repoDir, ['add', '.'])
  runGit(repoDir, ['commit', '-m', 'initial'])
  runGit(tempDir, ['init', '--bare', originDir])
  runGit(originDir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  runGit(repoDir, ['remote', 'add', 'origin', originDir])
  runGit(repoDir, ['push', '-u', 'origin', 'main'])
  return repoDir
}

function createPlainDir(): string {
  const plainDir = join(tempDir, 'stock')
  mkdirSync(plainDir, { recursive: true })
  return plainDir
}

function enterWorkspace(dir: string): void {
  setCwdState(dir)
  setOriginalCwd(dir)
  process.chdir(dir)
}

function context() {
  return createToolUseContext(getDefaultAppState(), { mainLoopModel: 'test-model' })
}

async function runScript(): Promise<{
  outcome: Awaited<ReturnType<typeof executeWorkflowScript>>
  events: WorkflowProgressEvent[]
}> {
  const prepared = prepareWorkflowScript(SCRIPT)
  if (prepared.ok === false) throw new Error(prepared.error)
  const events: WorkflowProgressEvent[] = []
  let seq = 0
  const outcome = await executeWorkflowScript({
    vmScript: prepared.vmScript,
    workflowName: prepared.meta.name,
    toolUseContext: context(),
    canUseTool: hasPermissionsToUseTool,
    runId: 'wf_isolatio-abc',
    shared: createWorkflowSharedCounters(),
    onProgress: event => events.push(event),
    onAgentController: () => {},
    runAgentImpl: async (
      params: WorkflowAgentRunParams,
    ): Promise<WorkflowAgentRunResult> => ({
      agentId: `a${++seq}`,
      value: `ran:${params.prompt}`,
      tokens: 1,
      toolCalls: 0,
    }),
    runNestedWorkflow: undefined,
  })
  return { outcome, events }
}

function agentEvents(events: WorkflowProgressEvent[]): WorkflowAgentEvent[] {
  return events.filter(
    (event): event is WorkflowAgentEvent => event.type === 'workflow_agent',
  )
}

function degradeLogs(events: WorkflowProgressEvent[]): string[] {
  return events
    .filter(event => event.type === 'workflow_log')
    .map(event => event.message)
    .filter(message => message.includes('worktree isolation unavailable'))
}

async function runOneAgent() {
  using dispatch = spyOn(agents, 'runAgent').mockImplementation(async function* () {})
  const result = await runWorkflowAgent({
    prompt: 'inspect the workspace',
    opts: { isolation: 'worktree' },
    toolUseContext: context(),
    canUseTool: hasPermissionsToUseTool,
    runId: 'wf_isolatio-abc',
    abortController: new AbortController(),
    onAgentId: () => {},
    onProgress: () => {},
  })
  return {
    result,
    spawnedWorktreePaths: dispatch.mock.calls.map(([params]) => params.worktreePath),
  }
}

describe('workflow agent worktree isolation', () => {
  beforeEach(async () => {
    savedWorkingDirectory = process.cwd()
    savedCwdState = getCwdState()
    savedOriginalCwd = getOriginalCwd()
    savedConfigDir = process.env.CLAUDE_CONFIG_DIR

    // The non-repository cases must also be outside any ancestor .git.
    tempDir = await createServerTestSandbox()
    // A real ~/.claude carrying a WorktreeCreate hook would make isolation
    // "available" everywhere and quietly invert the non-git expectations.
    process.env.CLAUDE_CONFIG_DIR = join(tempDir, 'claude-config')
    resetSettingsCache()
    resetGitFileWatcher()
  })

  afterEach(() => {
    process.chdir(savedWorkingDirectory)
    setCwdState(savedCwdState)
    setOriginalCwd(savedOriginalCwd)
    resetGitFileWatcher()
    resetSettingsCache()
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
    tempDir = ''
  })

  test('runs the agent in the workspace directory when there is no repository', async () => {
    enterWorkspace(createPlainDir())

    const { result, spawnedWorktreePaths } = await runOneAgent()

    expect(result.worktreePath).toBeUndefined()
    expect(spawnedWorktreePaths).toEqual([undefined])
  })

  test('still provisions a worktree when the workspace is a repository', async () => {
    const repoDir = createRepo()
    enterWorkspace(repoDir)

    const { result, spawnedWorktreePaths } = await runOneAgent()

    expect(result.worktreePath).toContain(
      join('.claude', 'worktrees', 'agent-'),
    )
    expect(spawnedWorktreePaths).toEqual([result.worktreePath])
  })

  test('a script asking for isolation completes and reports the degrade once', async () => {
    enterWorkspace(createPlainDir())

    const { outcome, events } = await runScript()

    expect(outcome.error).toBeUndefined()
    expect(outcome.result).toBe('done')
    expect(agentEvents(events).map(event => event.state)).toContain('done')
    // No isolation badge: the agents never got one.
    expect(agentEvents(events).some(event => event.isolation)).toBe(false)
    // Two agents asked, one explanation — not one line per agent.
    expect(degradeLogs(events)).toHaveLength(1)
    expect(degradeLogs(events)[0]).toContain('git init')
  })

  test('keeps the isolation badge and stays quiet inside a repository', async () => {
    enterWorkspace(createRepo())

    const { outcome, events } = await runScript()

    expect(outcome.error).toBeUndefined()
    expect(
      agentEvents(events).every(event => event.isolation === 'worktree'),
    ).toBe(true)
    expect(degradeLogs(events)).toHaveLength(0)
  })
})

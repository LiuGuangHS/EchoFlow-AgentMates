import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { getOriginalCwd, setOriginalCwd } from '../../bootstrap/state.js'
import * as bundledCli from '../../utils/desktopBundledCli.js'
import { getClaudeTempDir } from '../../utils/permissions/filesystem.js'
import { clearInstalledPluginsCache } from '../../utils/plugins/installedPluginsManager.js'
import { clearMarketplacesCache } from '../../utils/plugins/marketplaceManager.js'
import { clearPluginCache } from '../../utils/plugins/pluginLoader.js'
import { sanitizePath } from '../../utils/sessionStoragePortable.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { handleWorkflowsApi } from '../api/workflows.js'
import { workflowService, type ReconstructedRun, type WorkflowDefinitionSummary } from '../services/workflowService.js'

const script = (name: string, description = name) =>
  'export const meta = ' + JSON.stringify({ name, description }) + '\nreturn 1\n'
const VALID_SCRIPT = script('my-audit', 'Audit the routes')

function call(endpoint: string, body?: object) {
  const url = new URL('/api/workflows' + endpoint, 'http://localhost')
  const req = new Request(url, body && { method: 'POST', body: JSON.stringify(body) })
  return handleWorkflowsApi(req, url, url.pathname.split('/').filter(Boolean))
}

async function list(project?: string): Promise<WorkflowDefinitionSummary[]> {
  const response = await call(project === undefined ? '' : '?cwd=' + encodeURIComponent(project))
  expect(response.status).toBe(200)
  return (await response.json() as { workflows: WorkflowDefinitionSummary[] }).workflows
}

describe('Mobile Workflows', () => {
  let tmpHome: string
  let projectDir: string
  let configDir: string
  const runId = 'wf_phone-run'
  const taskId = 'phone-task'
  let sessionId: string
  let cwd: string
  let dir: string
  let restore: () => void

  async function write(file: string, contents: string) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, contents)
  }

  function launch(project = cwd, id = runId) {
    return JSON.stringify({
      type: 'user', cwd: project, message: { role: 'user', content: 'run' },
      toolUseResult: { taskId, runId: id, workflowName: 'my-audit', taskType: 'local_workflow', status: 'async_launched' },
    }) + '\n'
  }

  async function history(): Promise<ReconstructedRun[]> {
    const response = await call('/session-runs/' + sessionId)
    expect(response.status).toBe(200)
    return (await response.json() as { runs: ReconstructedRun[] }).runs
  }

  beforeEach(async () => {
    tmpHome = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'workflows-mobile-')))
    const previous = { CLAUDE_APP_ROOT: process.env.CLAUDE_APP_ROOT, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
    const originalCwd = getOriginalCwd()
    const mobile = spyOn(bundledCli, 'isMobileSidecar').mockReturnValue(true)
    const network = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    restore = () => {
      network.mockRestore()
      mobile.mockRestore()
      setOriginalCwd(originalCwd)
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    configDir = path.join(tmpHome, 'claude')
    projectDir = path.join(tmpHome, 'project')
    cwd = path.join(projectDir, '项目 A')
    process.env.CLAUDE_APP_ROOT = tmpHome
    process.env.CLAUDE_CONFIG_DIR = configDir
    setOriginalCwd(tmpHome)
    clearInstalledPluginsCache()
    clearMarketplacesCache()
    clearPluginCache('mobile workflows setup')
    resetSettingsCache()
    sessionId = crypto.randomUUID()
    dir = path.join(configDir, 'projects', sanitizePath(cwd), sessionId)
    await fs.mkdir(path.join(projectDir, '.git'), { recursive: true })
    await fs.mkdir(cwd)
    await write(dir + '.jsonl', launch())
  })

  afterEach(async () => {
    restore()
    clearInstalledPluginsCache()
    clearMarketplacesCache()
    clearPluginCache('mobile workflows teardown')
    resetSettingsCache()
    await fs.rm(tmpHome, { recursive: true, force: true })
  })

  it('keeps raw script saves, script detail and unrelated routes off the phone', async () => {
    expect((await call('/deep-research')).status).toBe(404)
    expect((await call('/runs/' + sessionId + '/' + runId)).status).toBe(404)
    expect((await call('/validate', { script: VALID_SCRIPT })).status).toBe(404)
    expect((await call('/save', { script: VALID_SCRIPT, scope: 'project', cwd })).status).toBe(404)
    await expect(fs.stat(path.join(cwd, '.claude', 'workflows'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects repeated, linked and missing projects without creating them', async () => {
    const alias = path.join(projectDir, 'alias')
    const missing = path.join(projectDir, 'missing')
    await fs.symlink(cwd, alias, 'dir')
    for (const project of ['relative', alias, missing, path.join(projectDir, '.git')]) {
      expect((await call('?cwd=' + encodeURIComponent(project))).status).toBe(400)
    }
    expect((await call('?cwd=' + encodeURIComponent(cwd) + '&cwd=')).status).toBe(400)
    await expect(fs.stat(missing)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('defaults to the phone project and resolves the same selected command as the CLI', async () => {
    await write(path.join(configDir, 'workflows', 'personal.js'), script('review', 'Personal'))
    const parent = path.join(projectDir, '.claude', 'workflows', 'parent.js')
    await write(parent, script('parent'))
    const child = path.join(cwd, '.claude', 'workflows', 'renamed.js')
    await write(child, script('review', 'Child'))
    for (const project of [undefined, '', projectDir]) {
      const items = await list(project)
      expect(items.find(item => item.name === 'parent')?.source).toBe('projectSettings')
      expect(items.find(item => item.name === 'review')?.source).toBe('userSettings')
    }
    await fs.symlink(parent, path.join(path.dirname(child), 'alias.js'))
    await fs.link(parent, path.join(path.dirname(child), 'hard.js'))
    const items = await list(cwd)
    expect(items.find(item => item.name === 'parent')).toBeUndefined()
    expect(items.filter(item => item.name === 'review')).toEqual([
      expect.objectContaining({ description: 'Child', filePath: child, source: 'projectSettings' }),
    ])
    expect(items.some(item => 'script' in item)).toBe(false)
    expect(getOriginalCwd()).toBe(tmpHome)
    setOriginalCwd(cwd)
    resetSettingsCache()
    const { getWorkflowCommands } = await import('../../tools/WorkflowTool/createWorkflowCommand.js')
    const { resolveScriptForTesting } = await import('../../tools/WorkflowTool/WorkflowTool.js')
    expect(await getWorkflowCommands(cwd)).toContainEqual(expect.objectContaining({ name: 'review', source: 'projectSettings' }))
    expect(await resolveScriptForTesting({ name: 'review' })).toEqual({ script: script('review', 'Child') })
  })

  it('lists only the selected project plugin and its declared workflow files', async () => {
    const plugins = path.join(configDir, 'plugins')
    const market = path.join(plugins, 'marketplaces', 'fixture')
    const plugin = path.join(market, 'review')
    const date = new Date(0).toISOString()
    await write(path.join(market, '.claude-plugin', 'marketplace.json'), JSON.stringify({
      name: 'fixture', owner: { name: 'Fixture' }, plugins: [{ name: 'review', source: './review', version: '1.0.0' }],
    }))
    await write(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'review', version: '1.0.0', workflows: './extra/one.js',
    }))
    await write(path.join(plugins, 'known_marketplaces.json'), JSON.stringify({
      fixture: { source: { source: 'directory', path: market }, installLocation: market, lastUpdated: date },
    }))
    await write(path.join(plugins, 'installed_plugins.json'), JSON.stringify({
      version: 2, plugins: { 'review@fixture': [{
        scope: 'project', projectPath: cwd, installPath: plugin, version: '1.0.0', installedAt: date, lastUpdated: date,
      }] },
    }))
    await write(path.join(cwd, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'review@fixture': true } }))
    await write(path.join(plugin, 'workflows', 'audit.js'), script('audit'))
    await write(path.join(plugin, 'extra', 'one.js'), script('one'))
    await write(path.join(plugin, 'extra', 'two.js'), script('two'))
    await fs.symlink(path.join(plugin, 'extra', 'two.js'), path.join(plugin, 'workflows', 'alias.js'))
    const names = async (project: string) => (await list(project)).filter(item => item.source === 'plugin').map(item => item.name)
    expect(await names(cwd)).toEqual(['review:audit', 'review:one'])
    expect(await names(projectDir)).toEqual([])
  })

  it('rejects scripts, file paths, extra fields and mismatched attempt identities', async () => {
    const { request, persist, scriptPath } = recording()
    await persist()
    for (const patch of [
      { script: VALID_SCRIPT }, { cwd }, { scriptPath }, { scope: 'other' }, { name: '../new' },
      { name: 'help' }, { runId: '../x' }, { taskId: '' }, { ownerAgentId: 'x' },
    ]) {
      expect((await call('/save', { ...request, ...patch })).status).toBe(400)
    }
    expect((await call('/save?cwd=' + encodeURIComponent(cwd), request)).status).toBe(400)
    for (const patch of [{ sessionId: crypto.randomUUID() }, { runId: 'wf_unrelated' }, { taskId: 'wrong' }]) {
      expect((await call('/save', { ...request, ...patch })).ok).toBe(false)
    }
    await expect(fs.stat(path.join(cwd, '.claude'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('applies the selected project settings to definitions and session history', async () => {
    const listing = '?cwd=' + encodeURIComponent(cwd)
    const outside = '?cwd=' + encodeURIComponent(tmpHome)
    expect((await call(outside)).status).toBe(400)
    await write(path.join(cwd, '.claude', 'settings.json'), '{"disableWorkflows":true}')
    expect((await call(listing)).status).toBe(403)
    expect((await call('/session-runs/' + sessionId)).status).toBe(403)
    expect((await call('')).status).toBe(200)
    await write(path.join(cwd, '.claude', 'settings.local.json'), '{"disableWorkflows":false}')
    resetSettingsCache()
    expect((await call(listing)).status).toBe(200)
    expect(await history()).toMatchObject([{ runId }])
    await write(path.join(configDir, 'settings.json'), '{"enableWorkflows":false}')
    resetSettingsCache()
    expect((await call(listing)).status).toBe(403)
  })

  it('uses the resume transcript and excludes orphaned or mismatched project copies', async () => {
    const other = path.join(configDir, 'projects', sanitizePath(projectDir), sessionId)
    await write(path.join(other, 'workflows', 'other.wf_orphan1.js'), VALID_SCRIPT)
    expect(await history()).toMatchObject([{ runId, taskId, status: 'running' }])
    await write(other + '.jsonl', launch(projectDir, 'wf_older1'))
    await fs.utimes(other + '.jsonl', 0, 0)
    expect(await history()).toMatchObject([{ runId }])
    await fs.unlink(other + '.jsonl')
    await write(dir + '.jsonl', JSON.stringify({ type: 'session-meta', workDir: projectDir }) + '\n' + launch())
    expect(await history()).toEqual([])
    await fs.unlink(dir + '.jsonl')
    expect(await history()).toEqual([])
  })

  it('ignores linked scripts, transcripts, journals and sidecars while retaining legacy agents', async () => {
    const subagents = path.join(dir, 'subagents')
    const legacy = path.join(subagents, 'workflows', runId)
    const other = path.join(tmpHome, 'other')
    await write(path.join(other, 'workflows', 'other.wf_linked1.js'), VALID_SCRIPT)
    await write(path.join(other, 'agent.jsonl'), launch(projectDir, 'wf_linked2'))
    await write(path.join(other, 'agent.meta.json'), JSON.stringify({ workflow: { runId, agentIndex: 3 } }))
    await write(path.join(other, 'journal.jsonl'), '{"type":"result","agentId":"ok"}\n')
    await write(path.join(legacy, 'agent-ok.meta.json'), '{"description":"Owned"}')
    await fs.symlink(path.join(other, 'workflows'), path.join(dir, 'workflows'), 'dir')
    await fs.symlink(path.join(other, 'agent.jsonl'), path.join(subagents, 'agent-other.jsonl'))
    await fs.link(path.join(other, 'agent.meta.json'), path.join(subagents, 'agent-other.meta.json'))
    await fs.symlink(path.join(other, 'journal.jsonl'), path.join(legacy, 'journal.jsonl'))
    expect(await history()).toMatchObject([{ runId, agents: [{ agentId: 'ok', state: 'start' }] }])
    await fs.unlink(dir + '.jsonl')
    await fs.symlink(path.join(other, 'agent.jsonl'), dir + '.jsonl')
    expect(await history()).toEqual([])
  })

  it('only accepts final task output from the selected project for a matching run and task', async () => {
    for (const project of [projectDir, cwd]) {
      const root = path.join(getClaudeTempDir(), sanitizePath(project))
      await fs.mkdir(root)
      try {
        const outputFile = path.join(root, sessionId, 'tasks', taskId + '.output')
        await write(outputFile, JSON.stringify({
          workflowRunId: runId, workflowProgress: [{ type: 'workflow_agent', index: 1, label: 'scan', state: 'done' }],
        }))
        await write(dir + '.jsonl', launch() + JSON.stringify({
          type: 'agentmates-task-notification',
          taskNotification: { taskId, workflowRunId: runId, status: 'completed', outputFile },
        }) + '\n')
        const runs = await history()
        expect(runs).toMatchObject([{ runId, status: 'completed' }])
        expect(runs[0]?.progress?.length ?? 0).toBe(project === cwd ? 1 : 0)
      } finally {
        await fs.rm(root, { recursive: true, force: true })
      }
    }
  })

  function recording(task = taskId, toolUseId = 'tool-1') {
    const scriptPath = path.join(dir, 'workflows', 'my-audit.' + runId + '.js')
    const transcriptDir = path.join(dir, 'subagents', 'workflows', runId)
    const uuid = crypto.randomUUID()
    const tool = { type: 'tool_use', id: toolUseId, name: 'Workflow', input: { script: VALID_SCRIPT } }
    const assistant = {
      type: 'assistant', uuid, sessionId, cwd, message: { role: 'assistant', content: [tool] },
    }
    const toolUseResult = {
      status: 'async_launched', taskType: 'local_workflow', workflowName: 'my-audit',
      taskId: task, runId, scriptPath, transcriptDir, summary: 'Audit the routes',
    }
    const result = {
      type: 'user', sessionId, cwd, sourceToolAssistantUUID: uuid, toolUseResult,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify(toolUseResult) }] },
    }
    const terminal = {
      type: 'agentmates-task-notification', isMeta: true,
      taskNotification: { taskId: task, workflowRunId: runId, toolUseId, status: 'completed', result: 'report' },
    }
    const request = { sessionId, runId, taskId: task, name: 'saved-audit', scope: 'project' as const }
    async function persist(rows: object[] = [assistant, result, terminal]) {
      await write(dir + '.jsonl', rows.map(row => JSON.stringify(row)).join('\n') + '\n')
      await write(scriptPath, VALID_SCRIPT)
    }
    return { request, scriptPath, tool, assistant, result, terminal, persist }
  }

  it.each(['user', 'project'] as const)('saves only the executed root script in %s scope', async scope => {
    const { request, persist, scriptPath } = recording()
    await persist()
    expect(await history()).toMatchObject([{ runId, taskId, status: 'completed', result: 'report' }])
    const save = () => call('/save', { ...request, scope })
    const response = await save()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, name: request.name })
    const root = scope === 'user' ? configDir : path.join(cwd, '.claude')
    const saved = path.join(root, 'workflows', request.name + '.js')
    expect(await fs.readFile(saved, 'utf8')).toBe(VALID_SCRIPT.replace('my-audit', request.name))
    expect(await fs.readFile(scriptPath, 'utf8')).toBe(VALID_SCRIPT)
    expect((await list(cwd)).find(entry => entry.name === request.name)).toMatchObject({
      source: scope + 'Settings', filePath: saved,
    })
    expect((await list(projectDir)).some(entry => entry.name === request.name)).toBe(scope === 'user')
    expect((await save()).status).toBe(409)
    setOriginalCwd(cwd)
    const { resolveScriptForTesting } = await import('../../tools/WorkflowTool/WorkflowTool.js')
    expect(await resolveScriptForTesting({ name: request.name })).toEqual({ script: VALID_SCRIPT.replace('my-audit', request.name) })
  })

  it('retains the executed copy when the named command changes after launch', async () => {
    const { request, persist, assistant, tool, result, terminal } = recording()
    const named = { ...tool, input: { name: 'my-audit' } }
    await persist([{ ...assistant, message: { role: 'assistant', content: [named] } }, result, terminal])
    await write(path.join(configDir, 'workflows', 'my-audit.js'), script('my-audit', 'Changed'))
    expect((await call('/save', request)).status).toBe(200)
    const saved = path.join(cwd, '.claude', 'workflows', request.name + '.js')
    expect(await fs.readFile(saved, 'utf8')).toBe(script(request.name, 'Audit the routes'))
  })

  it('requires matching root tool, launch and SDK receipt before saving', async () => {
    const { request, assistant, tool, result, terminal, persist, scriptPath } = recording()
    const withReceipt = (patch: object) => ({ ...terminal, taskNotification: { ...terminal.taskNotification, ...patch } })
    const withLaunch = (patch: object) => ({ ...result, toolUseResult: { ...result.toolUseResult, ...patch } })
    const invalid = [
      [result, terminal],
      [assistant, terminal],
      [assistant, result],
      [{ ...assistant, isSidechain: true }, result, terminal],
      [{ ...assistant, cwd: projectDir }, result, terminal],
      [{ ...assistant, message: { role: 'assistant', content: [{ ...tool, input: { scriptPath } }] } }, result, terminal],
      [assistant, { ...result, agentId: 'worker' }, terminal],
      [assistant, { ...result, sessionId: crypto.randomUUID() }, terminal],
      [assistant, { ...result, sourceToolAssistantUUID: crypto.randomUUID() }, terminal],
      [assistant, { ...result, message: { role: 'user', content: [{ ...result.message.content[0], is_error: true }] } }, terminal],
      [assistant, withLaunch({ scriptPath: cwd }), terminal],
      [assistant, withLaunch({ transcriptDir: projectDir }), terminal],
      [assistant, withLaunch({ summary: 'Changed' }), terminal],
      [assistant, withLaunch({ workflowName: 'another' }), terminal],
      [assistant, withLaunch({ ownerAgentId: 'worker' }), terminal],
      [assistant, result, { ...terminal, isMeta: false }],
      [assistant, result, withReceipt({ ownerAgentId: 'child' })],
      [assistant, result, withReceipt({ status: 'failed' }), terminal],
      [assistant, result, withReceipt({ status: 'stopped' }), terminal],
      [assistant, result, withReceipt({ toolUseId: 'other' })],
      [assistant, result, withReceipt({ workflowRunId: 'wf_another' })],
      [assistant, result, { type: 'user', message: { content: '<task-notification><task-id>' + taskId +
        '</task-id><workflow-run-id>' + runId + '</workflow-run-id><status>completed</status></task-notification>' } }],
      [assistant, result, terminal, { ...withLaunch({ taskId: 'next' }), timestamp: '2026-12-01T00:00:03.000Z' }],
    ]
    for (const [index, rows] of invalid.entries()) {
      await persist(rows)
      expect((await call('/save', request)).status, 'invalid evidence ' + index).toBe(409)
    }
    await expect(fs.stat(path.join(cwd, '.claude'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps the structured launch when its tool result still echoes the previous task', async () => {
    const { request, assistant, result, terminal, persist } = recording()
    await persist([
      { ...assistant, timestamp: '2026-12-01T00:00:00.000Z' },
      { ...result, timestamp: '2026-12-01T00:00:01.000Z' },
      { ...terminal, timestamp: '2026-12-01T00:00:02.000Z' },
      {
        ...result, timestamp: '2026-12-01T00:00:03.000Z',
        toolUseResult: { ...result.toolUseResult, taskId: 'next' },
      },
    ])
    expect(await history()).toMatchObject([{ runId, taskId: 'next', status: 'running' }])
    expect((await call('/save', request)).status).toBe(409)
  })

  it('allows an internal script path only on a verified root resume with an early receipt', async () => {
    const original = recording()
    const next = recording('next-task', 'tool-2')
    const input = { resumeFromRunId: runId, scriptPath: next.scriptPath }
    const resume = { ...next.assistant, message: { role: 'assistant', content: [{ ...next.tool, input }] } }
    const rows = [resume, next.terminal, next.result]
    await next.persist(rows)
    expect((await call('/save', next.request)).status).toBe(409)
    await next.persist([original.assistant, original.result, original.terminal, ...rows])
    expect((await call('/save', original.request)).status).toBe(409)
    expect((await call('/save', next.request)).status).toBe(200)
  })

  it('refuses ambiguous, linked, incomplete and unowned run evidence', async () => {
    const { request, persist, scriptPath } = recording()
    const save = async () => (await call('/save', request)).status
    await persist()
    await fs.appendFile(dir + '.jsonl', '{"type":"user"')
    expect(await save()).toBe(503)
    await persist()
    await fs.appendFile(dir + '.jsonl', JSON.stringify({ type: 'session-meta', workDir: projectDir }) + '\n')
    expect(await save()).toBe(404)
    await persist()
    await fs.appendFile(dir + '.jsonl', '{"type":"session-meta","agentProfile":"lean"}\n')
    expect(await save()).toBe(404)
    await persist()
    await write(scriptPath, script('my-audit', 'Changed'))
    expect(await save()).toBe(409)
    await write(scriptPath, VALID_SCRIPT)
    const other = path.join(path.dirname(scriptPath), 'other.' + runId + '.js')
    await write(other, script('other'))
    expect(await save()).toBe(409)
    await fs.unlink(other)
    await fs.unlink(scriptPath)
    expect(await save()).toBe(409)
    const outside = path.join(projectDir, 'outside.js')
    await write(outside, VALID_SCRIPT)
    await fs.symlink(outside, scriptPath)
    expect(await save()).toBe(409)
    await fs.unlink(scriptPath)
    await fs.link(outside, scriptPath)
    expect(await save()).toBe(409)
    expect(await fs.readFile(outside, 'utf8')).toBe(VALID_SCRIPT)
    await expect(fs.stat(path.join(cwd, '.claude'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects collisions with built-ins, project skills and existing workflow aliases', async () => {
    const { request, persist } = recording()
    await persist()
    await write(path.join(configDir, 'workflows', 'renamed.js'), script(request.name))
    await write(path.join(cwd, '.claude', 'skills', 'local-review', 'SKILL.md'), '---\ndescription: Review\n---\nReview')
    for (const name of ['Saved-Audit', 'deep-research', 'local-review']) {
      expect((await call('/save', { ...request, name })).status).toBe(409)
    }
    await expect(fs.stat(path.join(cwd, '.claude', 'workflows'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('denies disabled projects and publishes only one of two competing saves', async () => {
    const { request, persist } = recording()
    await persist()
    const settings = path.join(cwd, '.claude', 'settings.json')
    await write(settings, '{"disableWorkflows":true}')
    resetSettingsCache()
    expect((await call('/save', request)).status).toBe(403)
    await fs.unlink(settings)
    resetSettingsCache()
    const responses = await Promise.all([
      call('/save', request), call('/save', { ...request, name: 'Saved-Audit', scope: 'user' }),
    ])
    expect(responses.map(response => response.status).sort()).toEqual([200, 409])
    expect((await list(cwd)).filter(item => item.name.toLowerCase() === request.name)).toHaveLength(1)
  })

  it('rechecks the selected script before publication and accepts a fresh attempt', async () => {
    const { request, persist, scriptPath } = recording()
    await persist()
    const signal = new AbortController().signal
    await expect(workflowService.saveMobileRun(request, async project => {
      expect(project).toBe(cwd)
      await write(scriptPath, VALID_SCRIPT + '\n// Changed\n')
      return []
    }, signal)).rejects.toMatchObject({ statusCode: 409 })
    expect(await fs.readdir(path.join(cwd, '.claude', 'workflows'))).toEqual([])
    await persist()
    expect((await call('/save', request)).status).toBe(200)
  })
})

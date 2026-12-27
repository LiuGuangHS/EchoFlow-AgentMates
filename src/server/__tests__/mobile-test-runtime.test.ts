import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { appendFile, lstat, mkdir, readFile, rename, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createQualityGateSandbox, realUserConfigDir } from '../../../scripts/quality-gate/sandbox.js'
import { startMockLlmServer } from '../../../scripts/quality-gate/mock-llm/server.js'
import { resolveClaudeCliLauncher } from '../../utils/desktopBundledCli.js'
import { createMobileRuntimeAccess } from '../localAccessAuth.js'
import { ApiError } from '../middleware/errorHandler.js'
import { conversationService } from '../services/conversationService.js'
import { cronScheduler } from '../services/cronScheduler.js'
import * as desktop from '../services/desktopCliLauncherService.js'
import { H5AccessService } from '../services/h5AccessService.js'
import { ProviderService } from '../services/providerService.js'
import { sessionService } from '../services/sessionService.js'
import { startServer, stopServerRuntimeForShutdown } from '../serverRuntime.js'
import { ensureCliSessionStartedForControl } from '../ws/handler.js'

const original = { ...process.env }
const execPath = process.execPath
const embedded = Bun.embeddedFiles
const BunSocket = WebSocket as typeof WebSocket & { new(url: string, options: Bun.WebSocketOptions): WebSocket }
const providerPort = ProviderService.getServerPort()
const instanceId = crypto.randomUUID()
const credential = crypto.randomUUID()
const headers = { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' }
let sandbox: ReturnType<typeof createQualityGateSandbox>
let project: string
let executable: string
let server: ReturnType<typeof startServer>
let base: string
let desktopStarts: number

function replaceEnv(env: Record<string, string | undefined>) {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
}

beforeAll(async () => {
  sandbox = createQualityGateSandbox({
    label: 'mobile-test-runtime', seedProviders: false,
    source: { PATH: process.env.PATH, NODE_ENV: 'test' },
    sourceConfigDir: realUserConfigDir(),
    envOverrides: {
      NODE_ENV: 'test',
      ECHOFLOW_MOBILE_INSTANCE: instanceId,
      ECHOFLOW_LOCAL_ACCESS_TOKEN: credential,
      SERVER_AUTH_REQUIRED: '1',
      ANTHROPIC_API_KEY: 'model-key',
      ECHOFLOW_PET_ACCESS_TOKEN: 'pet-key',
      ECHOFLOW_SKIP_DOTENV: '1',
      FIXTURE_BUN: execPath,
    },
  })
  project = join(sandbox.home, 'project')
  executable = join(sandbox.home, 'libagentmates-sidecar.so')
  replaceEnv(sandbox.env)
  process.env.CLAUDE_APP_ROOT = sandbox.home
  await mkdir(project)
  process.execPath = executable
  Object.assign(Bun, { embeddedFiles: [new Blob(['compiled fixture'])] })
  const install = spyOn(desktop, 'ensureDesktopCliLauncherInstalled').mockRejectedValue(new Error('unexpected install'))
  const schedule = spyOn(cronScheduler, 'start').mockImplementation(() => {})
  try {
    server = startServer(0, '127.0.0.1')
    base = 'http://127.0.0.1:' + server.port
    desktopStarts = install.mock.calls.length + schedule.mock.calls.length
  } finally {
    install.mockRestore()
    schedule.mockRestore()
  }
})

afterAll(async () => {
  try {
    await server?.stop(true)
    await stopServerRuntimeForShutdown()
  } finally {
    process.execPath = execPath
    Object.assign(Bun, { embeddedFiles: embedded })
    replaceEnv(original)
    ProviderService.setServerPort(providerPort)
    const changes = sandbox.detectUserStateMutations()
    sandbox.cleanup()
    expect(changes).toEqual([])
  }
})

test('mobile startup skips desktop CLI installation and scheduling', () => {
  expect(desktopStarts).toBe(0)
})

test('mobile startup requires a launch UUID, the IPv4 loopback host and explicit process auth', async () => {
  let unexpected: typeof server | undefined
  try {
    process.env.ECHOFLOW_MOBILE_INSTANCE = 'bad-launch'
    expect(() => { unexpected = startServer(0) }).toThrow(/ECHOFLOW_MOBILE_INSTANCE/)
    process.env.ECHOFLOW_MOBILE_INSTANCE = instanceId
    expect(() => { unexpected = startServer(0, 'localhost') }).toThrow(/127\.0\.0\.1/)
    process.env.SERVER_AUTH_REQUIRED = '0'
    expect(() => { unexpected = startServer(0) }).toThrow(/SERVER_AUTH_REQUIRED/)
    process.env.SERVER_AUTH_REQUIRED = '1'
    delete process.env.ECHOFLOW_LOCAL_ACCESS_TOKEN
    expect(() => { unexpected = startServer(0) }).toThrow(/ECHOFLOW_LOCAL_ACCESS_TOKEN/)
  } finally {
    await unexpected?.stop(true)
    Object.assign(process.env, sandbox.env)
  }
})

test('the mobile API requires the process bearer and excludes desktop routes before dispatch', async () => {
  const status = await fetch(base + '/api/status', { headers })
  expect(await status.json()).toMatchObject({ status: 'ok', instanceId })
  const { token } = await new H5AccessService().enable()
  for (const authorization of ['', 'Bearer model-key', 'Bearer pet-key', 'Bearer ' + token, 'Bearer ' + credential + ' extra']) {
    for (const path of ['/api/status', '/api/providers', '/api/sessions', '/ws/' + instanceId]) {
      expect((await fetch(base + path, { headers: { Authorization: authorization } })).status).toBe(401)
    }
  }
  for (const path of ['/api/status?localToken=' + credential, '/ws/' + instanceId + '?token=' + credential]) {
    expect((await fetch(base + path)).status).toBe(401)
  }
  for (const path of [
    '/health', '/api/status/diagnostics', '/api/providers/settings', '/api/mobile-test/result', '/api/h5-access', '/api/settings',
    '/api/public-access/status', '/api/public-access/p2p/endpoint', '/api/remote-host', '/api/runtime/migration/preview',
    '/api/scheduled-task-tools', '/api/sessions/recent-projects/messages', '/local-file/test',
    '/ws/extra/' + instanceId, '/sdk/extra/' + instanceId, '/m/', '/callback',
  ]) {
    expect((await fetch(base + path, { headers })).status, path).toBe(404)
  }
  for (const path of ['/api/status', '/api/mobile-test/result', '/api/providers/test']) {
    expect((await fetch(base + path, { method: 'POST', headers })).status).toBe(404)
  }
})

test('mobile API errors are JSON and local credentials do not authorize forwarded requests', async () => {
  const unauthenticated = await fetch(base + '/api/status')
  expect(await unauthenticated.json()).toMatchObject({ error: 'Unauthorized' })
  for (const extra of [{ Origin: 'https://other.invalid' }, { 'X-Forwarded-For': '192.0.2.1' }]) {
    const response = await fetch(base + '/api/status', { headers: { ...headers, ...extra } })
    expect(response.status).toBe(403)
  }
})

test('the workspace can check provider credentials at send time without reading the secrets', async () => {
  const path = base + '/api/providers/auth-status'
  expect((await fetch(path)).status).toBe(401)
  expect((await fetch(path, { headers, method: 'POST' })).status).toBe(404)
  const result = await fetch(path, { headers })
  expect(result.status).toBe(200)
  const status = await result.json()
  expect(status).toMatchObject({ hasAuth: true })
  expect(JSON.stringify(status)).not.toContain('model-key')
  const missing = await fetch(path + '?providerId=' + crypto.randomUUID(), { headers })
  expect(await missing.json()).toMatchObject({ hasAuth: false })
})

test('the phone API limits authenticated requests to supported methods and resources', () => {
  const access = createMobileRuntimeAccess('127.0.0.1')!
  const id = crypto.randomUUID()
  const session = '/api/sessions/' + id
  function rejection(method: string, path: string) {
    const url = new URL(path, base)
    return access.reject(new Request(url, { method, headers }), url, '127.0.0.1', server.port)
  }
  for (const [method, paths] of Object.entries({
    GET: ['/api/settings/user', '/api/models', '/api/providers/auth-status', '/api/sessions/live-status',
      '/api/sessions/project-history', '/api/sessions/prompt-history', session, session + '/chat/status',
      '/api/tasks/lists/' + id, '/api/workflows/session-runs/' + id, session + '/trajectory',
      session + '/background-tasks', session + '/background-tasks/shell-1/output',
      session + '/subagents/by-tool/call_1?taskId=agent-1', session + '/subagents/by-agent/agent-1',
      session + '/workspace/stat', session + '/workspace/search', session + '/tool-images/call-1/0'],
    POST: ['/api/providers', '/api/providers/' + id + '/activate', '/api/sessions', '/api/sessions/prompt-history', '/api/themes/apply'],
    PUT: ['/api/settings/user', '/api/models/current', '/api/providers/reorder', '/api/providers/' + id],
    PATCH: [session, session + '/archive'],
    DELETE: [session, '/api/providers/' + id],
  })) {
    for (const path of paths) expect(rejection(method, path), path).toBeNull()
  }
  for (const path of [
    '/api/providers/settings', '/api/providers/official', '/api/settings/project', '/api/remote-host',
    '/api/filesystem/browse', '/api/sessions/other/messages', '/api/sessions/live-status/messages',
    '/api/tasks/lists', '/api/tasks/lists/other', '/api/tasks/lists/' + id + '/reset',
    '/api/workflows/session-runs/other', '/api/workflows/runs/' + id, '/api/permissions/mode/extra',
    '/api/sessions/other/branch', session + '/branch/extra', session + '/trajectory/snapshots/hash',
    '/api/sessions/other/rewind', session + '/rewind/extra',
    session + '/background-tasks/a%2Fb/output', session + '/background-tasks/shell-1/output/extra',
    session + '/subagents/by-agent/..%2Fother', session + '/subagents/by-tool/call_1/messages',
    session + '/workspace/diff/extra', session + '/workspace/raw',
    session + '/archive/extra', session + '/workspace/../file', session + '/tool-images/call/1/extra',
  ]) {
    for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])
      expect(rejection(method, path)?.status, path).toBe(404)
  }
  expect(rejection('POST', session + '/messages')?.status).toBe(404)
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'])
    expect(rejection(method, session + '/rewind')?.status).toBe(404)
  expect(rejection('POST', '/api/permissions/mode')?.status).toBe(404)
  expect(rejection('POST', session + '/workspace/diff')?.status).toBe(404)
  expect(rejection('POST', session + '/background-tasks/shell-1/output')?.status).toBe(404)
  expect(rejection('POST', session + '/subagents/by-tool/call_1')?.status).toBe(404)
  expect(rejection('DELETE', '/api/tasks/lists/' + id)?.status).toBe(404)
  expect(rejection('POST', '/api/workflows/session-runs/' + id)?.status).toBe(404)
  expect(rejection('PATCH', session + '/workspace/file')?.status).toBe(404)
  expect(rejection('DELETE', '/api/providers/reorder')?.status).toBe(404)
})

test('the phone saves the default permission mode through the dedicated settings route', async () => {
  const url = base + '/api/permissions/mode'
  const put = (mode: string) => fetch(url, { method: 'PUT', headers, body: JSON.stringify({ mode }) })
  expect((await fetch(url, { method: 'PUT' })).status).toBe(401)
  expect((await put('plan')).status).toBe(200)
  expect((await put('invalid')).status).toBe(400)
  const saved = await fetch(url, { headers })
  expect(await saved.json()).toEqual({ mode: 'plan' })
})

async function createPhoneSession(rows: object[], workDir?: string) {
  const created = await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ workDir }) })
  expect(created.status).toBe(201)
  const { sessionId } = await created.json() as { sessionId: string }
  const { filePath } = (await sessionService.findSessionFile(sessionId))!
  const lines = rows.map(row => JSON.stringify({
    sessionId, cwd: workDir ?? project, timestamp: new Date().toISOString(), uuid: crypto.randomUUID(), isSidechain: false, ...row,
  }))
  await appendFile(filePath, lines.join('\n') + '\n')
  return { sessionId, session: base + '/api/sessions/' + sessionId, filePath }
}

async function createPhoneNote() {
  const firstId = crypto.randomUUID()
  const targetMessageId = crypto.randomUUID()
  const replyId = crypto.randomUUID()
  const input = { file_path: join(project, 'note.txt'), content: 'phone note\n' }
  await writeFile(input.file_path, input.content)
  const timestamp = new Date().toISOString()
  const result = await createPhoneSession([
    { type: 'user', uuid: firstId, parentUuid: null, message: { role: 'user', content: 'Keep this prompt' } },
    {
      type: 'file-history-snapshot', messageId: targetMessageId,
      snapshot: {
        messageId: targetMessageId, timestamp,
        trackedFileBackups: { 'note.txt': { backupFileName: null, version: 1, backupTime: timestamp } },
      },
    },
    { type: 'user', uuid: targetMessageId, parentUuid: firstId, message: { role: 'user', content: 'Write a note' } },
    {
      type: 'assistant', uuid: replyId, parentUuid: targetMessageId,
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Write', id: 'write-1', input }] },
    },
  ])
  return { ...result, firstId, targetMessageId, replyId }
}

test('phone project lists recorded changes without git and reports other git failures', async () => {
  const { session } = await createPhoneNote()
  const bin = join(sandbox.home, 'bin')
  await mkdir(bin)
  const status = () => fetch(session + '/workspace/status', { headers }).then(response => response.json())
  const originalPath = process.env.PATH
  try {
    process.env.PATH = bin
    expect(await status()).toMatchObject({
      state: 'ok', isGitRepo: false,
      changedFiles: [{ path: 'note.txt', status: 'added', additions: 1, deletions: 0 }],
    })
    for (const reader of ['getSessionHistoryRecovery', 'getSessionFileHistorySnapshots'] as const) {
      const failure = spyOn(sessionService, reader).mockRejectedValueOnce(ApiError.internal('History unavailable'))
      try {
        expect((await fetch(session + '/workspace/status', { headers })).status).toBe(500)
      } finally {
        failure.mockRestore()
      }
    }
    if (process.platform !== 'win32') {
      for (const script of ['#!/bin/sh\nexit 1\n', '#!/missing-interpreter\n']) {
        await writeFile(join(bin, 'git'), script, { mode: 0o700 })
        expect(await status()).toMatchObject({ state: 'error', error: expect.stringContaining('Failed to inspect git repository') })
      }
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
  }
})

test('phone edit and resend previews and trims only the matching conversation, preserving restorable files', async () => {
  const { session, filePath, firstId, targetMessageId, replyId } = await createPhoneNote()
  const before = await readFile(filePath, 'utf8')
  const target = { targetUserMessageId: targetMessageId, expectedContent: 'Write a note' }
  const edit = { ...target, mode: 'conversation' }
  const rewind = (body: object) => fetch(session + '/rewind', { method: 'POST', headers, body: JSON.stringify(body) })
  expect((await fetch(session + '/rewind', { method: 'POST' })).status).toBe(401)
  for (const body of [target, { ...target, mode: 'code' }, { ...target, mode: 'both', dryRun: true }]) {
    expect((await rewind(body)).status).toBe(403)
  }
  for (const body of [
    { ...edit, expectedContent: undefined },
    { ...edit, expectedContent: 'outdated' },
    { ...edit, targetUserMessageId: undefined },
    { ...edit, targetUserMessageId: crypto.randomUUID(), userMessageIndex: 1 },
    { ...edit, dryRun: 0 },
  ]) {
    expect((await rewind(body)).status).toBe(400)
  }
  const preview = await rewind({ ...edit, dryRun: true })
  expect(await preview.json()).toMatchObject({
    target: { targetUserMessageId: targetMessageId }, conversation: { messagesRemoved: 2 }, restoreAvailable: true,
  })
  expect(await readFile(filePath, 'utf8')).toBe(before)
  const result = await rewind(edit)
  expect(await result.json()).toMatchObject({
    mode: 'conversation', target: { targetUserMessageId: targetMessageId },
    conversation: { messagesRemoved: 2, removedMessageIds: [targetMessageId, replyId] },
  })
  expect((await rewind(edit)).status).toBe(400)
  const history = await fetch(session + '/messages', { headers })
  expect(await history.json()).toMatchObject({ messages: [{ id: firstId }] })
  expect(await readFile(join(project, 'note.txt'), 'utf8')).toBe('phone note\n')
})

test('phone chat can read recorded changes in a plain project and fork at a saved message', async () => {
  const { sessionId, session, targetMessageId } = await createPhoneNote()

  const diff = session + '/workspace/diff?path='
  expect((await fetch(diff + 'note.txt')).status).toBe(401)
  const response = await fetch(diff + 'note.txt', { headers })
  expect(await response.json()).toMatchObject({ state: 'ok', path: 'note.txt', diff: expect.stringContaining('+phone note') })
  expect((await fetch(diff + '..%2Foutside.txt', { headers })).status).toBe(403)
  expect((await fetch(session + '/trajectory', { headers })).status).toBe(200)

  const branchAt = (id: string) => fetch(session + '/branch', {
    method: 'POST', headers, body: JSON.stringify({ targetMessageId: id }),
  })
  expect((await branchAt(crypto.randomUUID())).status).toBe(400)
  const fork = await branchAt(targetMessageId)
  expect(fork.status).toBe(201)
  const branch = await fork.json() as { sessionId: string }
  expect(branch.sessionId).not.toBe(sessionId)
  const summary = await fetch(base + '/api/sessions/' + branch.sessionId + '/summary', { headers })
  expect(await summary.json()).toMatchObject({ workDir: project })
})

test('phone activity resolves the session task list, workflow history and subagent output', async () => {
  const tool = { type: 'tool_use', id: 'call_1', name: 'Agent', input: { prompt: 'Check the note' } }
  const { sessionId, session, filePath } = await createPhoneSession([
    { type: 'assistant', message: { role: 'assistant', content: [tool] } },
  ])
  const subagents = join(dirname(filePath), sessionId, 'subagents')
  await mkdir(subagents, { recursive: true })
  await writeFile(join(subagents, 'agent-worker1.jsonl'), JSON.stringify({
    type: 'assistant', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(),
    message: { role: 'assistant', content: 'Note checked' },
  }) + '\n')
  for (const path of ['by-tool/call_1?taskId=worker1', 'by-agent/worker1']) {
    const run = await fetch(session + '/subagents/' + path, { headers })
    expect(await run.json()).toMatchObject({ sessionId, agentId: 'worker1', messages: [{ content: 'Note checked' }] })
  }

  const tasks = join(sandbox.configDir, 'tasks', sessionId)
  await mkdir(tasks, { recursive: true })
  await writeFile(join(tasks, '1.json'), JSON.stringify({ id: '1', subject: 'Phone task', status: 'in_progress' }))
  const list = await fetch(base + '/api/tasks/lists/' + sessionId, { headers })
  expect(await list.json()).toMatchObject({ tasks: [{ subject: 'Phone task', taskListId: sessionId }] })
  const workflows = await fetch(base + '/api/workflows/session-runs/' + sessionId, { headers })
  expect(await workflows.json()).toEqual({ runs: [] })
  const background = session + '/background-tasks'
  const snapshot = await fetch(background, { headers })
  expect(await snapshot.json()).toMatchObject({ tasks: [] })
  expect((await fetch(background + '/shell-1/output')).status).toBe(401)
  expect((await fetch(background + '/shell-1/output?path=note.txt', { headers })).status).toBe(400)
})

test('the phone reads projected settings and can change only phone preferences', async () => {
  const url = base + '/api/settings/user'
  const put = (patch: object) => fetch(url, { headers, method: 'PUT', body: JSON.stringify(patch) })
  expect((await fetch(url)).status).toBe(401)
  expect((await put({ env: { PRIVATE_TOKEN: 'forbidden' } })).status).toBe(400)
  expect((await put({ defaultMode: 'plan' })).status).toBe(400)
  const autoQuestion = { enabled: false, timeoutMinutes: 10 }
  expect((await put({ autoQuestion })).status).toBe(200)
  expect((await put({ language: 'chinese', chatSendBehavior: 'modifierEnter' })).status).toBe(200)
  const result = await fetch(url, { headers })
  const settings = await result.json()
  expect(settings).toMatchObject({ language: 'chinese', chatSendBehavior: 'modifierEnter', autoQuestion })
  expect(settings).not.toHaveProperty('env')
  expect(settings).not.toHaveProperty('permissions')
  for (const path of ['/api/themes', '/api/sessions/live-status']) {
    expect((await fetch(base + path, { headers })).status).toBe(200)
    expect((await fetch(base + path)).status).toBe(401)
  }
  expect((await fetch(base + '/api/settings/project', { headers })).status).toBe(404)
})

test('the phone composer lists agents and workflows for the selected project', async () => {
  const query = '?cwd=' + encodeURIComponent(project)
  const agents = await fetch(base + '/api/agents' + query, { headers })
  expect(agents.status).toBe(200)
  expect(await agents.json()).toMatchObject({ activeAgents: expect.any(Array) })
  const workflows = await fetch(base + '/api/workflows' + query, { headers })
  expect(workflows.status).toBe(200)
  expect(await workflows.json()).toMatchObject({ workflows: expect.any(Array) })
})

test('phone draft optimization uses the chosen provider and respects the session binding', async () => {
  const mock = startMockLlmServer(() => ({
    kind: 'message', stopReason: 'end_turn', content: [{ type: 'text', text: 'Optimized prompt: write the notes' }],
  }))
  try {
    const provider = await new ProviderService().addProvider({
      presetId: 'custom', name: 'Draft fixture', baseUrl: mock.url, apiKey: 'fixture',
      apiFormat: 'anthropic', authStrategy: 'api_key',
      models: { main: 'main-model', sonnet: 's', haiku: 'h', opus: 'o' },
    })
    const body = JSON.stringify({ text: 'notes', providerId: provider.id, modelId: 'phone-model' })
    const newDraft = await fetch(base + '/api/sessions/optimize-draft', { method: 'POST', headers, body })
    expect(newDraft.status).toBe(200)
    expect(await newDraft.json()).toEqual({ text: 'write the notes' })
    expect(mock.requests[0]?.body.model).toBe('phone-model')
    const { session } = await createPhoneSession([])
    const override = await fetch(session + '/optimize-draft', { method: 'POST', headers, body })
    expect(override.status).toBe(400)
    expect(mock.requests).toHaveLength(1)
  } finally {
    await mock.stop()
  }
})

test('prompt history stays within the selected phone session', async () => {
  const url = base + '/api/sessions/prompt-history'
  const created = await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ workDir: project }) })
  const { sessionId } = await created.json() as { sessionId: string }
  const save = (dir: string) => fetch(url, {
    method: 'POST', headers, body: JSON.stringify({ sessionId, project: dir, display: 'Phone draft' }),
  })
  expect((await save(sandbox.home)).status).toBe(403)
  expect((await save(project)).status).toBe(200)
  expect((await fetch(url + '?project=' + encodeURIComponent(project), { headers })).status).toBe(403)
  const history = await fetch(url + '?sessionId=' + sessionId, { headers })
  expect(await history.json()).toMatchObject({ entries: [{ display: 'Phone draft' }] })
})

test('mobile sessions stay inside the persistent project directory', async () => {
  const create = (workDir?: string, repository?: object) =>
    fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ workDir, repository }) })
  const named = join(project, 'notes')
  for (const workDir of [undefined, named, named]) {
    const response = await create(workDir)
    expect(response.status).toBe(201)
    const { sessionId } = await response.json() as { sessionId: string }
    const summary = await fetch(base + '/api/sessions/' + sessionId + '/summary', { headers })
    expect(await summary.json()).toMatchObject({ workDir: workDir ?? project })
  }
  for (const dir of [sandbox.home, join(project, '.private'), join(named, 'nested')])
    expect((await create(dir)).status).toBe(400)
  expect((await create(project, { worktree: true })).status).toBe(400)
  if (process.platform !== 'win32') {
    const link = join(project, 'link')
    await symlink(sandbox.home, link)
    expect((await create(link)).status).toBe(400)
  }
  for (const path of ['mobile-status', 'recent-projects'])
    expect((await fetch(base + '/api/sessions/' + path, { headers })).status).toBe(200)
})

async function expectInvalidPhoneProject(sessionId: string) {
  await expect(ensureCliSessionStartedForControl(sessionId, new URL(base))).rejects.toMatchObject({ code: 'WORKDIR_INVALID' })
  expect(conversationService.hasSession(sessionId)).toBe(false)
}

test('a missing or unreadable phone session never starts a CLI in the app home', async () => {
  const { sessionId, filePath } = await createPhoneSession([])
  const start = spyOn(conversationService, 'startSession').mockRejectedValue(new Error('unexpected CLI start'))
  const read = spyOn(sessionService, 'getSessionWorkDir')
  try {
    await expectInvalidPhoneProject(crypto.randomUUID())
    read.mockRejectedValueOnce(new Error('fixture: project metadata unavailable'))
    await expectInvalidPhoneProject(sessionId)
    await writeFile(filePath, JSON.stringify({ type: 'custom-title', customTitle: 'No recorded directory' }) + '\n')
    await expectInvalidPhoneProject(sessionId)
    expect(start).not.toHaveBeenCalled()
  } finally {
    read.mockRestore()
    start.mockRestore()
  }
})

test('the ordinary desktop still uses its home when the session has no saved directory', async () => {
  const sessionId = crypto.randomUUID()
  const stop = new Error('fixture: captured desktop start')
  const start = spyOn(conversationService, 'startSession').mockRejectedValue(stop)
  try {
    process.execPath = execPath
    await expect(ensureCliSessionStartedForControl(sessionId, new URL(base))).rejects.toBe(stop)
    expect(start.mock.calls[0]?.[1]).toBe(homedir())
  } finally {
    process.execPath = executable
    start.mockRestore()
  }
})

test('phone startup neither recreates a missing project nor follows its replacement link', async () => {
  const workDir = join(project, 'original')
  const { sessionId, filePath } = await createPhoneSession([], workDir)
  const before = await readFile(filePath, 'utf8')
  const moved = join(project, 'moved')
  await rename(workDir, moved)
  await expectInvalidPhoneProject(sessionId)
  await expect(lstat(workDir)).rejects.toMatchObject({ code: 'ENOENT' })
  if (process.platform !== 'win32') {
    await symlink(moved, workDir)
    await expectInvalidPhoneProject(sessionId)
  }
  expect(await readFile(filePath, 'utf8')).toBe(before)
})

test('phone resume rejects a conflicting project before launching in a previous transcript cwd', async () => {
  const other = join(project, 'elsewhere')
  await mkdir(other)
  for (const metadata of [
    { workDir: sandbox.home }, { workDir: other }, { workDir: project, repository: { worktree: true } },
  ]) {
    const { sessionId, filePath } = await createPhoneSession([
      { type: 'user', parentUuid: null, message: { role: 'user', content: 'original turn' } },
      { type: 'session-meta', ...metadata },
    ])
    const before = await readFile(filePath, 'utf8')
    await expectInvalidPhoneProject(sessionId)
    expect(await readFile(filePath, 'utf8')).toBe(before)
  }
})

function openSocket(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new BunSocket(base.replace('http:', 'ws:') + path, { headers })
    socket.onopen = () => {
      socket.close()
      resolve()
    }
    socket.onerror = () => reject(new Error('WebSocket upgrade rejected'))
  })
}

test('SDK upgrades require the process bearer and the owner of the exact session together', async () => {
  const token = crypto.randomUUID()
  const path = '/sdk/' + instanceId + '?token=' + token
  const authorize = spyOn(conversationService, 'authorizeSdkConnection')
    .mockImplementation((id, key) => id === instanceId && key === token)
  try {
    expect((await fetch(base + path)).status).toBe(401)
    await openSocket(path)
    for (const invalid of [path.replace(token, credential), path.replace(instanceId, crypto.randomUUID()), path + '&token=extra']) {
      expect((await fetch(base + invalid, { headers })).status).toBe(401)
    }
  } finally {
    authorize.mockRestore()
  }
})

test('only the authenticated messages proxy reaches the loopback provider with its own key', async () => {
  const received: Headers[] = []
  const upstream = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      received.push(request.headers)
      return Response.json({ id: 'msg_fixture', type: 'message', role: 'assistant', content: [] })
    },
  })
  try {
    const response = await fetch(base + '/api/providers', {
      method: 'POST', headers,
      body: JSON.stringify({
        presetId: 'custom', name: 'Mobile fixture', apiKey: 'mock-upstream', apiFormat: 'anthropic',
        authStrategy: 'api_key', supportsNestedToolResultMedia: false,
        baseUrl: 'http://127.0.0.1:' + upstream.port,
        models: { main: 'mock', haiku: 'mock', sonnet: 'mock', opus: 'mock' },
      }),
    })
    expect(response.status).toBe(201)
    const { provider } = await response.json() as { provider: { id: string } }
    const path = base + '/proxy/providers/' + provider.id + '/v1/messages'
    const body = JSON.stringify({ model: 'mock', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] })
    expect((await fetch(path, { method: 'POST', body })).status).toBe(401)
    expect((await fetch(path, { method: 'POST', headers: { Authorization: 'Bearer model-key' }, body })).status).toBe(401)
    expect(received).toHaveLength(0)
    expect((await fetch(path, { method: 'POST', headers, body })).status).toBe(200)
    expect(received).toHaveLength(1)
    expect(received[0]!.get('x-api-key')).toBe('mock-upstream')
    expect([...received[0]!.values()].join(' ')).not.toContain(credential)
  } finally {
    await upstream.stop(true)
  }
})

test.skipIf(process.platform === 'win32')('the sidecar starts a default project and resumes a named project through RemoteIO', async () => {
  expect(resolveClaudeCliLauncher()?.command).toBe(executable)
  const created = await fetch(base + '/api/sessions', {
    method: 'POST', headers, body: JSON.stringify({ workDir: project }),
  })
  expect(created.status).toBe(201)
  const { sessionId } = await created.json() as { sessionId: string }
  expect((await fetch(base + '/api/sessions', { headers })).status).toBe(200)
  expect((await fetch(base + '/api/sessions/' + sessionId + '/messages?media=ref', { headers })).status).toBe(200)
  await openSocket('/ws/' + sessionId + '?media=ref')
  const named = join(project, '周末 计划')
  const resumed = await createPhoneSession([
    { type: 'user', parentUuid: null, message: { role: 'user', content: 'saved turn' } },
  ], named)

  // Emulate only the compiled entry point. ConversationService supplies the command,
  // cwd and credentials, and the child uses the real CLI transport.
  await writeFile(executable, '#!/bin/sh\nexec "$FIXTURE_BUN" --no-env-file --no-install "$CLAUDE_APP_ROOT/cli.ts" "$@"\n', { mode: 0o700 })
  await writeFile(join(sandbox.home, 'cli.ts'), `
    import assert from 'node:assert/strict'
    import { join } from 'node:path'
    const root = process.env.CLAUDE_APP_ROOT
    assert.deepEqual(process.argv.slice(2, 5), ['cli', '--app-root', root])
    const resume = process.env.ECHOFLOW_SESSION_ID === ${JSON.stringify(resumed.sessionId)}
    const cwd = resume ? ${JSON.stringify(named)} : join(root, 'project')
    if (resume) assert.equal(process.argv[process.argv.indexOf('--resume') + 1], process.env.ECHOFLOW_SESSION_ID)
    assert.equal(process.cwd(), cwd)
    assert.equal(process.env.CALLER_DIR, cwd)
    await import(${JSON.stringify(new URL('../../../preload.ts', import.meta.url).href)})
    process.execPath = join(root, 'libagentmates-sidecar.so')
    Bun.embeddedFiles = [new Blob(['compiled fixture'])]
    const { RemoteIO } = await import(${JSON.stringify(new URL('../../cli/remoteIO.ts', import.meta.url).href)})
    new RemoteIO(process.argv[process.argv.indexOf('--sdk-url') + 1])
  `)
  const attached = spyOn(conversationService, 'attachSdkConnection')
  try {
    const sdk = base.replace('http:', 'ws:') + '/sdk/' + sessionId + '?token=' + crypto.randomUUID()
    await conversationService.startSession(sessionId, project, sdk, { cliRuntimeId: 'bundled' })
    expect(attached.mock.calls.map(([id]) => id)).toEqual([sessionId])
    await ensureCliSessionStartedForControl(resumed.sessionId, new URL(base))
    expect(attached.mock.calls.map(([id]) => id)).toEqual([sessionId, resumed.sessionId])
    expect(conversationService.getSessionWorkDir(resumed.sessionId)).toBe(named)
  } finally {
    attached.mockRestore()
    await conversationService.stopAllSessionsAndWait(1_000)
  }
  expect(conversationService.getProcessIds()).toHaveLength(0)
}, 15_000)

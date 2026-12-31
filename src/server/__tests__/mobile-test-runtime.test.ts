import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { appendFile, lstat, mkdir, readFile, rename, rmdir, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createQualityGateSandbox, realUserConfigDir } from '../../../scripts/quality-gate/sandbox.js'
import { startMockLlmServer } from '../../../scripts/quality-gate/mock-llm/server.js'
import { resolveClaudeCliLauncher } from '../../utils/desktopBundledCli.js'
import { projectMemoryIdentity } from '../../memdir/projectMemory.js'
import { sanitizePath } from '../../utils/path.js'
import { withTimeout } from '../../utils/sleep.js'
import { handleStatusApi } from '../api/status.js'
import { createMobileRuntimeAccess } from '../localAccessAuth.js'
import { ApiError } from '../middleware/errorHandler.js'
import { conversationService } from '../services/conversationService.js'
import { cronScheduler } from '../services/cronScheduler.js'
import * as desktop from '../services/desktopCliLauncherService.js'
import { H5AccessService } from '../services/h5AccessService.js'
import { ProviderService } from '../services/providerService.js'
import { sessionService } from '../services/sessionService.js'
import { emitSessionTurnEvent } from '../services/sessionTurnEvents.js'
import * as handler from '../ws/handler.js'
import { startServer, stopServerRuntimeForShutdown } from '../serverRuntime.js'
import { ensureCliSessionStartedForControl } from '../ws/handler.js'
import { StandaloneIm } from '../services/standaloneIm.js'
import { phoneWorkflowRecording } from './fixtures/phoneWorkflow.js'

const original = { ...process.env }
const execPath = process.execPath
const embedded = Bun.embeddedFiles
const BunSocket = WebSocket as typeof WebSocket & { new(url: string, options: Bun.WebSocketOptions): WebSocket }
const providerPort = ProviderService.getServerPort()
const instanceId = crypto.randomUUID()
const credential = crypto.randomUUID()
const headers = { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' }
const forwardedHeaders: Record<string, string>[] = [
  { Origin: 'https://other.invalid' },
  { 'X-Forwarded-For': '192.0.2.1' },
]
let sandbox: ReturnType<typeof createQualityGateSandbox>
let project: string
let executable: string
let server: ReturnType<typeof startServer>
let serverPort: number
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
  let listener: typeof server | undefined
  try {
    listener = startServer(0, '127.0.0.1')
    const port = listener.port
    if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Expected a bound TCP port for the mobile server')
    }
    server = listener
    serverPort = port
    base = 'http://127.0.0.1:' + serverPort
    desktopStarts = install.mock.calls.length + schedule.mock.calls.length
  } catch (error) {
    await listener?.stop(true)
    throw error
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

test('a phone process cannot own standalone messaging workers', async () => {
  const channels = new StandaloneIm(base)
  let unexpected: typeof server | undefined
  try {
    expect(() => { unexpected = startServer(0, '127.0.0.1', undefined, channels) }).toThrow(/standalone messaging/i)
  } finally {
    await unexpected?.stop(true)
    await channels.close()
  }
})

test('mobile status reports a completed chat and excludes stopped or failed results', async () => {
  const completed = crypto.randomUUID()
  const stopped = crypto.randomUUID()
  const failed = crypto.randomUUID()
  emitSessionTurnEvent({ type: 'stopped', sessionId: stopped })
  for (const sessionId of [stopped, failed, completed]) {
    emitSessionTurnEvent({ type: 'output', sessionId, message: {
      type: 'result', uuid: crypto.randomUUID(), is_error: sessionId === failed, result: 'fixture',
    } })
  }
  const deadline = Date.now() + 1500
  let results: { id: string; terminalOutcome?: string; completedAt?: number }[]
  do {
    const response = await fetch(base + '/api/sessions/mobile-status', { headers })
    expect(response.status).toBe(200)
    results = (await response.json()).sessions
    if (results.some(row => row.id === completed)) break
    await Bun.sleep(20)
  } while (Date.now() < deadline)
  expect(results.find(row => row.id === completed)).toMatchObject({
    terminalOutcome: 'completed', completedAt: expect.any(Number),
  })
  expect(results.some(row => (row.id === stopped || row.id === failed) && row.completedAt)).toBe(false)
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

test('only the authenticated mobile status receipt adds process RSS and a sampling failure keeps verification usable', async () => {
  const rssBytes = 48 * 1024 * 1024
  const rss = spyOn(process.memoryUsage, 'rss').mockReturnValue(rssBytes)
  try {
    const url = new URL('/api/status', base)
    const ordinary = await handleStatusApi(new Request(url), url, ['api', 'status'])
    const health = { status: 'ok', version: expect.any(String), uptime: expect.any(Number) }
    expect(await ordinary.json()).toEqual(health)
    expect(rss).not.toHaveBeenCalled()
    const response = await fetch(url, { headers })
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.json()).toEqual({ ...health, instanceId, rssBytes })

    rss.mockImplementation(() => { throw new Error('private sampling failure') })
    const unavailable = await fetch(url, { headers })
    expect(await unavailable.json()).toEqual({ ...health, instanceId })
  } finally {
    rss.mockRestore()
  }
})

test('mobile storage preview requires a local launch receipt and accepts no paths', async () => {
  const url = new URL('/api/status?storagePreview=' + instanceId, base)
  const ordinary = await handleStatusApi(new Request(url), url, ['api', 'status'])
  expect(await ordinary.json()).toEqual({ status: 'ok', version: expect.any(String), uptime: expect.any(Number) })
  const { token } = await new H5AccessService().enable()
  for (const authorization of ['', 'Bearer model-key', 'Bearer pet-key', 'Bearer ' + token]) {
    expect((await fetch(url, { headers: { Authorization: authorization } })).status).toBe(401)
  }
  for (const extra of forwardedHeaders) {
    expect((await fetch(url, { headers: { ...headers, ...extra } })).status).toBe(403)
  }
  expect((await fetch(url, { method: 'POST', headers })).status).toBe(404)
  expect((await fetch(url.href + '&localToken=' + credential, { headers })).status).toBe(401)
  for (const query of ['path=/tmp', 'root=project', 'storagePreview=' + instanceId]) {
    expect((await fetch(url.href + '&' + query, { headers })).status).toBe(400)
  }
  expect((await fetch(base + '/api/status?path=/tmp', { headers })).status).toBe(400)
  expect((await fetch(base + '/api/status?storagePreview=' + crypto.randomUUID(), { headers })).status).toBe(409)
  try {
    process.env.ECHOFLOW_MOBILE_INSTANCE = crypto.randomUUID()
    expect((await fetch(url, { headers })).status).toBe(409)
    process.env.ECHOFLOW_MOBILE_INSTANCE = instanceId
    process.env.CLAUDE_APP_ROOT = project
    expect((await fetch(url, { headers })).status).toBe(503)
    expect(await (await fetch(base + '/api/status', { headers })).json()).toMatchObject({ status: 'ok', instanceId })
  } finally {
    process.env.ECHOFLOW_MOBILE_INSTANCE = instanceId
    process.env.CLAUDE_APP_ROOT = sandbox.home
  }
})

test('mobile storage preview counts only managed regular files and leaves old data intact', async () => {
  const url = base + '/api/status?storagePreview=' + instanceId
  const initial = await fetch(url, { headers })
  expect(initial.headers.get('Cache-Control')).toBe('no-store')
  const first = await initial.json()
  if (process.platform !== 'linux' && process.platform !== 'android') {
    expect(first.storagePreview).toEqual({ project: 'unavailable', config: 'unavailable' })
    return
  }
  expect(first).toEqual({ status: 'ok', instanceId, storagePreview: { project: 0, config: expect.any(Number) } })
  const notes = join(project, '预览')
  const history = join(sandbox.configDir, 'projects', 'preview-fixture')
  const outside = join(sandbox.home, 'unmanaged')
  await mkdir(join(notes, '.claude'), { recursive: true })
  await mkdir(history, { recursive: true })
  await mkdir(outside)
  const settings = '{"theme":"dark","future":{"unknown":true}}' + '\n'
  const chat = '{"type":"user","message":{"content":"旧消息"}}' + '\n'
  const settingsPath = join(notes, '.claude', 'settings.json')
  const chatPath = join(history, 'legacy.jsonl')
  await writeFile(settingsPath, settings)
  await writeFile(chatPath, chat)
  await writeFile(join(outside, 'unrelated'), 'outside the managed trees')
  await symlink(outside, join(notes, 'external'))
  await symlink(chatPath, join(notes, 'file-link'))
  await symlink(project, join(notes, 'loop'))
  try {
    const receipt = await (await fetch(url, { headers })).json()
    expect(receipt).toEqual({
      status: 'ok', instanceId,
      storagePreview: { project: Buffer.byteLength(settings), config: first.storagePreview.config + Buffer.byteLength(chat) },
    })
    expect(await readFile(settingsPath, 'utf8')).toBe(settings)
    expect(await readFile(chatPath, 'utf8')).toBe(chat)
    expect(await readFile(join(outside, 'unrelated'), 'utf8')).toBe('outside the managed trees')
    expect((await lstat(join(notes, 'external'))).isSymbolicLink()).toBe(true)

    await mkdir(join(notes, ...Array(30).fill('deep')), { recursive: true })
    const limited = await (await fetch(url, { headers })).json()
    expect(limited.storagePreview).toEqual({ project: 'limit', config: receipt.storagePreview.config })
  } finally {
    await rename(notes, join(sandbox.home, 'preview-notes'))
    await rename(history, join(sandbox.home, 'preview-history'))
  }

  const saved = join(sandbox.home, 'preview-original')
  await rename(project, saved)
  try {
    await symlink(outside, project)
    try {
      const linked = await (await fetch(url, { headers })).json()
      expect(linked.storagePreview).toEqual({ project: 'unavailable', config: first.storagePreview.config })
      expect((await lstat(project)).isSymbolicLink()).toBe(true)
    } finally {
      await rename(project, join(sandbox.home, 'preview-link'))
    }
  } finally {
    await rename(saved, project)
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
    '/api/remote-host/grants', '/api/scheduled-task-tools', '/api/sessions/recent-projects/messages', '/local-file/test',
    '/ws/extra/' + instanceId, '/sdk/extra/' + instanceId, '/m/', '/callback',
  ]) {
    expect((await fetch(base + path, { headers })).status, path).toBe(404)
  }
  for (const path of ['/api/status', '/api/mobile-test/result', '/api/providers/test', '/api/remote-host/im/reconnect']) {
    expect((await fetch(base + path, { method: 'POST', headers })).status).toBe(404)
  }
})

test('mobile API errors are JSON and local credentials do not authorize forwarded requests', async () => {
  const unauthenticated = await fetch(base + '/api/status')
  expect(await unauthenticated.json()).toMatchObject({ error: 'Unauthorized' })
  for (const extra of forwardedHeaders) {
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
    return access.reject(new Request(url, { method, headers }), url, '127.0.0.1', serverPort)
  }
  for (const [method, paths] of Object.entries({
    GET: ['/api/status', '/ws/' + id, '/sdk/' + id + '?token=fixture',
      '/api/settings/user', '/api/models', '/api/providers/auth-status', '/api/sessions/live-status',
      '/api/sessions/project-history', '/api/sessions/prompt-history', session, session + '/chat/status',
      '/api/tasks/lists/' + id, '/api/workflows/session-runs/' + id, session + '/trajectory',
      session + '/background-tasks', session + '/background-tasks/shell-1/output',
      session + '/subagents/by-tool/call_1?taskId=agent-1', session + '/subagents/by-agent/agent-1',
      session + '/workspace/stat', session + '/workspace/search', session + '/tool-images/call-1/0'],
    POST: ['/proxy/v1/messages', '/proxy/providers/fixture/v1/messages', session + '/discard-placeholder',
      '/api/providers', '/api/providers/' + id + '/activate', '/api/sessions', '/api/sessions/prompt-history', '/api/themes/apply'],
    PUT: ['/api/settings/user', '/api/models/current', '/api/providers/reorder', '/api/providers/' + id],
    PATCH: [session, session + '/archive'],
    DELETE: [session, '/api/providers/' + id],
  })) {
    for (const path of paths) expect(rejection(method, path), path).toBeNull()
  }
  for (const path of [
    '/api/models/catalog', session + '/discard-placeholder/extra', '/api/sessions/other/discard-placeholder', '/api/teams/a%2Fb/plan',
    '/api/scheduled-tasks/invalid/run', '/proxy/providers/x/v1/messages/extra',
    '/api/providers/settings', '/api/providers/official', '/api/settings/project', '/api/remote-host',
    '/api/search', '/api/search/sessions/extra',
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

test('the phone reads local totals and round-trips a versioned project memory under its own app root', async () => {
  const usage = await fetch(base + '/api/activity-stats/7d', { headers })
  expect(usage.status).toBe(200)
  expect((await usage.json()).range).toBe('7d')
  const outside = await fetch(base + '/api/memory/projects?cwd=' + encodeURIComponent(sandbox.home), { headers })
  expect(outside.status).toBe(400)
  const projectId = sanitizePath(project)
  const path = 'MEMORY.md'
  const endpoint = base + '/api/memory/file'
  const save = (patch: Record<string, unknown>) => fetch(endpoint, {
    method: 'PUT', headers, body: JSON.stringify({ projectId, path, ...patch }),
  })
  expect((await save({ content: 'first', createOnly: true })).status).toBe(200)
  const projects = await fetch(base + '/api/memory/projects?cwd=' + encodeURIComponent(project), { headers })
  expect((await projects.json()).projects).toContainEqual(expect.objectContaining({ id: projectId, isCurrent: true }))
  const read = async () => (await (await fetch(endpoint + '?' + new URLSearchParams({ projectId, path }), { headers })).json()).file
  const initial = await read()
  const version = { expectedUpdatedAt: initial.updatedAt, expectedBytes: initial.bytes, expectedRevision: initial.revision }
  expect((await save({ ...version, content: 'second' })).status).toBe(200)
  expect((await save({ ...version, content: 'stale' })).status).toBe(409)
  expect((await read()).content).toBe('second')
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

test('a cancelled first turn discards only its unused placeholder, never a session with history', async () => {
  const created = await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ workDir: project }) })
  expect(created.status).toBe(201)
  const { sessionId } = await created.json() as { sessionId: string }
  const { filePath } = (await sessionService.findSessionFile(sessionId))!
  const discard = base + '/api/sessions/' + sessionId + '/discard-placeholder'
  expect((await fetch(discard, { method: 'POST' })).status).toBe(401)
  for (const method of ['GET', 'PATCH', 'PUT', 'DELETE']) {
    expect((await fetch(discard, { method, headers })).status).toBe(404)
  }
  const discarded = await fetch(discard, { method: 'POST', headers })
  expect(discarded.status).toBe(200)
  expect(await discarded.json()).toEqual({ ok: true })
  expect(await sessionService.findSessionFile(sessionId)).toBeFalsy()
  await expect(lstat(filePath)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await fetch(discard, { method: 'POST', headers })).status).toBe(409)

  const saved = await createPhoneSession([{ type: 'user', message: { role: 'user', content: 'keep this turn' } }])
  const history = await readFile(saved.filePath, 'utf8')
  expect((await fetch(saved.session + '/discard-placeholder', { method: 'POST', headers })).status).toBe(409)
  expect(await readFile(saved.filePath, 'utf8')).toBe(history)
})

test('phone project history and memory keep named directories separate inside a parent repository', async () => {
  const marker = join(project, '.git')
  await mkdir(marker)
  try {
    const projects = await Promise.all(['Alpha', 'Beta'].map(async name => {
      const workDir = join(project, name)
      const session = await createPhoneSession([
        { type: 'user', message: { role: 'user', content: 'Notes for ' + name } },
      ], workDir)
      const { id: projectId } = projectMemoryIdentity(workDir)
      const saved = await fetch(base + '/api/memory/file', {
        method: 'PUT', headers, body: JSON.stringify({ projectId, path: 'MEMORY.md', content: name, createOnly: true }),
      })
      expect(saved.status).toBe(200)
      return { ...session, workDir, projectId }
    }))
    for (const { workDir, session, sessionId, projectId } of projects) {
      const summary = await fetch(session + '/summary', { headers })
      expect(await summary.json()).toMatchObject({ workDir, projectRoot: workDir })
      const history = await fetch(base + '/api/sessions/project-history?projectRoot=' + encodeURIComponent(workDir), { headers })
      expect((await history.json()).sessions).toMatchObject([{ id: sessionId, projectRoot: workDir }])
      const memories = await fetch(base + '/api/memory/projects?cwd=' + encodeURIComponent(workDir), { headers })
      const current = (await memories.json()).projects.filter((item: { isCurrent: boolean }) => item.isCurrent)
      expect(current).toMatchObject([{ id: projectId, label: workDir }])
    }
  } finally {
    await rmdir(marker)
  }
})

test('phone search finds a reply in a conversation and keeps its history through archive and restore', async () => {
  const { session, sessionId } = await createPhoneSession([
    { type: 'user', message: { role: 'user', content: 'Plan the journey' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '周六早上出发' }] } },
  ])
  const search = await fetch(base + '/api/search/sessions', {
    method: 'POST', headers, body: JSON.stringify({ query: '周六早上', matchesPerSession: 1 }),
  })
  expect(search.status).toBe(200)
  expect(await search.json()).toMatchObject({
    results: [{ sessionId, matches: [{ role: 'assistant', snippet: expect.stringContaining('周六早上') }] }],
  })
  for (const archived of [true, false]) {
    const response = await fetch(session + '/archive', { method: 'PATCH', headers, body: JSON.stringify({ archived }) })
    expect(await response.json()).toMatchObject({ success: true, archived })
    for (const filter of [true, false]) {
      const page = await fetch(base + '/api/sessions?archived=' + filter, { headers })
      const { sessions } = await page.json() as { sessions: { id: string }[] }
      expect(sessions.some(row => row.id === sessionId)).toBe(filter === archived)
    }
  }
  const history = await fetch(session + '/messages', { headers })
  expect(await history.text()).toContain('周六早上出发')
})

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

test.each(['completed snapshot', 'successful Write'])('phone diffs without git separate a %s from later workspace edits', async evidence => {
  const { session, sessionId, filePath, targetMessageId, replyId } = await createPhoneNote()
  const bin = join(sandbox.home, 'diff-bin-' + sessionId)
  await mkdir(bin)
  const originalPath = process.env.PATH
  try {
    process.env.PATH = bin
    const get = async (path: string) => {
      const response = await fetch(session + path, { headers })
      expect(response.status).toBe(200)
      return response.json()
    }
    const turn = '/turn-checkpoints/diff?' + new URLSearchParams({
      targetUserMessageId: targetMessageId, userMessageIndex: '1', path: 'note.txt',
    })
    const current = '/workspace/diff?path=note.txt'
    expect(await get('/workspace/status')).toMatchObject({
      state: 'ok', isGitRepo: false, changedFiles: [{ path: 'note.txt', status: 'added' }],
    })
    expect(await get(current)).toMatchObject({ state: 'ok', diff: expect.stringContaining('+phone note') })
    expect(await get(turn)).toMatchObject({ state: 'ok', diff: expect.stringContaining('+phone note') })
    expect(await get(turn + '&frozen=true')).toMatchObject({ state: 'missing', path: 'note.txt' })
    const note = join(project, 'note.txt')
    const recorded = { available: true, filesChanged: [note] }
    const frozenList = '/turn-checkpoints?frozen=true'
    expect(await get('/turn-checkpoints')).toMatchObject({ checkpoints: [{ code: recorded }] })
    expect(await get(frozenList)).toMatchObject({ checkpoints: [{ code: { available: false, filesChanged: [] } }] })

    if (evidence === 'completed snapshot') {
      const snapshots = await sessionService.getSessionFileHistorySnapshots(sessionId)
      const snapshot = snapshots.find(entry => entry.messageId === targetMessageId)
      expect(snapshot).toBeDefined()
      const backups = join(sandbox.configDir, 'file-history', sessionId)
      await mkdir(backups, { recursive: true })
      await writeFile(join(backups, 'completed-note'), 'phone note\n')
      await appendFile(filePath, JSON.stringify({
        type: 'file-history-snapshot', messageId: targetMessageId, isSnapshotUpdate: true,
        snapshot: {
          ...snapshot,
          completedFileBackups: { 'note.txt': { backupFileName: 'completed-note', version: 1, backupTime: new Date() } },
        },
      }) + '\n')
    } else {
      await appendFile(filePath, JSON.stringify({
        type: 'user', uuid: crypto.randomUUID(), parentUuid: replyId, sessionId, cwd: project, timestamp: new Date(),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'write-1', content: 'File created' }] },
      }) + '\n')
    }
    await writeFile(note, 'later edit\n')
    expect(await get(frozenList)).toMatchObject({ checkpoints: [{ code: recorded }] })
    const frozen = await get(turn + '&frozen=true')
    expect(frozen).toMatchObject({ state: 'ok', diff: expect.stringContaining('+phone note') })
    expect(frozen).not.toMatchObject({ diff: expect.stringContaining('later edit') })
    expect(await get(current)).toMatchObject({ state: 'ok', diff: expect.stringContaining('+later edit') })
  } finally {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
  }
})

test('phone chat can read recorded changes in a plain project and fork at a saved message', async () => {
  const { sessionId, session, targetMessageId } = await createPhoneNote()

  const checkpoint = await fetch(session + '/turn-checkpoints/diff?targetUserMessageId=' + targetMessageId + '&path=note.txt', { headers })
  expect(checkpoint.status).toBe(200)
  expect(await checkpoint.json()).toMatchObject({
    target: { targetUserMessageId: targetMessageId }, path: 'note.txt', state: 'ok', diff: expect.stringContaining('+phone note'),
  })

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

test('local phone settings require the launch bearer and a direct request to the mobile listener', async () => {
  const url = base + '/api/settings/user?localPhone=true'
  const { token } = await new H5AccessService().enable()
  const file = join(sandbox.configDir, 'settings.json')
  const before = await readFile(file, 'utf8').catch(() => null)
  const mutation = { method: 'PUT', body: JSON.stringify({ leanModeEnabled: true }) }
  for (const Authorization of ['', 'Bearer model-key', 'Bearer pet-key', 'Bearer ' + token]) {
    const fakeHeaders = { ...headers, Authorization, 'X-Local-Phone': 'true' }
    expect((await fetch(url, { headers: fakeHeaders })).status).toBe(401)
    expect((await fetch(url, { ...mutation, headers: fakeHeaders })).status).toBe(401)
  }
  expect((await fetch(url + '&localToken=' + credential, { ...mutation, headers })).status).toBe(401)
  for (const extra of forwardedHeaders) {
    expect((await fetch(url, { ...mutation, headers: { ...headers, ...extra } })).status).toBe(403)
  }
  expect(await readFile(file, 'utf8').catch(() => null)).toBe(before)
})

test('local phone settings use the desktop runtime fields and retain private network and future values', async () => {
  const url = base + '/api/settings/user'
  const put = (patch: object) => fetch(url, { headers, method: 'PUT', body: JSON.stringify(patch) })
  const file = join(sandbox.configDir, 'settings.json')
  const originalSettings = await readFile(file, 'utf8').catch(() => '{}')
  const proxy = { mode: 'manual', url: 'http://fixture:secret@localhost:7777' }
  const customWords = ['private word', 'word two']
  const localRedaction = { enabled: true, personalInfo: true, customWords }
  try {
    await writeFile(file, JSON.stringify({
      ...JSON.parse(originalSettings),
      network: { proxy, future: 'retain network' },
      localRedaction: { enabled: false, future: 'retain redaction' },
      autoQuestion: { enabled: false, timeoutMinutes: 5, future: 'retain question' },
      future: 'retain top level',
    }))
    const runtime = {
      leanModeEnabled: true, agentTeamsEnabled: false, autoDreamEnabled: false,
      autoCompactPercent: 27, outputLimitRetry: 'off', maxConcurrentSubagents: 3,
      skipWebFetchPreflight: false, autoQuestion: { enabled: true, timeoutMinutes: 10 },
    }
    const network = { aiRequestTimeoutMs: 43_000 }
    const results = await Promise.all([put(runtime), put({ network }), put({ localRedaction })])
    expect(results.map(response => response.status)).toEqual([200, 200, 200])
    const settings = await (await fetch(url, { headers })).json()
    expect(settings).toMatchObject(runtime)
    expect(settings.localRedaction).toEqual(localRedaction)
    expect(settings.network).toEqual(network)
    expect(settings.autoQuestion).toEqual(runtime.autoQuestion)
    expect(settings).not.toHaveProperty('future')
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      ...runtime, future: 'retain top level',
      network: { ...network, proxy, future: 'retain network' },
      localRedaction: { ...localRedaction, future: 'retain redaction' },
      autoQuestion: { ...runtime.autoQuestion, future: 'retain question' },
    })
    expect((await put({ autoCompactPercent: null, maxConcurrentSubagents: null })).status).toBe(200)
    const before = await readFile(file, 'utf8')
    for (const patch of [
      { network: { ...network, proxy } }, { network: { aiRequestTimeoutMs: 29_999 } },
      { network: { aiRequestTimeoutMs: 2_147_483_648 } }, { network: { aiRequestTimeoutMs: '60000' } },
      { localRedaction: { ...localRedaction, customWords: [false] } },
      { localRedaction: { ...localRedaction, customWords: Array(101).fill('word') } },
      { localRedaction: { ...localRedaction, future: true } }, { localRedaction: { enabled: true } },
      { agentTeamsEnabled: 1 }, { autoDreamEnabled: 1 }, { autoCompactPercent: 101 },
      { outputLimitRetry: 'on-demand' }, { maxConcurrentSubagents: -1 }, { skipWebFetchPreflight: 'no' },
      { leanModeEnabled: false, cleanupPeriodDays: 0 }, { webSearch: { mode: 'auto' } },
    ]) {
      expect((await put(patch)).status).toBe(400)
    }
    expect(await readFile(file, 'utf8')).toBe(before)
  } finally {
    await writeFile(file, originalSettings)
  }
})

test('phone lists use the first attachment caption or filename before truncating long titles', async () => {
  const upload = join(sandbox.configDir, 'uploads', crypto.randomUUID(), crypto.randomUUID() + '-notes 1.txt')
  const file = '@"' + upload + '"'
  for (const [content, title] of [
    [file + ' Review these notes', 'Review these notes'],
    [file + ' Please analyze the attached files.', 'notes 1.txt'],
    ['@"docs/notes.txt" review', '@"docs/notes.txt" review'],
  ]) {
    const { sessionId, session } = await createPhoneSession([{ type: 'user', message: { role: 'user', content } }])
    expect(await (await fetch(session + '/summary', { headers })).json()).toMatchObject({ title })
    const list = await (await fetch(base + '/api/sessions', { headers })).json()
    expect(list.sessions.find((item: { id: string }) => item.id === sessionId)).toMatchObject({ title })
  }
})

test('phone activity reads the current team and its member output through the native client routes', async () => {
  const { sessionId } = await createPhoneSession([])
  const worker = await createPhoneSession([{ type: 'user', message: { role: 'user', content: 'Inspect notes' } }])
  const name = 'phone-team'
  const agentId = 'reader@' + name
  const directory = join(sandbox.configDir, 'teams', name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'config.json'), JSON.stringify({
    name, createdAt: Date.now() - 60_000, leadAgentId: 'lead', leadSessionId: sessionId,
    members: [
      { name: 'lead', agentId: 'lead', sessionId, cwd: project },
      { name: 'reader', agentId, sessionId: worker.sessionId, cwd: project },
    ],
  }))
  const url = base + '/api/teams/session/' + sessionId
  expect(await (await fetch(url + '/plan', { headers })).json()).toMatchObject({ plan: null })
  const timeline = await fetch(url + '/workbench', { headers })
  expect(timeline.status).toBe(200)
  const data = await timeline.json()
  expect(data).toMatchObject({ sessionId, teamName: name, source: 'live' })
  const member = base + '/api/teams/' + name + '/members/' + encodeURIComponent(agentId)
  const query = new URLSearchParams({ leadSessionId: sessionId, incarnationId: data.incarnationId })
  const output = await fetch(member + '/transcript?' + query, { headers })
  expect(output.status).toBe(200)
  expect(await output.json()).toMatchObject({ messages: [{ type: 'user' }] })
  expect((await fetch(member + '/messages', { method: 'POST', headers })).status).toBe(404)
  expect((await fetch(member.replace(name, '..%2Fother') + '/transcript', { headers })).status).toBe(404)
  const { ensureTeamDraft, submitTeamPlan } = await import('../../utils/swarm/teamPlanStore.js')
  const runtime = { providerId: 'fixture', modelId: 'test' }
  const draft = await ensureTeamDraft(name, sessionId, runtime, {
    agentCatalog: { general: { systemPrompt: 'Review the project' } },
    members: [{ id: 'reviewer', name: 'reviewer', agentType: 'general', prompt: 'Read', runtime }],
    tasks: [{ id: 't1', subject: 'Check notes', ownerId: 'reviewer', dependencies: [] }],
  })
  const identity = { sessionId, planId: draft.planId, incarnationId: draft.incarnationId }
  const pending = await submitTeamPlan(name, { ...identity, expectedRevision: draft.revision })
  const plan = base + '/api/teams/' + name + '/plan'
  const patch = { ...identity, expectedRevision: pending.revision, tasks: [{ id: 't1', ownerId: 'reviewer' }] }
  const edit = () => fetch(plan, { method: 'PATCH', headers, body: JSON.stringify(patch) })
  const edited = await edit()
  expect(edited.status).toBe(200)
  expect((await edit()).status).toBe(409)
  const editedPlan = (await edited.json()).plan
  const feedback = { ...identity, expectedRevision: editedPlan.revision, requestId: 'phone-return', feedback: 'Include tests' }
  const returned = await fetch(plan + '/return', { method: 'POST', headers, body: JSON.stringify(feedback) })
  expect(await returned.json()).toMatchObject({ plan: { state: 'draft' } })
  for (const action of ['approve', 'cancel', 'retry', 'end', 'pause', 'resume'])
    expect((await fetch(plan + '/' + action, { method: 'POST', headers, body: '{}' })).status).toBe(400)
  expect((await fetch(plan + '/approve/extra', { headers, method: 'POST' })).status).toBe(404)
})

test('phone schedules only use app projects and the existing session executor', async () => {
  const url = base + '/api/scheduled-tasks'
  const post = (body: object) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
  const schedule = { kind: 'cron', expression: '0 9 * * *', timeZone: 'Asia/Shanghai' }
  const input = { prompt: 'Summarize the notes', schedule, execution: { kind: 'new-session' } }
  expect((await fetch(url)).status).toBe(401)
  expect((await fetch(url + '/notification-capabilities', { headers })).status).toBe(404)
  expect((await fetch(url + '/runs', { headers, method: 'POST' })).status).toBe(404)
  for (const invalid of [
    { providerId: crypto.randomUUID() }, { providerId: null },
    { execution: undefined }, { folderPath: sandbox.home }, { useWorktree: true },
    { permissionMode: 'bypassPermissions' }, { notification: { enabled: true, channels: ['desktop'] } },
    { execution: { kind: 'session', targetSessionId: 'invalid' } },
  ]) expect((await post({ ...input, ...invalid })).status).toBe(400)

  const { sessionId } = await createPhoneSession([])
  const other = join(project, 'rescheduled')
  await mkdir(other)
  const changed = await createPhoneSession([{ type: 'session-meta', workDir: other }])
  const mismatched = await post({ ...input, execution: { kind: 'session', targetSessionId: changed.sessionId } })
  expect(mismatched.status).toBe(400)
  const target = await post({ ...input, execution: { kind: 'session', targetSessionId: sessionId } })
  expect(target.status).toBe(201)
  const { task } = await target.json()
  expect(task.execution.targetSessionId).toBe(sessionId)
  expect((await fetch(base + '/api/sessions/' + sessionId, { headers, method: 'DELETE' })).status).toBe(200)
  expect((await fetch(url + '/' + task.id + '/run', { headers, method: 'POST' })).status).toBe(400)
  expect(await (await fetch(url + '/' + task.id + '/runs', { headers })).json()).toEqual({ runs: [] })
  expect((await fetch(url + '/' + task.id, { headers, method: 'DELETE' })).status).toBe(200)
})

test('phone schedules persist, resume after restart and deliver each occurrence once', async () => {
  const url = base + '/api/scheduled-tasks'
  const provider = await new ProviderService().addProvider({
    presetId: 'custom', name: 'Schedule fixture', baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture',
    apiFormat: 'anthropic', authStrategy: 'api_key',
    models: { main: 'phone-model', sonnet: 's', haiku: 'h', opus: 'o' },
  })
  const send = spyOn(handler, 'submitScheduledTaskTurn').mockImplementation(async (sessionId, _content, options) => {
    emitSessionTurnEvent({ type: 'output', sessionId, message: {
      type: 'system', subtype: 'session_message_receipt', message_id: options.messageId, status: 'consumed',
    } })
    emitSessionTurnEvent({ type: 'output', sessionId, message: { type: 'result', is_error: false, result: 'Phone notes' } })
    return { status: 'queued' }
  })
  const waitForRuns = async () => {
    for (let attempt = 0; attempt < 200 && cronScheduler.hasActiveWork(); attempt++) await Bun.sleep(10)
    expect(cronScheduler.hasActiveWork()).toBe(false)
  }
  const start = spyOn(cronScheduler, 'start')
  try {
    const input = {
      prompt: 'Summarize', execution: { kind: 'new-session' }, providerId: provider.id, model: 'phone-model',
      schedule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' }, notificationPolicy: 'none',
    }
    const created = await fetch(url, { headers, method: 'POST', body: JSON.stringify(input) })
    expect(created.status).toBe(201)
    const { task } = await created.json()
    expect(task).toMatchObject({ ...input, folderPath: project })
    expect(task.permissionMode).toBeUndefined()
    expect(start).toHaveBeenCalledTimes(1)
    const path = url + '/' + task.id
    const edit = (body: object) => fetch(path, { headers, method: 'PUT', body: JSON.stringify(body) })
    expect((await edit({ folderPath: sandbox.home })).status).toBe(400)
    expect((await edit({ enabled: false, expectedRevision: 1 })).status).toBe(200)
    expect((await edit({ enabled: true, expectedRevision: 1 })).status).toBe(409)
    expect((await edit({ enabled: true, expectedRevision: 2 })).status).toBe(200)
    expect((await fetch(path + '/run', { headers, method: 'POST' })).status).toBe(200)
    await waitForRuns()
    const runs = async () => (await (await fetch(path + '/runs', { headers })).json()).runs
    const [run] = await runs()
    expect(run).toMatchObject({ status: 'completed', output: 'Phone notes' })
    expect(await (await fetch(url + '/runs/' + run.id, { headers })).json()).toEqual({ run })
    expect(await (await fetch(url + '/runs?summaryOnly=true', { headers })).json()).toMatchObject({ runs: [{ id: run.id }] })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toBe(run.sessionId)
    const launch = await sessionService.getSessionLaunchInfo(run.sessionId)
    expect(launch?.workDir).toBe(project)
    expect(launch?.permissionMode).not.toBe('bypassPermissions')
    const updated = await edit({ schedule: { kind: 'once', timeZone: 'UTC', runAt: new Date(Date.now() + 60_000).toISOString() } })
    expect(updated.status).toBe(200)
    const { task: once } = await updated.json()
    await cronScheduler.stopAndWait()
    start.mockClear()
    await cronScheduler.resumeMobileTasks()
    expect(start).toHaveBeenCalledTimes(1)
    const due = new Date(once.nextRunAt)
    await Promise.all([cronScheduler.tick(due), cronScheduler.tick(due)])
    await waitForRuns()
    await cronScheduler.tick(due)
    await waitForRuns()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0]![2].messageId).not.toEqual(send.mock.calls[1]![2].messageId)
    expect(await runs()).toHaveLength(2)
    expect(await (await fetch(url, { headers })).json()).toMatchObject({ tasks: [{ scheduleState: 'completed' }] })
    expect((await fetch(path, { headers, method: 'DELETE' })).status).toBe(200)
    expect(await (await fetch(url, { headers })).json()).toEqual({ tasks: [] })
  } finally {
    send.mockRestore()
    start.mockRestore()
    await cronScheduler.stopAndWait()
  }
})

test('the local workspace browses installed extensions and uses the same project for Agent edits and chat', async () => {
  const cwd = join(project, 'Notes')
  const folder = join(cwd, '.claude', 'skills', 'proofread')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'SKILL.md'), '---\ndescription: Check text\n---\nRead my notes.')
  const get = (path: string, dir = cwd) => fetch(base + '/api/' + path +
    (path.includes('?') ? '&' : '?') + new URLSearchParams({ cwd: dir }), { headers })
  for (const path of ['skills', 'skills/detail?source=project&name=proofread', 'plugins', 'plugins/detail?id=missing', 'agents']) {
    expect((await get(path, sandbox.home)).status).toBe(400)
  }
  expect(await (await get('skills')).json()).toMatchObject({ skills: [
    { name: 'proofread', source: 'project', description: 'Check text' },
  ] })
  const skill = await get('skills/detail?source=project&name=proofread')
  expect(await skill.json()).toMatchObject({ detail: { files: [{ path: 'SKILL.md', body: 'Read my notes.' }] } })
  expect((await get('skills/detail?source=project&name=proofread', project)).status).toBe(404)
  expect(await (await get('plugins')).json()).toMatchObject({ plugins: [], marketplaces: [] })
  expect((await get('plugins/detail?id=missing')).status).toBe(404)
  expect((await fetch(base + '/api/plugins/reload', { method: 'POST', headers })).status).toBe(404)
  const agents = base + '/api/agents'
  const agent = { name: 'note-helper', description: 'Read notes', systemPrompt: 'Summarize my notes.', scope: 'project', cwd }
  const post = (input: object) => fetch(agents, { method: 'POST', headers, body: JSON.stringify(input) })
  expect((await fetch(agents, { method: 'POST', body: JSON.stringify(agent) })).status).toBe(401)
  expect((await post({ ...agent, cwd: sandbox.home })).status).toBe(400)
  const { mobileAgentEditing } = await (await get('agents')).json()
  expect(mobileAgentEditing).toEqual({ cwd, user: true, project: true })
  const created = await post(agent)
  expect(created.status).toBe(201)
  const { target } = (await created.json()).agent
  expect(target).toBe(join(cwd, '.claude', 'agents', 'note-helper.md'))
  const update = { cwd, target, scope: 'project', systemPrompt: 'Review my notes.' }
  const url = agents + '/note-helper'
  expect((await fetch(url, { method: 'PUT', headers, body: JSON.stringify(update) })).status).toBe(200)
  expect((await fetch(url, { method: 'DELETE', headers })).status).toBe(404)
  const helper = expect.objectContaining({ agentType: 'note-helper', editable: true, systemPrompt: update.systemPrompt })
  expect((await (await get('agents')).json()).activeAgents).toContainEqual(helper)
  expect((await (await get('agents', project)).json()).activeAgents).not.toContainEqual(helper)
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

test('the authenticated phone saves a completed workflow from its original session as a project command', async () => {
  const cwd = join(project, 'Release')
  const { sessionId, filePath } = await createPhoneSession([], cwd)
  const request = { sessionId, runId: 'wf_12345678-aaa', taskId: 'task-a', scope: 'project', name: 'check-release' }
  const run = phoneWorkflowRecording(join(dirname(filePath), sessionId), sessionId, cwd, request.runId, request.taskId)
  await mkdir(dirname(run.scriptPath), { recursive: true })
  await writeFile(run.scriptPath, run.source)
  const rows = [run.assistant, run.result, run.terminal].map((entry, index) =>
    JSON.stringify({ ...entry, timestamp: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString() }))
  await appendFile(filePath, rows.join('\n') + '\n')
  const path = base + '/api/workflows'
  const history = await fetch(path + '/session-runs/' + sessionId, { headers })
  expect(await history.json()).toMatchObject({ runs: [{ taskId: request.taskId, runId: request.runId, status: 'completed' }] })
  const save = (body: object) => fetch(path + '/save', { method: 'POST', headers, body: JSON.stringify(body) })
  expect((await fetch(path + '/save', { method: 'POST', body: JSON.stringify(request) })).status).toBe(401)
  expect((await save({ ...request, sessionId: crypto.randomUUID() })).status).toBe(404)
  expect((await save({ ...request, script: run.source })).status).toBe(400)
  const saved = await save(request)
  expect(saved.status).toBe(200)
  expect(await saved.json()).toEqual({ ok: true, name: request.name })
  expect((await save(request)).status).toBe(409)
  const commands = await fetch(path + '?cwd=' + encodeURIComponent(cwd), { headers })
  expect((await commands.json()).workflows).toContainEqual(expect.objectContaining({ name: request.name, source: 'projectSettings' }))
  expect(await readFile(run.scriptPath, 'utf8')).toBe(run.source)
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
  const missingSessionId = crypto.randomUUID()
  const legacyChannel = `desktop-channel-${crypto.randomUUID()}`
  const stop = new Error('fixture: captured desktop start')
  const start = spyOn(conversationService, 'startSession').mockRejectedValue(stop)
  try {
    process.execPath = execPath
    await expect(ensureCliSessionStartedForControl(missingSessionId, new URL(base))).rejects.toMatchObject({ code: 'SESSION_DELETED' })
    expect(start).not.toHaveBeenCalled()

    await expect(ensureCliSessionStartedForControl(legacyChannel, new URL(base))).rejects.toBe(stop)
    expect(start).toHaveBeenCalledTimes(1)
    expect(start.mock.calls[0]?.[0]).toBe(legacyChannel)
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
  const resumeDelayMs = 3_400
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
    if (resume) await Bun.sleep(${resumeDelayMs})
    new RemoteIO(process.argv[process.argv.indexOf('--sdk-url') + 1])
  `)
  // Each startup can finish its grace period before the SDK connection arrives.
  const connected = Promise.withResolvers<boolean>()
  const reconnected = Promise.withResolvers<boolean>()
  let resumedAt = 0
  const attach = conversationService.attachSdkConnection.bind(conversationService)
  const attached = spyOn(conversationService, 'attachSdkConnection').mockImplementation((id, socket) => {
    const accepted = attach(id, socket)
    if (id === sessionId) connected.resolve(accepted)
    if (id === resumed.sessionId) {
      resumedAt = performance.now()
      reconnected.resolve(accepted)
    }
    return accepted
  })
  try {
    const sdk = base.replace('http:', 'ws:') + '/sdk/' + sessionId + '?token=' + crypto.randomUUID()
    await conversationService.startSession(sessionId, project, sdk, { cliRuntimeId: 'bundled' })
    expect(await withTimeout(connected.promise, 7_000, 'Mobile CLI did not attach to its SDK session')).toBe(true)
    expect(attached.mock.calls.map(([id]) => id)).toEqual([sessionId])
    const resumeStartedAt = performance.now()
    await ensureCliSessionStartedForControl(resumed.sessionId, new URL(base))
    expect(await withTimeout(reconnected.promise, 7_000, 'Resumed CLI did not attach to its SDK session')).toBe(true)
    expect(resumedAt - resumeStartedAt).toBeGreaterThanOrEqual(resumeDelayMs)
    expect(attached.mock.calls.map(([id]) => id)).toEqual([sessionId, resumed.sessionId])
    expect(conversationService.getSessionWorkDir(resumed.sessionId)).toBe(named)
  } finally {
    attached.mockRestore()
    await conversationService.stopAllSessionsAndWait(1_000)
  }
  expect(conversationService.getProcessIds()).toHaveLength(0)
}, 15_000)

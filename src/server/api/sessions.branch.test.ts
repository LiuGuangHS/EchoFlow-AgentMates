import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'

const originalEnvironment = { ...process.env }
let sandbox: string
let project: string
let handleSessionsApi: typeof import('./sessions.js').handleSessionsApi
let sessionService: typeof import('../services/sessionService.js').sessionService
let loadTranscriptFromFile: typeof import('../../utils/sessionStorage.js').loadTranscriptFromFile

beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'session-branch-api-'))
  const environment = createSandboxedTestEnvironment(sandbox, {
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
  })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  project = join(environment.CLAUDE_CONFIG_DIR!, 'projects', 'fixture')
  await mkdir(project, { recursive: true })
  handleSessionsApi = (await import('./sessions.js')).handleSessionsApi
  sessionService = (await import('../services/sessionService.js')).sessionService
  loadTranscriptFromFile = (await import('../../utils/sessionStorage.js')).loadTranscriptFromFile
})

afterAll(async () => {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, originalEnvironment)
  await rm(sandbox, { recursive: true, force: true })
})

function turn(type: 'user' | 'assistant', text: string, parentUuid?: string | null) {
  return { type, uuid: crypto.randomUUID(), parentUuid, message: { role: type, content: text } }
}

function transcript(id: string) {
  return join(project, id + '.jsonl')
}

async function seed(rows: object[], folder = project) {
  const id = crypto.randomUUID()
  const content = rows.map((row, index) => JSON.stringify({
    sessionId: id, cwd: sandbox, isSidechain: false,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    ...row,
  }) + '\n').join('')
  await writeFile(join(folder, id + '.jsonl'), content)
  return { id, content }
}

function request(id: string, targetMessageId?: string, options: {
  signal?: AbortSignal
  deviceSignal?: AbortSignal
  isDeviceCurrent?: () => boolean
} = {}) {
  const url = new URL('http://localhost/api/sessions/' + id + (targetMessageId ? '/branch' : '/messages?mode=full'))
  const req = new Request(url, targetMessageId ? {
    method: 'POST',
    signal: options.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetMessageId }),
  } : undefined)
  return handleSessionsApi(req, url, url.pathname.split('/').filter(Boolean), {
    deviceSignal: options.deviceSignal, isDeviceCurrent: options.isDeviceCurrent,
  })
}

for (const reason of ['cancel', 'revoke', 'expire'] as const) {
  test('branch stops before publishing on ' + reason + ' while writing', async () => {
    const target = turn('user', 'keep the original', null)
    const source = await seed([target])
    const before = await readdir(project)
    const controller = new AbortController()
    let authorized = true
    const file = await open(transcript(source.id), 'r')
    const prototype: FileHandle = Object.getPrototypeOf(file)
    const original = prototype.writeFile
    await file.close()
    const write = spyOn(prototype, 'writeFile').mockImplementationOnce(async function (this: FileHandle, data, options) {
      await original.call(this, data, options)
      if (reason === 'expire') authorized = false
      else controller.abort()
    })
    try {
      const result = await request(source.id, target.uuid, {
        signal: reason === 'cancel' ? controller.signal : undefined,
        deviceSignal: reason === 'revoke' ? controller.signal : undefined,
        isDeviceCurrent: () => authorized,
      })
      expect(write).toHaveBeenCalledTimes(1)
      expect(result.status).toBe(reason === 'cancel' ? 499 : 401)
      expect(await readdir(project)).toEqual(before)
      expect(await readFile(transcript(source.id), 'utf8')).toBe(source.content)
    } finally {
      write.mockRestore()
    }
    expect((await request(source.id, target.uuid)).status).toBe(201)
  })
}

test('a cancelled or invalid branch request leaves no new sessions', async () => {
  const target = turn('user', 'target', null)
  const source = await seed([target])
  const before = await readdir(project)
  expect((await request(source.id, target.uuid, { signal: AbortSignal.abort() })).status).toBe(499)
  expect((await request(source.id, target.uuid, { deviceSignal: AbortSignal.abort() })).status).toBe(401)
  for (const extra of ['', '/extra']) {
    const url = new URL('http://localhost/api/sessions/' + source.id + '/branch' + extra)
    const req = new Request(url, { method: 'POST', body: extra ? JSON.stringify({ targetMessageId: target.uuid }) : 'null' })
    const response = await handleSessionsApi(req, url, url.pathname.split('/').filter(Boolean))
    expect(response.status).toBe(extra ? 404 : 400)
  }
  expect(await readdir(project)).toEqual(before)
})

async function visibleIds(id: string) {
  const response = await request(id)
  expect(response.status).toBe(200)
  const { messages } = await response.json() as { messages: { id: string }[] }
  return messages.map(message => message.id)
}

async function fork(rows: object[], targetMessageId: string) {
  const source = await seed(rows)
  expect(await visibleIds(source.id)).toContain(targetMessageId)
  const response = await request(source.id, targetMessageId)
  expect(response.status).toBe(201)
  const body = await response.json() as { sessionId: string }
  expect(body).toMatchObject({ sourceSessionId: source.id, targetMessageId })
  expect(body.sessionId).not.toBe(source.id)
  expect(await readFile(transcript(source.id), 'utf8')).toBe(source.content)
  return body.sessionId
}

for (const tail of ['another branch', 'a hidden root']) {
  test('branch reopens the selected history even after ' + tail, async () => {
    const root = turn('user', 'first', null)
    const hidden = { ...turn('user', 'skill context', root.uuid), isMeta: true }
    const target = turn('assistant', 'selected', hidden.uuid)
    const later = tail === 'another branch'
      ? turn('assistant', 'different answer', root.uuid)
      : { ...turn('user', 'internal', null), isMeta: true }
    const id = await fork([root, hidden, target, later], target.uuid)
    expect(await visibleIds(id)).toEqual([root.uuid, target.uuid])
    const reopened = await loadTranscriptFromFile(transcript(id))
    expect(reopened.messages.map(message => message.uuid)).toEqual([root.uuid, hidden.uuid, target.uuid])
  })
}

for (const action of ['enter', 'exit', 'ordinary subdirectory'] as const) {
  test('workspace files follow the selected directory before the next metadata update on ' + action, async () => {
    const app = await mkdtemp(join(sandbox, 'app-'))
    const tree = join(app, 'nested')
    await mkdir(tree)
    await writeFile(join(app, 'location.txt'), 'app')
    await writeFile(join(tree, 'location.txt'), 'tree')
    const root = { ...turn('user', 'start', null), cwd: app }
    const target = { ...turn('assistant', 'selected', root.uuid), cwd: action === 'exit' ? app : tree }
    const entered = { type: 'worktree-state', worktreeSession: { worktreeName: 'topic', worktreePath: tree, originalCwd: app } }
    const source = await seed([
      { type: 'session-meta', workDir: app, runtimeModelId: 'original' }, root,
      ...(action === 'ordinary subdirectory' ? [] : [entered]),
      ...(action === 'exit' ? [{ type: 'session-meta', workDir: tree }, { type: 'worktree-state', worktreeSession: null }] : []),
      target, { type: 'session-meta', workDir: target.cwd, runtimeModelId: 'future' },
    ])
    const response = await request(source.id, target.uuid)
    expect(response.status).toBe(201)
    const { sessionId, workDir } = await response.json() as { sessionId: string; workDir: string }
    const url = new URL('http://localhost/api/sessions/' + sessionId + '/workspace/file?path=location.txt')
    const file = await handleSessionsApi(new Request(url), url, url.pathname.split('/').filter(Boolean))
    expect(file.status).toBe(200)
    expect(await file.json()).toMatchObject({ state: 'ok', content: action === 'enter' ? 'tree' : 'app' })
    expect(workDir).toBe(action === 'enter' ? tree : app)
    const launch = await sessionService.getSessionLaunchInfo(sessionId)
    expect(launch).toMatchObject({ workDir, runtimeModelId: 'original' })
    if (action === 'enter') expect(launch?.worktreeSession).toMatchObject({ sessionId, worktreePath: tree })
    if (action === 'exit') expect(launch?.worktreeSession).toBeNull()
    expect(await readFile(transcript(source.id), 'utf8')).toBe(source.content)
  })
}

test('a compacted worktree fork can resume by ID from its original project subdirectory', async () => {
  const { sanitizePath } = await import('../../utils/sessionStoragePortable.js')
  const repo = await mkdtemp(join(sandbox, 'repo-'))
  const app = join(repo, 'packages', 'app')
  const tree = join(repo, '.claude', 'worktrees', 'topic')
  const folder = join(dirname(project), sanitizePath(app))
  for (const directory of [app, tree, folder]) await mkdir(directory, { recursive: true })
  const first = { ...turn('user', 'pre-compact prompt', null), cwd: app }
  const boundary = {
    type: 'system', subtype: 'compact_boundary', uuid: crypto.randomUUID(), parentUuid: null,
    logicalParentUuid: first.uuid, cwd: tree, compactMetadata: { trigger: 'auto' },
  }
  const summary = { ...turn('user', 'summary', boundary.uuid), isCompactSummary: true, cwd: tree }
  const target = { ...turn('assistant', 'selected', summary.uuid), cwd: tree }
  const source = await seed([
    first, { type: 'worktree-state', worktreeSession: { originalCwd: repo, worktreePath: tree, worktreeName: 'topic' } },
    boundary, summary, target,
  ], folder)
  expect(await sessionService.resolveResumeLaunchDir(source.id, tree)).toBe(app)
  let parent: string = source.id
  for (const selected of [target, summary]) {
    const response = await request(parent, selected.uuid)
    expect(response.status).toBe(201)
    const { sessionId, workDir } = await response.json() as { sessionId: string; workDir: string }
    expect(workDir).toBe(tree)
    const start = await sessionService.resolveResumeLaunchDir(sessionId, workDir)
    expect(start).toBe(app)
    const path = join(dirname(project), sanitizePath(start), sessionId + '.jsonl')
    const log = await loadTranscriptFromFile(path)
    expect(log.messages.at(-1)?.uuid).toBe(selected.uuid)
    expect(log.worktreeSession).toMatchObject({ worktreePath: tree, sessionId })
    expect(await readFile(path, 'utf8')).not.toContain('pre-compact prompt')
    parent = sessionId
  }
})

async function expectBranchDirectory(parent: string, target: string, directory: string, content = 'selected project') {
  const response = await request(parent, target)
  expect(response.status).toBe(201)
  const { sessionId, workDir } = await response.json() as { sessionId: string; workDir: string }
  expect(workDir).toBe(directory)
  const { SessionService } = await import('../services/sessionService.js')
  const cold = new SessionService()
  const launch = await cold.getSessionLaunchInfo(sessionId)
  expect(launch?.workDir).toBe(directory)
  expect(await cold.getSessionWorkDir(sessionId)).toBe(directory)
  const url = new URL('http://localhost/api/sessions/' + sessionId + '/workspace/file?path=location.txt')
  const file = await handleSessionsApi(new Request(url), url, url.pathname.split('/').filter(Boolean))
  expect(file.status).toBe(200)
  expect(await file.json()).toMatchObject({ state: 'ok', content })
  return { sessionId, filePath: launch!.filePath }
}

for (const link of ['logical parent', 'legacy boundary']) {
  test('a legacy fork recovers only its pre-compact directory through a ' + link, async () => {
    const { sanitizePath } = await import('../../utils/sessionStoragePortable.js')
    const original = await mkdtemp(join(sandbox, 'original-project-'))
    const future = await mkdtemp(join(sandbox, 'future-project-'))
    const folder = join(dirname(project), sanitizePath(original))
    await mkdir(folder)
    await writeFile(join(original, 'location.txt'), 'selected project')
    await writeFile(join(future, 'location.txt'), 'future project')
    const first = { ...turn('user', 'discarded old prompt', null), cwd: original }
    const boundary = {
      type: 'system', subtype: 'compact_boundary', uuid: crypto.randomUUID(), parentUuid: null,
      logicalParentUuid: link === 'logical parent' ? first.uuid : undefined, cwd: undefined,
    }
    const summary = { ...turn('user', 'summary', boundary.uuid), isCompactSummary: true, cwd: undefined }
    const target = { ...turn('assistant', 'selected', summary.uuid), cwd: undefined }
    const source = await seed([
      first,
      ...(link === 'logical parent' ? [{ ...turn('user', 'unrelated root', null), cwd: future }] : []),
      { ...turn('user', 'sidechain', null), cwd: future, isSidechain: true },
      { ...turn('user', 'foreign', null), cwd: future, sessionId: crypto.randomUUID() },
      boundary, summary, target, { ...turn('user', 'later', target.uuid), cwd: future },
    ], folder)
    expect((await sessionService.getSessionLaunchInfo(source.id))?.workDir).toBe(future)
    const child = await expectBranchDirectory(source.id, target.uuid, original)
    const nested = await expectBranchDirectory(child.sessionId, summary.uuid, original)
    for (const fork of [child, nested]) {
      const text = await readFile(fork.filePath, 'utf8')
      expect(text).not.toContain('discarded old prompt')
      expect(text).not.toContain('future-project-')
    }
    expect(await readFile(join(folder, source.id + '.jsonl'), 'utf8')).toBe(source.content)
  })
}

test('a later cwd does not erase the startup directory of an earlier compact summary in a nested fork', async () => {
  const { sanitizePath } = await import('../../utils/sessionStoragePortable.js')
  const original = await mkdtemp(join(sandbox, 'startup-'))
  const later = join(original, 'nested')
  const folder = join(dirname(project), sanitizePath(original))
  for (const directory of [later, folder]) await mkdir(directory)
  await writeFile(join(original, 'location.txt'), 'selected project')
  await writeFile(join(later, 'location.txt'), 'later directory')
  const first = { ...turn('user', 'discarded', null), cwd: original }
  const boundary = {
    type: 'system', subtype: 'compact_boundary', uuid: crypto.randomUUID(), parentUuid: null,
    logicalParentUuid: first.uuid, cwd: undefined,
  }
  const summary = { ...turn('user', 'summary', boundary.uuid), isCompactSummary: true, cwd: undefined }
  const selected = { ...turn('assistant', 'in nested directory', summary.uuid), cwd: later }
  const source = await seed([first, boundary, summary, selected], folder)
  const child = await expectBranchDirectory(source.id, selected.uuid, later, 'later directory')
  expect(await sessionService.resolveResumeLaunchDir(child.sessionId, later)).toBe(original)
  const nested = await expectBranchDirectory(child.sessionId, summary.uuid, original)
  expect(await readFile(nested.filePath, 'utf8')).not.toContain(later)
})

test('a legacy fork takes cwd from the selected chain even with a partial meta row and an unrelated root', async () => {
  const original = await mkdtemp(join(sandbox, 'ancestor-'))
  await writeFile(join(original, 'location.txt'), 'selected project')
  const first = { ...turn('user', 'first', null), cwd: original }
  const selected = { ...turn('assistant', 'selected', first.uuid), cwd: undefined }
  const source = await seed([
    first, { ...turn('user', 'other root', null), cwd: sandbox },
    { type: 'session-meta', runtimeModelId: 'original' }, selected,
    { type: 'session-meta', workDir: sandbox },
  ])
  const child = await expectBranchDirectory(source.id, selected.uuid, original)
  expect((await loadTranscriptFromFile(child.filePath)).messages.map(row => row.uuid)).toEqual([first.uuid, selected.uuid])
})

test('a compacted worktree resumes from its own ancestor when another root shares its storage folder', async () => {
  const { sanitizePath } = await import('../../utils/sessionStoragePortable.js')
  const repo = await mkdtemp(join(sandbox, 'shared-'))
  const app = join(repo, 'app-a')
  const other = join(repo, 'app_a')
  const tree = join(repo, 'checkout')
  const folder = join(dirname(project), sanitizePath(app))
  for (const directory of [app, other, tree, folder]) await mkdir(directory)
  await writeFile(join(tree, 'location.txt'), 'selected project')
  const first = { ...turn('user', 'before entering', null), cwd: app }
  const entered = { ...turn('assistant', 'in checkout', first.uuid), cwd: tree }
  const boundary = {
    type: 'system', subtype: 'compact_boundary', uuid: crypto.randomUUID(), parentUuid: null,
    logicalParentUuid: entered.uuid, cwd: tree,
  }
  const target = { ...turn('user', 'summary', boundary.uuid), isCompactSummary: true, cwd: tree }
  const source = await seed([
    { ...turn('user', 'other root', null), cwd: other }, first,
    { type: 'worktree-state', worktreeSession: { originalCwd: repo, worktreePath: tree, worktreeName: 'topic' } },
    entered, boundary, target,
  ], folder)
  const child = await expectBranchDirectory(source.id, target.uuid, tree)
  expect(await sessionService.resolveResumeLaunchDir(child.sessionId, tree)).toBe(app)
  expect(await readFile(child.filePath, 'utf8')).not.toContain('app_a')
})

for (const missing of [
  'only slug', 'later cwd', 'later metadata', 'unrelated root', 'conflicting prefix',
  'conflicting roots', 'conflicting ancestors', 'broken compact link', 'relative cwd', 'conflicting checkout',
] as const) {
  test('rejects a historical branch before publication with ' + missing, async () => {
    const { sanitizePath } = await import('../../utils/sessionStoragePortable.js')
    const base = await mkdtemp(join(sandbox, 'unknown-'))
    const left = join(base, 'app-a')
    const right = join(base, 'app_a')
    const folder = join(dirname(project), sanitizePath(left))
    expect(sanitizePath(right)).toBe(sanitizePath(left))
    for (const directory of [left, right, folder]) await mkdir(directory)
    const first = { ...turn('user', 'old', null), cwd: left }
    const second = { ...turn('assistant', 'other', first.uuid), cwd: right }
    const boundary = {
      type: 'system', subtype: 'compact_boundary', uuid: crypto.randomUUID(), parentUuid: null, cwd: undefined,
    }
    const target = { ...turn('user', 'selected', null), cwd: undefined }
    const summary = { ...target, parentUuid: boundary.uuid, isCompactSummary: true }
    const cases = {
      'only slug': [target],
      'later cwd': [target, { ...turn('assistant', 'later', target.uuid), cwd: right }],
      'later metadata': [target, { type: 'session-meta', workDir: right }],
      'unrelated root': [first, target],
      'conflicting prefix': [first, second, boundary, summary],
      'conflicting roots': [first, { ...second, parentUuid: null }, boundary, summary],
      'conflicting ancestors': [first, second, { ...target, parentUuid: second.uuid }],
      'broken compact link': [first, { ...boundary, logicalParentUuid: crypto.randomUUID() }, summary],
      'relative cwd': [{ ...target, cwd: 'relative/project' }],
      'conflicting checkout': [
        { type: 'worktree-state', worktreeSession: { worktreePath: left, worktreeName: 'a', originalCwd: base } },
        { type: 'session-meta', workDir: right },
        target,
      ],
    }
    const source = await seed(cases[missing], folder)
    const before = await readdir(folder)
    const response = await request(source.id, target.uuid)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'BAD_REQUEST' })
    expect(await readdir(folder)).toEqual(before)
    expect(await readFile(join(folder, source.id + '.jsonl'), 'utf8')).toBe(source.content)
  })
}

test('concurrent branches from different sessions publish distinct titles in the same project', async () => {
  const first = turn('user', 'concurrent [task]', null)
  const second = turn('user', 'concurrent [task]', null)
  const a = await seed([first])
  const b = await seed([second])
  const responses = await Promise.all([request(a.id, first.uuid), request(b.id, second.uuid)])
  const titles: string[] = []
  for (const response of responses) {
    expect(response.status).toBe(201)
    const { sessionId, title } = await response.json() as { sessionId: string; title: string }
    expect((await loadTranscriptFromFile(transcript(sessionId))).customTitle).toBe(title)
    titles.push(title)
  }
  expect(new Set(titles)).toEqual(new Set(['concurrent [task] (Branch)', 'concurrent [task] (Branch 2)']))
})

test('branch before a later preserved segment reopens without its future summary', async () => {
  const root = turn('user', 'first', null)
  const target = turn('assistant', 'selected', root.uuid)
  const later = turn('user', 'future request', target.uuid)
  const boundaryId = crypto.randomUUID()
  const summary = { ...turn('user', 'future summary', boundaryId), isCompactSummary: true }
  const boundary = {
    type: 'system', subtype: 'compact_boundary', uuid: boundaryId,
    parentUuid: null, logicalParentUuid: later.uuid,
    compactMetadata: { preservedSegment: { headUuid: target.uuid, tailUuid: later.uuid, anchorUuid: summary.uuid } },
  }
  const id = await fork([root, target, later, boundary, summary], target.uuid)
  const reopened = await loadTranscriptFromFile(transcript(id))
  expect(reopened.messages.map(message => message.uuid)).toEqual([root.uuid, target.uuid])
  expect(await visibleIds(id)).toEqual([root.uuid, target.uuid])
})

test('branch links legacy rows with missing parent fields and respects an explicit new root', async () => {
  const prior = turn('user', 'unrelated', null)
  const first = turn('user', 'first question', null)
  const answer = turn('assistant', 'first answer')
  const target = turn('user', 'second question')
  const id = await fork([prior, first, answer, target], target.uuid)
  expect(await visibleIds(id)).toEqual([first.uuid, answer.uuid, target.uuid])
})

for (const corruption of ['missing parent', 'cycle', 'sidechain parent', 'foreign parent'] as const) {
  test('branch rejects a ' + corruption + ' without leaving a child file', async () => {
    const ancestor = turn('user', 'parent', null)
    const target = turn('assistant', 'selected', ancestor.uuid)
    const invalid = {
      'missing parent': { ...ancestor, parentUuid: crypto.randomUUID() },
      cycle: { ...ancestor, parentUuid: target.uuid },
      'sidechain parent': { ...ancestor, isSidechain: true },
      'foreign parent': { ...ancestor, sessionId: crypto.randomUUID() },
    }[corruption]
    const source = await seed([invalid, target])
    const before = await readdir(project)
    const response = await request(source.id, target.uuid)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'BAD_REQUEST' })
    expect(await readdir(project)).toEqual(before)
    expect(await readFile(transcript(source.id), 'utf8')).toBe(source.content)
  })
}

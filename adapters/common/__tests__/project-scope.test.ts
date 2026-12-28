import { afterEach, beforeEach, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AdapterHttpClient, type SessionListItem } from '../http-client.js'
import { SessionSelectionController } from '../session-selection.js'
import { SessionStore } from '../session-store.js'

const originalFetch = globalThis.fetch
let root: string
let allowed: string
let outside: string
let client: AdapterHttpClient
let projects: Array<{ projectName: string; realPath: string }>
let sessions: Partial<SessionListItem>[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'project-scope-'))
  allowed = join(root, 'visible')
  outside = join(root, 'private-folder')
  mkdirSync(allowed)
  mkdirSync(outside)
  symlinkSync(outside, join(allowed, 'alias'), 'junction')
  projects = [{ projectName: 'public', realPath: allowed }, { projectName: 'private-name', realPath: outside }]
  sessions = []
  client = new AdapterHttpClient('ws://scope.invalid', { allowedProjectRoots: [allowed] })
  globalThis.fetch = (async input => {
    if (String(input).endsWith('/recent-projects')) return Response.json({ projects })
    if (String(input).startsWith('http://scope.invalid/api/sessions?')) return Response.json({ sessions, total: sessions.length })
    throw Error('Unexpected request')
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  rmSync(root, { recursive: true, force: true })
})

function history(workDir?: string) {
  const notices: string[] = []
  const sessionStore = new SessionStore(join(root, 'sessions.json'))
  if (workDir) sessionStore.set('room', 'current', workDir)
  const controller = new SessionSelectionController({
    httpClient: client,
    sessionStore,
    bridge: { resetSession() {}, connectSession: () => true, onServerMessage() {}, waitForOpen: async () => true },
    sendNotice: async (_, message) => { notices.push(message) },
    clearTransientState() {}, clearProjectSelection() {}, onServerMessage() {},
  })
  return async (input: string) => {
    expect(await controller.handleInput('room', input)).toBe(true)
    return notices.at(-1)!
  }
}

it('keeps a stored project private after its allowed root is removed', async () => {
  const send = history(outside)
  for (const input of ['/sessions', '/resume']) {
    const notice = await send(input)
    expect(notice).not.toContain(outside)
    expect(notice).toContain('访问范围')
  }
  expect(new SessionStore(join(root, 'sessions.json')).get('room')?.sessionId).toBe('current')
})

it('shows allowed worktree history without disclosing its excluded logical root', async () => {
  sessions = [{
    id: 'current', workDir: allowed, projectRoot: outside, title: 'visible session',
    modifiedAt: '2026-08-01', messageCount: 1, workDirExists: true,
  }]
  const notice = await history(allowed)('/sessions')
  expect(notice).toContain('visible session')
  expect(notice).not.toContain(outside)
})

it.each(['/sessions', '/sessions projects', '/resume'])('%s explains mixed scope without exposing filtered projects', async command => {
  const send = history()
  const text = await send(command)
  expect(text).toContain('1. public')
  expect(text).toContain('当前 IM 访问范围')
  expect(text).toContain('EchoFlow AgentMates 设置 → IM 接入')
  expect(text).not.toContain('private')
  expect(await send('2')).toContain('编号无效')
})

it('distinguishes absent history, inaccessible history, explicit outside paths and missing names', async () => {
  const send = history()
  projects.shift()
  expect(await send('/sessions')).toContain('全部')
  for (const path of [outside, join(allowed, 'alias')]) {
    const text = await send('/sessions ' + path)
    expect(text).toContain('当前 IM 访问范围')
    expect(text).not.toContain(path)
  }
  projects = []
  expect(await send('/sessions')).toContain('没有可访问的历史项目')
  expect(await send('/sessions missing')).toContain('未找到项目')
})

it('keeps scope metadata out of project payloads and rejects numeric fallthrough', async () => {
  projects[0]!.projectName = 'public-12'
  expect(await client.matchProject('2')).toEqual({})
  expect(await client.matchProject('')).toEqual({})
  expect(await client.matchProject(join(allowed, 'alias'))).toEqual({})
})

import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { findGitRoot } from '../../utils/git.js'
import * as projectRoot from '../../utils/git/projectRoot.js'
import { conversationService } from '../services/conversationService.js'
import { sessionService, type SessionLaunchInfo } from '../services/sessionService.js'
import { clearFilesystemAccessRootsForTests } from '../services/filesystemAccessRoots.js'
import { handleSessionsApi } from './sessions.js'

let root: string
let workDir: string
let branch: string | undefined

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'session-git-info-'))
  workDir = join(root, '工作区')
  await mkdir(workDir)
  branch = undefined
  spyOn(conversationService, 'getSessionWorkDir').mockImplementation(() => workDir)
  spyOn(sessionService, 'getSessionLaunchInfo').mockImplementation(async () =>
    branch ? { repository: { branch } } as SessionLaunchInfo : null)
})

afterEach(async () => {
  mock.restore()
  clearFilesystemAccessRootsForTests()
  findGitRoot.cache.delete(workDir)
  await rm(root, { recursive: true, force: true })
})

function read(session = 'first', signal?: AbortSignal, deviceSignal?: AbortSignal, remoteDeviceId?: string) {
  const url = new URL(`http://localhost/api/sessions/${session}/git-info`)
  return handleSessionsApi(new Request(url, { signal }), url, url.pathname.split('/').filter(Boolean), { deviceSignal, remoteDeviceId })
}

async function holdGit() {
  await mkdir(join(workDir, '.git'))
  let release!: (code: number) => void
  const exited = new Promise<number>(resolve => { release = resolve })
  const kill = mock(() => release(1))
  const calls: string[] = []
  const spawn = spyOn(Bun, 'spawn').mockImplementation(((args: string[]) => {
    const command = args.includes('status') ? 'status' : args[1]!
    calls.push(command)
    const output = command === 'status' ? '?? file\n' : command === 'remote' ? 'https://fixture.invalid/team/project.git' : 'main'
    return { stdout: new Response(output).body, exited, kill }
  }) as unknown as typeof Bun.spawn)
  return { calls, kill, release, spawn }
}

test('concurrent sessions share one Git probe but consume independent responses and refresh next time', async () => {
  const git = await holdGit()
  const first = read()
  const second = read('second')
  await Bun.sleep(0)
  git.release(0)
  const responses = await Promise.all([first, second])
  for (const response of responses) {
    expect(await response.json()).toEqual({ branch: 'main', repoName: 'project', changedFiles: 1, workDir, worktree: null })
  }
  expect(git.calls).toEqual(['rev-parse', 'remote', 'status'])
  await read()
  expect(git.calls).toHaveLength(6)
})

test('a changed launch branch or active work directory cannot reuse another identity', async () => {
  const git = await holdGit()
  branch = 'base'
  const first = read()
  await Bun.sleep(0)
  branch = 'feature'
  const next = read()
  await Bun.sleep(0)
  const previous = workDir
  findGitRoot.cache.delete(previous)
  workDir = join(root, 'other')
  await mkdir(join(workDir, '.git'), { recursive: true })
  const moved = read()
  git.release(0)
  expect(await (await first).json()).toMatchObject({ branch: 'base', workDir: previous })
  expect(await (await next).json()).toMatchObject({ branch: 'feature', workDir: previous })
  expect(await (await moved).json()).toMatchObject({ branch: 'feature', workDir })
  expect(git.calls).toHaveLength(9)
})

test('another reader still receives the result and different devices use independent probes', async () => {
  const git = await holdGit()
  const controller = new AbortController()
  const first = read('first', controller.signal, undefined, 'phone')
  const second = read('second', undefined, undefined, 'phone')
  const other = read('first', undefined, undefined, 'tablet')
  await Bun.sleep(0)
  controller.abort()
  const cancelled = await first
  git.release(0)
  expect(cancelled.status).toBe(499)
  expect(git.kill).not.toHaveBeenCalled()
  expect(await (await second).json()).toMatchObject({ branch: 'main', changedFiles: 1 })
  expect(await (await other).json()).toMatchObject({ branch: 'main', changedFiles: 1 })
  expect(git.calls).toHaveLength(6)
})

test('one cancellation leaves another reader running; the last cancellation releases Git for retry', async () => {
  const git = await holdGit()
  const request = new AbortController()
  const device = new AbortController()
  const first = read('first', request.signal)
  const second = read('second', undefined, device.signal)
  await Bun.sleep(0)
  request.abort()
  await Bun.sleep(0)
  const stoppedEarly = git.kill.mock.calls.length
  device.abort()
  await Bun.sleep(0)
  git.release(0)
  expect((await first).status).toBe(499)
  expect(stoppedEarly).toBe(0)
  expect((await second).status).toBe(499)
  expect(git.kill).toHaveBeenCalledTimes(1)
  expect(git.calls).toEqual(['rev-parse'])
  expect((await read('first', AbortSignal.abort())).status).toBe(499)
  expect(git.calls).toHaveLength(1)
  git.spawn.mockRestore()
  const retry = spyOn(Bun, 'spawn').mockImplementation(() => { throw new Error('offline') })
  expect((await read()).status).toBe(200)
  expect(retry).toHaveBeenCalledTimes(3)
})

test('an immediate retry after cancellation does not join the abandoned probe', async () => {
  const git = await holdGit()
  const controller = new AbortController()
  const cancelled = read('first', controller.signal)
  await Bun.sleep(0)
  controller.abort()
  git.spawn.mockImplementation((() => ({
    stdout: new Response('retry').body, exited: Promise.resolve(0),
  })) as unknown as typeof Bun.spawn)
  const retry = read()
  expect((await cancelled).status).toBe(499)
  expect(git.kill).toHaveBeenCalledTimes(1)
  expect(await (await retry).json()).toMatchObject({ branch: 'retry', repoName: '工作区' })
})

test('failed commands do not cache fallback values', async () => {
  const git = await holdGit()
  git.spawn.mockImplementationOnce(() => { throw new Error('fixture failure') })
  git.release(0)
  expect(await (await read()).json()).toMatchObject({ branch: null })
  expect(await (await read()).json()).toMatchObject({ branch: 'main' })
})

test('git init after a non-repository lookup refreshes the same work directory', async () => {
  if (findGitRoot(workDir)) {
    spyOn(projectRoot, 'findNativeGitRoot').mockReturnValueOnce({ root: null, statCount: 1 })
  }
  expect(await (await read()).json()).toMatchObject({ repoName: '工作区', changedFiles: 0 })
  expect(findGitRoot(workDir)).toBeNull()
  const env = createSandboxedTestEnvironment(root, { GIT_CONFIG_NOSYSTEM: '1' })
  for (const args of [['init', '--quiet'], ['remote', 'add', 'origin', 'https://fixture.invalid/team/fresh.git']]) {
    const result = Bun.spawnSync(['git', ...args], { cwd: workDir, env })
    expect(result.exitCode).toBe(0)
  }
  await writeFile(join(workDir, 'new.txt'), 'fixture')
  expect(await (await read()).json()).toMatchObject({ repoName: 'fresh', changedFiles: 1, workDir })
  expect(findGitRoot(workDir)).toBe(workDir)
})

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExpertiseSelection } from '../../shared/expertise.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { DesktopUiPreferencesService } from './desktopUiPreferencesService.js'
import { clearFilesystemAccessRootsForTests, isWithinRegisteredFilesystemRoot } from './filesystemAccessRoots.js'
import * as workspace from './repositoryLaunchService.js'
import { SessionService, type SessionCreationRequest } from './sessionService.js'

const initial: ExpertiseSelection = { version: 1, ids: ['writing', 'research'] }
const general: ExpertiseSelection = { version: 1, ids: [] }
const conflict = { statusCode: 409 }
let service: SessionService
let directory: string
let project: string
let previousHome: string | undefined
let previousConfig: string | undefined
let previousRoot: string | undefined

beforeEach(async () => {
  previousHome = process.env.HOME
  previousConfig = process.env.CLAUDE_CONFIG_DIR
  previousRoot = process.env.CLAUDE_APP_ROOT
  directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'session-create-')))
  process.env.HOME = directory
  process.env.CLAUDE_CONFIG_DIR = directory
  process.env.CLAUDE_APP_ROOT = directory
  project = join(directory, 'project', 'one')
  await fs.mkdir(project, { recursive: true })
  resetSettingsCache()
  service = new SessionService()
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousRoot === undefined) delete process.env.CLAUDE_APP_ROOT
  else process.env.CLAUDE_APP_ROOT = previousRoot
  resetSettingsCache()
  clearFilesystemAccessRootsForTests()
  await fs.rm(directory, { recursive: true, force: true })
})

function creation(overrides: Partial<SessionCreationRequest> = {}): SessionCreationRequest {
  return {
    requestId: crypto.randomUUID(), recoverOnly: false, mobileInstanceId: null,
    assertCurrent() {}, assertUnused() {}, ...overrides,
  }
}

function create(request: SessionCreationRequest, expertise?: ExpertiseSelection) {
  return service.createSession(project, undefined, 'default', 'standard', expertise, request)
}

test('queued recovery cannot turn into creation if the caller reuses its request object', async () => {
  const recover = creation({ recoverOnly: true, mobileInstanceId: crypto.randomUUID() })
  const pending = create(recover)
  recover.recoverOnly = false
  await expect(pending).rejects.toMatchObject(conflict)
  expect(await fs.readdir(directory)).toEqual(['project'])
})

test('a concurrent create and recovery share one normalized selection and never expose their request key', async () => {
  const request = creation()
  const selection = { ...structuredClone(initial), instructions: 'ignored' }
  const pending = create(request, selection)
  selection.ids.length = 0
  const [created, recovered] = await Promise.all([pending, create({ ...request, recoverOnly: true }, initial)])
  expect(recovered).toEqual(created)
  expect(created.sessionId).not.toBe(request.requestId)
  const info = (await service.getSessionLaunchInfo(created.sessionId))!
  expect(info.expertise).toEqual(initial)
  const content = await fs.readFile(info.filePath, 'utf8')
  expect(content).not.toContain(request.requestId!)
  expect(content).not.toContain('ignored')
  for (const changed of [undefined, general, { ...initial, ids: [...initial.ids].reverse() }]) {
    await expect(create(request, changed)).rejects.toMatchObject(conflict)
  }
  expect(await create({ ...request, recoverOnly: true }, initial)).toEqual(created)
})

for (const memory of [false, true]) {
  test('a selector edit spends the request but leaves the placeholder discardable, memory=' + memory, async () => {
    if (memory) {
      await fs.writeFile(join(directory, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 0 }))
      resetSettingsCache()
    }
    const request = creation()
    const recover = { ...request, recoverOnly: true }
    const result = await create(request, initial)
    const { sessionId } = result
    await service.appendSessionMetadata(sessionId, { workDir: project, runtimeModelId: 'fixture' }, undefined, 'prewarm')
    await expect(service.updateSessionExpertise(sessionId, general, general)).rejects.toMatchObject(conflict)
    await service.updateSessionExpertise(sessionId, initial, initial)
    expect(await create(recover, initial)).toEqual(result)
    await service.updateSessionExpertise(sessionId, general, initial)
    await expect(create(recover, initial)).rejects.toMatchObject(conflict)
    await service.updateSessionExpertise(sessionId, initial, general)
    await expect(create(request, initial)).rejects.toMatchObject(conflict)
    await service.discardPlaceholder(sessionId, () => {})
    expect(await service.getSessionLaunchInfo(sessionId)).toBeNull()
    await expect(create(recover, initial)).rejects.toMatchObject(conflict)
  })
}

test('the receipt is rechecked under the writer lock when an edit finishes during project verification', async () => {
  const request = creation()
  const { sessionId } = await create(request, initial)
  const resolve = workspace.resolveSessionWorkspaceLaunch
  const lookup = spyOn(workspace, 'resolveSessionWorkspaceLaunch').mockImplementationOnce(async (...args) => {
    await service.updateSessionExpertise(sessionId, general, initial)
    return resolve(...args)
  })
  try {
    await expect(create({ ...request, recoverOnly: true }, initial)).rejects.toMatchObject(conflict)
  } finally {
    lookup.mockRestore()
  }
  expect((await service.getSessionLaunchInfo(sessionId))?.expertise).toEqual(general)
  await service.discardPlaceholder(sessionId, () => {})
})

test('prewarm cannot make a changed permission mode recoverable as the requested default', async () => {
  const request = creation()
  const { sessionId } = await create(request)
  await service.appendSessionMetadata(sessionId, { workDir: project, permissionMode: 'plan' }, undefined, 'prewarm')
  await expect(create({ ...request, recoverOnly: true })).rejects.toMatchObject(conflict)
  expect((await service.getSessionLaunchInfo(sessionId))?.permissionMode).toBe('plan')
})

test('legacy unkeyed prewarm defaults still allow placeholder cleanup', async () => {
  const { sessionId } = await service.createSession(project)
  await service.appendSessionMetadata(sessionId, { workDir: project, permissionMode: 'plan' }, undefined, 'prewarm')
  await service.discardPlaceholder(sessionId, () => {})
  expect(await service.getSessionLaunchInfo(sessionId)).toBeNull()
})

test('an uncertain transcript write spends the key without replay or automatic cleanup', async () => {
  const request = creation()
  const write = fs.writeFile
  const failure = spyOn(fs, 'writeFile').mockImplementation(async (path, data, options) => {
    await write(path, data, options)
    if (typeof path === 'string' && path.endsWith('.jsonl')) throw new Error('fixture write result unknown')
  })
  try {
    await expect(create(request)).rejects.toThrow('fixture write result unknown')
  } finally {
    failure.mockRestore()
  }
  await expect(create({ ...request, recoverOnly: true })).rejects.toMatchObject(conflict)
  await expect(create(request)).rejects.toMatchObject(conflict)
  const files = await fs.readdir(join(directory, 'projects'), { recursive: true })
  expect(files.filter(file => file.endsWith('.jsonl'))).toHaveLength(1)
})

test('creation proofs bind the mobile instance, paired device or LAN grant to the original project', async () => {
  const lan = new AbortController()
  for (const request of [
    creation({ mobileInstanceId: crypto.randomUUID() }),
    creation({ remoteBrowser: true, remoteDeviceId: 'phone' }),
    creation({ remoteBrowser: true, lanAuthorization: lan.signal }),
  ]) {
    const result = await create(request)
    const recover = { ...request, recoverOnly: true }
    await expect(create({ ...recover, mobileInstanceId: crypto.randomUUID() })).rejects.toMatchObject(conflict)
    await expect(create({ ...recover, remoteDeviceId: 'other' })).rejects.toMatchObject(conflict)
    await expect(create({ ...recover, lanAuthorization: new AbortController().signal })).rejects.toMatchObject(conflict)
    await expect(create({ ...recover, remoteBrowser: !recover.remoteBrowser })).rejects.toMatchObject(conflict)
    expect(await create(recover)).toEqual(result)
    service.claimPlaceholder(result.sessionId)
    await expect(create(recover)).rejects.toMatchObject(conflict)
    await expect(create(request)).rejects.toMatchObject(conflict)
  }
})

test('recovery rejects a replaced project at the same path without creating another session', async () => {
  const request = creation({ mobileInstanceId: crypto.randomUUID() })
  const created = await create(request)
  const info = (await service.getSessionLaunchInfo(created.sessionId))!
  await fs.rename(project, project + '-old')
  await fs.mkdir(project)
  await expect(create({ ...request, recoverOnly: true })).rejects.toMatchObject(conflict)
  expect(await fs.readdir(join(directory, 'projects', info.projectDir))).toEqual([created.sessionId + '.jsonl'])
})

test('a project replaced during setup cannot acquire access or consume the creation key', async () => {
  const request = creation()
  const lookup = spyOn(DesktopUiPreferencesService.prototype, 'getProjectDirectories')
    .mockImplementationOnce(async () => {
      await fs.rename(project, project + '-old')
      await fs.mkdir(project)
      return { mainDirectory: project, projectKey: 'fixture', additionalDirectories: [] }
    })
  try {
    await expect(create(request)).rejects.toMatchObject(conflict)
  } finally {
    lookup.mockRestore()
  }
  expect(isWithinRegisteredFilesystemRoot(project)).toBe(false)
  await expect(create({ ...request, recoverOnly: true })).rejects.toMatchObject(conflict)
  const result = await create(request)
  expect(await create({ ...request, recoverOnly: true })).toEqual(result)
})

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExpertiseSelection } from '../../shared/expertise.js'
import { resetSettingsCache } from '../../utils/settings/settingsCache.js'
import { PET_ACCESS_TOKEN_ENV } from '../localAccessAuth.js'
import type { ApiRequestContext } from '../remoteBrowserPolicy.js'
import { handleApiRequest } from '../router.js'
import type { RuntimeHost } from '../runtime/controlPlane.js'
import { conversationService } from '../services/conversationService.js'

const local = { localTrustedRequest: true }
const general: ExpertiseSelection = { version: 1, ids: [] }
const selected: ExpertiseSelection = { version: 1, ids: ['research', 'coding'] }
const update = JSON.stringify({ expertise: selected, previous: general })
const petToken = 'session-expertise-pet-fixture'
let directory: string
let previousConfig: string | undefined
let previousPetToken: string | undefined

beforeEach(async () => {
  previousConfig = process.env.CLAUDE_CONFIG_DIR
  previousPetToken = process.env[PET_ACCESS_TOKEN_ENV]
  directory = await mkdtemp(join(tmpdir(), 'session-expertise-api-'))
  process.env.CLAUDE_CONFIG_DIR = directory
  process.env[PET_ACCESS_TOKEN_ENV] = petToken
  resetSettingsCache()
})

afterEach(async () => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = previousConfig
  if (previousPetToken === undefined) delete process.env[PET_ACCESS_TOKEN_ENV]
  else process.env[PET_ACCESS_TOKEN_ENV] = previousPetToken
  resetSettingsCache()
  await rm(directory, { recursive: true, force: true })
})

function request(method: string, suffix: string, context?: ApiRequestContext, body?: string, headers?: HeadersInit) {
  const url = new URL('http://localhost/api/sessions' + suffix)
  return handleApiRequest(new Request(url, { method, body, headers }), url, context)
}

async function create(context: ApiRequestContext, expertise?: ExpertiseSelection) {
  const response = await request('POST', '', context, JSON.stringify({ workDir: directory, expertise }))
  expect(response.status).toBe(201)
  const { sessionId } = await response.json() as { sessionId: string }
  return { sessionId, route: '/' + sessionId + '/expertise' }
}

const denied: { name: string; context?: ApiRequestContext; headers?: HeadersInit }[] = [
  { name: 'missing context' },
  { name: 'remote browser', context: { ...local, remoteBrowser: true } },
  { name: 'remote device', context: { ...local, remoteDeviceId: 'paired' } },
  { name: 'remote device with an empty ID', context: { ...local, remoteDeviceId: '' } },
  { name: 'H5 credentials on loopback', context: { ...local, deviceSignal: new AbortController().signal } },
  { name: 'pet', context: local, headers: { Authorization: 'Bearer ' + petToken } },
]

for (const { name, context, headers } of denied) {
  test('denies expertise creation, reads and writes before session lookup for ' + name, async () => {
    const route = '/missing/expertise'
    const body = JSON.stringify({ workDir: directory, expertise: general })
    expect((await request('POST', '', context, body, headers)).status).toBe(403)
    expect((await request('GET', route, context, undefined, headers)).status).toBe(403)
    expect((await request('PUT', route, context, update, headers)).status).toBe(403)
  })
}

test('keeps legacy creation available and returns only the current selection without caching it', async () => {
  const { route: legacy } = await create({ remoteBrowser: true })
  expect(await (await request('GET', legacy, local)).json()).toEqual({ expertise: general })
  const { route } = await create(local, selected)
  const read = await request('GET', route, local)
  expect(read.headers.get('Cache-Control')).toBe('no-store')
  expect(await read.json()).toEqual({ expertise: selected })
  const cleared = await request('PUT', route, local, JSON.stringify({ expertise: general, previous: selected }))
  expect(cleared.headers.get('Cache-Control')).toBe('no-store')
  expect(await cleared.json()).toEqual({ expertise: general })
})

test('unknown expertise paths and methods cannot fall through to session operations', async () => {
  const { route } = await create(local, selected)
  expect((await request('GET', '/missing/expertise', local)).status).toBe(404)
  expect((await request('PUT', '/missing/expertise', local, update)).status).toBe(404)
  expect((await request('GET', '/live-status/expertise', local)).status).toBe(404)
  expect((await request('POST', '/batch-delete/expertise', local)).status).toBe(405)
  expect((await request('GET', route + '/extra', local)).status).toBe(404)
  expect((await request('PUT', route + '/extra', local, update)).status).toBe(404)
  expect((await request('PATCH', route, local, JSON.stringify({ title: 'unexpected' }))).status).toBe(405)
  expect((await request('DELETE', route, local)).status).toBe(405)
  expect(await (await request('GET', route, local)).json()).toEqual({ expertise: selected })
})

test('rejects malformed or oversized requests without changing the selection', async () => {
  const { route } = await create(local, general)
  for (const body of ['null', '[]', '{']) {
    expect((await request('POST', '', local, body)).status).toBe(400)
  }
  const missingSelection = JSON.stringify({ previous: general })
  const missingPrevious = JSON.stringify({ expertise: selected })
  for (const body of [undefined, '{', 'null', '[]', missingSelection, missingPrevious]) {
    expect((await request('PUT', route, local, body)).status).toBe(400)
  }
  expect((await request('PUT', route, local, update + ' '.repeat(1024 * 1024))).status).toBe(413)
  expect(await (await request('GET', route, local)).json()).toEqual({ expertise: general })
})

test('a client-supplied runtime cannot override an unknown or lean live CLI', async () => {
  const { route, sessionId } = await create(local, general)
  const sessions = (conversationService as unknown as { sessions: Map<string, object> }).sessions
  const body = JSON.stringify({ expertise: selected, previous: general, cliRuntimeId: 'bundled' })
  try {
    for (const session of [{ cliRuntime: {} }, { cliRuntime: { cliRuntimeId: 'bundled' }, lean: true }]) {
      sessions.set(sessionId, session)
      const response = await request('PUT', route, local, body)
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ error: 'EXPERTISE_UNAVAILABLE' })
    }
  } finally {
    sessions.delete(sessionId)
  }
  expect(await (await request('GET', route, local)).json()).toEqual({ expertise: general })
})

test('the desktop can update only sessions outside its runtime host before bindings are stored', async () => {
  const { route, sessionId } = await create(local, general)
  const host = { hasSession: (id: string) => id === sessionId } as RuntimeHost
  const desktop = { localRuntime: { host } }
  const response = await request('PUT', route, desktop, update)
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ error: 'EXPERTISE_UNAVAILABLE' })
  expect(await (await request('GET', route, local)).json()).toEqual({ expertise: general })

  const other = await create(desktop, general)
  expect((await request('PUT', other.route, desktop, update)).status).toBe(200)
  expect(await (await request('GET', other.route, desktop)).json()).toEqual({ expertise: selected })
})

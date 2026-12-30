import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandoffTarget } from '../../shared/workspaceHandoff.js'
import { WorkspaceHandoffService } from './workspaceHandoff.js'

let dir: string
let root: string
const sessionId = crypto.randomUUID()
const messageId = crypto.randomUUID()
const signal = new AbortController().signal
const file = { kind: 'file', path: 'notes.txt', line: 2 } as const

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'handoff-'))
  root = join(dir, 'workspace')
  await mkdir(root)
  await writeFile(join(root, file.path), 'title\nprivate content\n')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

function fixture() {
  const access = new AbortController()
  const owner = { signal: access.signal, deviceId: 'paired' }
  const state = {
    host: crypto.randomUUID(), now: 1000, archived: false, workDir: root,
    message: messageId, snapshot: 'f'.repeat(64), createdAt: '2026-01-01',
  }
  const service = new WorkspaceHandoffService({
    identity: () => state.host,
    now: () => state.now,
    session: async id => id === sessionId ? state : null,
    hasMessage: async (id, message) => id === sessionId && state.message === message,
    reviewSnapshot: async () => state.snapshot,
  })
  async function prepare(target: HandoffTarget = { kind: 'session' }) {
    const ticket = await service.prepare({ sessionId, review: target.kind === 'review' }, owner, signal)
    if (!ticket) throw new Error('Expected ticket')
    const key = { hostId: ticket.hostId, id: ticket.id }
    return { ticket, key, input: { ...key, sessionId, target } }
  }
  return { access, owner, state, service, prepare }
}

test('the host, owner and session must match and both phases are consumed once under contention', async () => {
  const { owner, service, prepare } = fixture()
  expect(await service.prepare({ sessionId: crypto.randomUUID(), review: false }, owner, signal)).toBeUndefined()
  const { key, input, ticket } = await prepare(file)
  for (const change of [{ hostId: crypto.randomUUID() }, { id: crypto.randomUUID() }, { sessionId: crypto.randomUUID() }]) {
    expect(await service.submit({ ...input, ...change }, owner, signal)).toBe(false)
  }
  expect(await service.submit(input, { ...owner, deviceId: 'other' }, signal)).toBe(false)
  expect(await service.submit(input, { ...owner, signal }, signal)).toBe(false)
  expect(await Promise.all([service.submit(input, owner, signal), service.submit(input, owner, signal)])).toEqual([true, false])
  expect(service.peek()).toEqual({ ...ticket, target: file })
  expect(await service.take({ ...key, hostId: crypto.randomUUID() }, true, signal)).toBeUndefined()
  expect(await Promise.all([service.take(key, true, signal), service.take(key, true, signal)]))
    .toEqual([{ ...ticket, target: file }, undefined])
  expect(service.peek()).toBeNull()
  expect(await service.submit(input, owner, signal)).toBe(false)
})

test('physical containment, ordinary text, line bounds and file identity are rechecked before navigation', async () => {
  const { owner, service, prepare } = fixture()
  await writeFile(join(dir, 'outside'), 'private\n')
  await writeFile(join(root, '.env'), 'protected\n')
  await writeFile(join(root, 'binary'), new Uint8Array([0, 1]))
  await symlink(dir, join(root, 'outside-dir'), 'junction')
  for (const target of [
    { ...file, line: 99 }, { ...file, path: 'outside-dir/outside' }, { ...file, path: '.env' },
    { ...file, path: 'binary' }, { ...file, path: 'missing' }, { ...file, path: 'outside-dir' },
  ]) {
    const { input } = await prepare(target)
    expect(await service.submit(input, owner, signal)).toBe(false)
  }
  const { input, key } = await prepare(file)
  expect(await service.submit(input, owner, signal)).toBe(true)
  await writeFile(join(root, file.path), 'title\nchanged content\n')
  expect(await service.take(key, true, signal)).toBeUndefined()
  const next = await prepare(file)
  expect(await service.submit(next.input, owner, signal)).toBe(true)
  await rm(join(root, file.path))
  await symlink(dir, join(root, file.path), 'junction')
  expect(await service.take(next.key, true, signal)).toBeUndefined()
})

test.each(['expired', 'revoked', 'host', 'archived', 'moved', 'recreated', 'message', 'review'])('suppresses %s targets at open', async reason => {
  const { service, state, access, owner, prepare } = fixture()
  const { input, key, ticket } = await prepare(reason === 'review'
    ? { kind: 'review', snapshot: state.snapshot }
    : { kind: 'message', messageId })
  expect(await service.submit(input, owner, signal)).toBe(true)
  if (reason === 'expired') state.now = ticket.expiresAt
  if (reason === 'revoked') access.abort()
  if (reason === 'host') state.host = crypto.randomUUID()
  if (reason === 'archived') state.archived = true
  if (reason === 'moved') state.workDir = dir
  if (reason === 'recreated') state.createdAt = '2026-12-30'
  if (reason === 'message') state.message = crypto.randomUUID()
  if (reason === 'review') state.snapshot = 'e'.repeat(64)
  expect(await service.take(key, true, signal)).toBeUndefined()
  expect(service.peek()).toBeNull()
})

test('tickets expire, the pending inbox is bounded and a dismissal cannot be opened later', async () => {
  const { service, state, owner, prepare } = fixture()
  const first = await prepare()
  state.now = first.ticket.expiresAt
  expect(await service.submit(first.input, owner, signal)).toBe(false)
  const pending = await prepare()
  expect(await service.submit(pending.input, owner, signal)).toBe(true)
  for (let i = 1; i < 32; i++) expect(await service.submit((await prepare()).input, owner, signal)).toBe(true)
  expect(await service.submit((await prepare()).input, owner, signal)).toBe(false)
  expect(await service.take(pending.key, false, signal)).toEqual({ dismissed: true })
  expect(await service.take(pending.key, true, signal)).toBeUndefined()
  state.now = pending.ticket.expiresAt
  expect(service.peek()).toBeNull()
})

test('replacing the workspace directory invalidates even an identical file under the same name', async () => {
  const { service, owner, prepare } = fixture()
  const { input, key } = await prepare(file)
  expect(await service.submit(input, owner, signal)).toBe(true)
  await rename(root, join(dir, 'previous'))
  await mkdir(root)
  await writeFile(join(root, file.path), 'title\nprivate content\n')
  expect(await service.take(key, true, signal)).toBeUndefined()
})

test('clearing a host cancels in-flight preparation and submission', async () => {
  const { service, owner, prepare } = fixture()
  const preparing = service.prepare({ sessionId, review: false }, owner, signal)
  service.clear()
  expect(await preparing).toBeUndefined()
  const { input } = await prepare(file)
  const sending = service.submit(input, owner, signal)
  service.clear()
  expect(await sending).toBe(false)
  expect(service.peek()).toBeNull()
})

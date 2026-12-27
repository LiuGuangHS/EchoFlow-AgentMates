// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { RemoteSkillTransfer } from './remoteSkillTransfer'

const current = 'a'.repeat(64)
const previous = 'b'.repeat(64)
const item = {
  kind: 'skill', name: 'example',
  data: { action: 'upload', confirmed: true, version: current, index: 0, count: 1 },
}
const local = async () => ({ items: [item] })

it.each(['preview', 'apply'])('requires a fresh conflict after cancelling replacement during %s', async stage => {
  let started!: () => void
  const pending = new Promise<void>(resolve => { started = resolve })
  let finish!: (value: Record<string, unknown>) => void
  const late = new Promise<Record<string, unknown>>(resolve => { finish = resolve })
  let cancelled = false
  const remote = vi.fn(async (path: string, body: unknown) => {
    const { data } = body as { data: { action: string; replace?: string } }
    if (data.action === 'cancel') {
      cancelled = true
      return { status: 'added' }
    }
    if (!data.replace) return { status: 'conflict', version: previous }
    if (!cancelled && path.endsWith(stage)) {
      started()
      return late
    }
    return path.endsWith('preview') ? { status: 'ready', next: 0 } : { status: 'added', version: current, previous }
  })
  const transfer = new RemoteSkillTransfer(local, remote, new AbortController().signal)
  const { id } = transfer.list(['example'])[0]!
  expect((await transfer.run(id, 'upload')).status).toBe('conflict')
  const replacing = transfer.run(id, 'replace')
  await pending
  await transfer.run(id, 'cancel')
  finish(stage === 'preview' ? { status: 'ready', next: 0 } : { status: 'added', version: current, previous })
  expect((await replacing).status).toBe('failed')
  expect(remote).toHaveBeenLastCalledWith('/sync/apply', {
    ...item, data: { action: 'cancel', version: current },
  }, expect.any(AbortSignal))
  await expect(transfer.run(id, 'replace')).rejects.toThrow()
  expect((await transfer.run(id, 'upload')).status).toBe('conflict')
  expect(remote).toHaveBeenLastCalledWith('/sync/preview', item, expect.any(AbortSignal))
  expect(await transfer.run(id, 'replace')).toMatchObject({ status: 'added', rollback: true })
})

it('recovers a verified replacement receipt on a new connection and waits for explicit rollback', async () => {
  const remote = vi.fn()
    .mockResolvedValueOnce({ status: 'added', version: current, previous })
    .mockResolvedValueOnce({ status: 'ready' })
    .mockResolvedValueOnce({ status: 'added', version: previous })
  const transfer = new RemoteSkillTransfer(local, remote, new AbortController().signal)
  const { id } = transfer.list(['example'])[0]!
  expect(await transfer.run(id, 'upload')).toMatchObject({ status: 'added', rollback: true })
  expect(remote).toHaveBeenCalledTimes(1)
  expect((await transfer.run(id, 'rollback')).status).toBe('restored')
  const rollback = { ...item, data: { action: 'rollback', confirmed: true, version: previous, replace: current } }
  expect(remote.mock.calls.slice(1).map(call => call.slice(0, 2))).toEqual([
    ['/sync/preview', rollback], ['/sync/apply', rollback],
  ])
})

it('exports a fresh selection of the same skill, confirms each replacement and restores only its immediate predecessor', async () => {
  const next = 'c'.repeat(64)
  let source = current
  const exportSkill = vi.fn(async () => ({ items: [{ ...item, data: { ...item.data, version: source } }] }))
  const remote = vi.fn()
    .mockResolvedValueOnce({ status: 'conflict', version: previous })
    .mockResolvedValueOnce({ status: 'ready', next: 0 })
    .mockResolvedValueOnce({ status: 'added', version: current, previous })
    .mockResolvedValueOnce({ status: 'conflict', version: current })
    .mockResolvedValueOnce({ status: 'ready', next: 0 })
    .mockResolvedValueOnce({ status: 'added', version: next, previous: current })
    .mockResolvedValueOnce({ status: 'ready' })
    .mockResolvedValueOnce({ status: 'added', version: current })
  const transfer = new RemoteSkillTransfer(exportSkill, remote, new AbortController().signal)
  const first = transfer.list(['example'])[0]!
  expect((await transfer.run(first.id, 'upload')).status).toBe('conflict')
  expect(await transfer.run(first.id, 'replace')).toMatchObject({ status: 'added', rollback: true })
  source = next
  const second = transfer.list(['example'])[0]!
  expect(second.id).not.toBe(first.id)
  await expect(transfer.run(first.id, 'rollback')).rejects.toThrow()
  await expect(transfer.run(second.id, 'replace')).rejects.toThrow()
  expect(await transfer.run(second.id, 'upload')).toMatchObject({
    status: 'conflict', localVersion: next.slice(0, 12), remoteVersion: current.slice(0, 12),
  })
  expect(remote.mock.calls[3]![1].data).toEqual({ ...item.data, version: next })
  expect(exportSkill).toHaveBeenCalledTimes(3)
  await expect(transfer.run(second.id, 'rollback')).rejects.toThrow()
  expect(await transfer.run(second.id, 'replace')).toMatchObject({ status: 'added', rollback: true })
  expect(remote.mock.calls[5]![1].data).toEqual({ ...item.data, version: next, replace: current })
  expect((await transfer.run(second.id, 'rollback')).status).toBe('restored')
  expect(remote.mock.calls[7]![1].data).toEqual({ action: 'rollback', confirmed: true, version: current, replace: next })
  await expect(transfer.run(second.id, 'rollback')).rejects.toThrow()
})

it('keeps rollback available on reselection but refuses to overwrite a remote edit', async () => {
  const remote = vi.fn()
    .mockResolvedValueOnce({ status: 'added', version: current, previous })
    .mockResolvedValueOnce({ status: 'conflict', version: 'c'.repeat(64) })
  const transfer = new RemoteSkillTransfer(local, remote, new AbortController().signal)
  await transfer.run(transfer.list(['example'])[0]!.id, 'upload')
  const fresh = transfer.list(['example'])[0]!
  expect(fresh).toMatchObject({ status: 'ready', rollback: true })
  expect(await transfer.run(fresh.id, 'rollback')).toMatchObject({ status: 'changed', rollback: false })
  expect(remote.mock.calls[1]![1].data).toEqual({ action: 'rollback', confirmed: true, version: previous, replace: current })
  expect(remote.mock.calls.map(call => call[0])).toEqual(['/sync/preview', '/sync/preview'])
  await expect(transfer.run(fresh.id, 'rollback')).rejects.toThrow()
})

it.each([undefined, current, 'invalid'])('does not offer rollback for an unusable receipt: %s', async receipt => {
  const remote = async () => ({ status: 'added', version: current, previous: receipt })
  const transfer = new RemoteSkillTransfer(local, remote, new AbortController().signal)
  const { id } = transfer.list(['example'])[0]!
  expect((await transfer.run(id, 'upload')).rollback).toBe(false)
  await expect(transfer.run(id, 'rollback')).rejects.toThrow()
})

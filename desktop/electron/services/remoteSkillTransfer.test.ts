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

it.each([undefined, current, 'invalid'])('does not offer rollback for an unusable receipt: %s', async receipt => {
  const remote = async () => ({ status: 'added', version: current, previous: receipt })
  const transfer = new RemoteSkillTransfer(local, remote, new AbortController().signal)
  const { id } = transfer.list(['example'])[0]!
  expect((await transfer.run(id, 'upload')).rollback).toBe(false)
  await expect(transfer.run(id, 'rollback')).rejects.toThrow()
})

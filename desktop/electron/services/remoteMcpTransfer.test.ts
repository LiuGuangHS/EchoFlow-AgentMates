import { expect, it, vi } from 'vitest'
import { RemoteSyncNotExecuted } from './remoteHostConnection'
import { RemoteMcpTransfer } from './remoteMcpTransfer'

const receipt = '1f47a6a2-485a-47c2-956e-03c9088cf1b3'
const item = { kind: 'mcp', name: 'fixture', data: { command: 'mcp-private' } } as const

it('offers only explicit rollback after reconnect and keeps the receipt out of choices', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce({ status: 'added', receipt, checks: { connection: 'ok', private: 'secret' } })
    .mockResolvedValueOnce({ status: 'restored' })
  const previous = new RemoteMcpTransfer(send).list([item])[0]!
  const transfer = new RemoteMcpTransfer(send)
  const { id } = transfer.list([item])[0]!
  await expect(transfer.run(previous.id, 'rollback')).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  const choice = await transfer.run(id, 'preflight')
  expect(choice).toEqual({ id, name: item.name, status: 'added', operation: 'rollback',
    checks: { connection: 'ok' }, changes: [] })
  await expect(transfer.run(id, 'replace')).rejects.toThrow()
  await expect(transfer.run(id, 'apply')).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith('/sync/preview', {
    ...item, data: { action: 'preflight', scope: 'user', config: item.data },
  })
  expect((await transfer.run(id, 'rollback')).status).toBe('restored')
  expect(send).toHaveBeenLastCalledWith('/sync/apply', {
    kind: 'mcp', name: item.name, data: { action: 'rollback', scope: 'user', receipt },
  })
  await expect(transfer.run(id, 'rollback')).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(2)
})

it('allows a fresh preflight on reselection after a match without an action and keeps a live rollback', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce({ status: 'added', checks: { connection: 'ok' } })
    .mockResolvedValueOnce({ status: 'ready', receipt, checks: { connection: 'ok' } })
    .mockResolvedValueOnce({ status: 'added' })
    .mockResolvedValueOnce({ status: 'restored' })
  const transfer = new RemoteMcpTransfer(send, true)
  const original = transfer.list([item])[0]!
  expect((await transfer.run(original.id, 'preflight')).operation).toBeUndefined()
  const selected = transfer.list([item])[0]!
  expect(selected).toEqual({ id: selected.id, name: item.name, status: 'idle', operation: 'preflight' })
  await expect(transfer.run(original.id, 'preflight')).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
  expect((await transfer.run(selected.id, 'preflight')).operation).toBe('apply')
  expect((await transfer.run(selected.id, 'apply')).operation).toBe('rollback')
  const again = transfer.list([item])[0]!
  expect(again.operation).toBe('rollback')
  expect((await transfer.run(again.id, 'rollback')).status).toBe('restored')
  expect(send.mock.calls.map(([, entry]) => entry.data.action)).toEqual(['preflight', 'preflight', 'apply', 'rollback'])
})

it('requires a fresh preflight if the replacement or rollback response is lost', async () => {
  for (const operation of ['replace', 'rollback'] as const) {
    const send = vi.fn()
      .mockResolvedValueOnce({
        status: operation === 'replace' ? 'conflict' : 'added', receipt, checks: { connection: 'ok' },
      })
      .mockRejectedValueOnce(new Error('offline'))
    const transfer = new RemoteMcpTransfer(send)
    const { id } = transfer.list([item])[0]!
    await transfer.run(id, 'preflight')
    expect(await transfer.run(id, operation)).toMatchObject({ status: 'failed', operation: 'preflight', unconfirmed: true })
    await expect(transfer.run(id, operation)).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
  }
})

it('opts in only for supported hosts and requires a new preflight after an unconfirmed addition', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce({ status: 'ready', receipt, checks: { connection: 'ok' } })
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ status: 'added', receipt, checks: { connection: 'ok' } })
    .mockResolvedValueOnce({ status: 'restored' })
  const transfer = new RemoteMcpTransfer(send, true)
  const { id } = transfer.list([item])[0]!
  expect((await transfer.run(id, 'preflight')).operation).toBe('apply')
  expect(send).toHaveBeenCalledWith('/sync/preview', {
    ...item, data: { action: 'preflight', scope: 'user', config: item.data, recoverAddition: true },
  })
  expect(await transfer.run(id, 'apply')).toMatchObject({ status: 'failed', operation: 'preflight', unconfirmed: true })
  await expect(transfer.run(id, 'apply')).rejects.toThrow()
  const recovered = await transfer.run(id, 'preflight')
  expect(recovered.operation).toBe('rollback')
  expect(recovered.unconfirmed).toBeUndefined()
  expect((await transfer.run(id, 'rollback')).status).toBe('restored')
  expect(send.mock.calls.map(([, input]) => input.data.action)).toEqual(['preflight', 'apply', 'preflight', 'rollback'])
})

it('allows checking a legacy unconfirmed apply without replay and keeps manual retry available', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce({ status: 'ready', receipt, checks: { connection: 'ok' } })
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ status: 'failed', checks: { connection: 'failed' } })
    .mockResolvedValueOnce({ status: 'added', checks: { connection: 'ok' } })
  const transfer = new RemoteMcpTransfer(send)
  const { id } = transfer.list([item])[0]!
  await transfer.run(id, 'preflight')
  await expect(transfer.run(id, 'preflight')).rejects.toThrow()
  expect(await transfer.run(id, 'apply')).toMatchObject({ status: 'failed', operation: 'apply', unconfirmed: true })
  expect(await transfer.run(id, 'preflight')).toMatchObject({ operation: 'preflight', unconfirmed: true })
  const checked = await transfer.run(id, 'preflight')
  expect(checked.status).toBe('added')
  expect(checked.unconfirmed).toBeUndefined()
  expect(checked.operation).toBeUndefined()
  expect(send.mock.calls.map(([, entry]) => entry.data.action)).toEqual(['preflight', 'apply', 'preflight', 'preflight'])
})

it('distinguishes an unreadable write result from failed preflight and definite rejections', async () => {
  const ready = { status: 'ready', receipt, checks: { connection: 'ok' } }
  const send = vi.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(ready)
    .mockRejectedValueOnce(new RemoteSyncNotExecuted())
    .mockResolvedValueOnce(ready)
    .mockResolvedValueOnce({ status: 'failed' })
    .mockResolvedValueOnce(ready)
    .mockResolvedValueOnce({})
  const transfer = new RemoteMcpTransfer(send, true)
  const { id } = transfer.list([item])[0]!
  expect((await transfer.run(id, 'preflight')).unconfirmed).toBeUndefined()
  for (let attempt = 0; attempt < 2; attempt++) {
    await transfer.run(id, 'preflight')
    const rejected = await transfer.run(id, 'apply')
    expect(rejected.status).toBe('failed')
    expect(rejected.unconfirmed).toBeUndefined()
  }
  await transfer.run(id, 'preflight')
  expect(await transfer.run(id, 'apply')).toMatchObject({ operation: 'preflight', unconfirmed: true })
})

it('does not grant rollback for missing or malformed receipts or failed checks', async () => {
  for (const reply of [
    { checks: { connection: 'ok' } },
    { receipt: '-'.repeat(36), checks: { connection: 'ok' } },
    { receipt, checks: { connection: 'failed' } },
    { receipt },
  ]) {
    const send = vi.fn().mockResolvedValue({ status: 'added', ...reply })
    const transfer = new RemoteMcpTransfer(send)
    const { id } = transfer.list([item])[0]!
    expect((await transfer.run(id, 'preflight')).operation).toBeUndefined()
    await expect(transfer.run(id, 'rollback')).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(1)
  }
})

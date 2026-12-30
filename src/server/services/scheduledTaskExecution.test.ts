import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ScheduledTaskBusyError, withScheduledTaskExecution } from './scheduledTaskExecution.js'

test.each(['task', 'session'] as const)('a stale %s owner cannot publish or release the replacement lease', async kind => {
  const directory = await mkdtemp(join(tmpdir(), 'scheduled-lease-'))
  const task = { id: 'original', execution: { kind: 'session' as const, targetSessionId: 'shared' } }
  const next = kind === 'task' ? { id: task.id } : { ...task, id: 'next' }
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const published: string[] = []
  const oldOwner = withScheduledTaskExecution(directory, task, async lease => {
    first.resolve()
    await resume.promise
    lease.assertHeld()
    published.push('expired')
  })
  let newOwner: Promise<void> | undefined
  try {
    await Promise.race([first.promise, oldOwner])
    const locks = (await readdir(directory)).filter(file => file.startsWith(kind + '-') && file.endsWith('.lock'))
    expect(locks).toHaveLength(1)
    await utimes(join(directory, locks[0]!), 1, 1)
    newOwner = withScheduledTaskExecution(directory, next, async lease => {
      second.resolve()
      await release.promise
      lease.assertHeld()
      published.push('current')
    })
    await Promise.race([second.promise, newOwner])
    resume.resolve()
    await expect(oldOwner).rejects.toThrow()
    expect(published).toEqual([])
    await expect(withScheduledTaskExecution(directory, next, async () => 'overlap')).rejects.toBeInstanceOf(ScheduledTaskBusyError)
    release.resolve()
    await newOwner
    expect(published).toEqual(['current'])
    expect(await readdir(directory)).toEqual([])
  } finally {
    resume.resolve()
    release.resolve()
    await Promise.allSettled([oldOwner, newOwner])
    await rm(directory, { recursive: true, force: true })
  }
})

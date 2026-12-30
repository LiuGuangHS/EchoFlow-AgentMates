import { join } from 'node:path'
import { appendFile } from 'node:fs/promises'
import { offlineFetch } from '../../__tests__/helpers/offlineFetch.js'
import { ApiError } from '../../middleware/errorHandler.js'
import { migrationMaintenance } from '../../migrationMaintenance.js'
import { CronScheduler } from '../cronScheduler.js'
import { CronService, type CronTask } from '../cronService.js'
import { setScheduledSessionTaskExecutor } from '../scheduledTaskExecution.js'

const [mode, ...commands] = process.argv.slice(2)
const file = (name: string) => join(process.cwd(), name)
const deliveries: string[] = []
const errors: { status: number; code?: string }[] = []
let tasks: CronTask[] | undefined
const entered = Promise.withResolvers<void>()
const released = Promise.withResolvers<void>()

async function barrier(name = 'ready') {
  await Bun.write(file(name), '')
  while (!await Bun.file(file(name + '.release')).exists()) await Bun.sleep(10)
}

// Pause only the first listing. Admission must still read the current task.
class FixtureCron extends CronService {
  private delayed = mode === 'snapshot'
  override async listTasks() {
    const tasks = await super.listTasks()
    if (this.delayed) {
      this.delayed = false
      await barrier()
    }
    return tasks
  }
}

const cron = new FixtureCron()
const scheduler = new CronScheduler(cron)
const originalFetch = globalThis.fetch
if (mode === 'notify' || mode === 'recover') {
  globalThis.fetch = offlineFetch(async (_, init) => {
    const id = JSON.parse(String(init?.body)).chat_id
    await appendFile(join(process.env.CLAUDE_CONFIG_DIR!, 'sent.txt'), String(id) + '\n')
    if (mode === 'notify') await barrier()
    return Response.json({ ok: true })
  })
}
const restore = setScheduledSessionTaskExecutor({
  canStart: async () => true,
  async execute(input) {
    if (!await input.canSend()) return { status: 'failed', error: 'delivery refused' }
    deliveries.push(input.task.id)
    entered.resolve()
    if (mode === 'hold') await released.promise
    return { status: 'completed', output: 'fixture' }
  },
})

try {
  if (mode === 'recover') {
    scheduler.start()
    await migrationMaintenance.drain()
    await barrier()
  }
  for (const command of commands) {
    if (command === 'list') {
      tasks = await cron.listTasks()
      continue
    }
    if (command === 'edit') {
      await cron.updateTask('main', { execution: { kind: 'session', targetSessionId: 'replacement' } })
      continue
    }
    if (command.startsWith('tick:')) {
      await scheduler.tick(new Date(Number(command.slice(5))))
    } else {
      const task = await cron.getTask(command)
      if (!task) throw new Error('Missing task ' + command)
      try {
        await scheduler.startManualTask(task)
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
        errors.push({ status: error.statusCode, code: error.code })
      }
    }
    if (mode === 'hold') {
      // Manual admission has returned, but the execution still owns both keys.
      await entered.promise
      await barrier()
      released.resolve()
    }
    await migrationMaintenance.drain()
  }
  await Bun.write(file('result.json'), JSON.stringify({ deliveries, errors, tasks }))
  // Keep the owner alive to distinguish normal lease release from exit cleanup.
  if (mode === 'hold') await barrier('drained')
} finally {
  released.resolve()
  restore()
  scheduler.stop()
  globalThis.fetch = originalFetch
}

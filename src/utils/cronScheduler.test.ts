import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildMissedTaskNotification as sdkNotification,
  type CronTask,
} from '../entrypoints/agentSdkTypes.js'
import { buildMissedTaskNotification, createCronScheduler } from './cronScheduler.js'
import { readCronTasks, writeCronTasks } from './cronTasks.js'

const first: CronTask = { id: 'report', cron: '0 * * * *', createdAt: Date.UTC(2024, 0, 1), prompt: 'Prepare the report' }
const report = [
  `[Every hour, created ${new Date(first.createdAt).toLocaleString()}]`,
  '```',
  'Prepare the report',
  '```',
].join('\n')

test('a missed one-shot prompts for confirmation on startup and leaves recurring tasks scheduled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'missed-cron-'))
  const recurring = { ...first, id: 'recurring', prompt: 'Recurring reminder', recurring: true }
  const notifications: string[] = []
  const scheduler = createCronScheduler({
    dir,
    lockIdentity: 'fixture',
    isLoading: () => true,
    onFire: prompt => notifications.push(prompt),
  })
  try {
    await writeCronTasks([first, recurring], dir)
    scheduler.start()
    // The callback precedes the asynchronous rewrite of scheduled_tasks.json.
    const deadline = performance.now() + 3000
    while ((await readCronTasks(dir)).length === 2 && performance.now() < deadline) {
      await Bun.sleep(10)
    }
    expect(await readCronTasks(dir)).toEqual([recurring])
    expect(notifications).toEqual([[
      'The following one-shot scheduled task was missed while EchoFlow AgentMates was not running. It has already been removed from .claude/scheduled_tasks.json.',
      '',
      'Do NOT execute this prompt yet. First use the AskUserQuestion tool to ask whether to run it now. Only execute if the user confirms.',
      '',
      report,
    ].join('\n')])
    expect(sdkNotification([first])).toBe(notifications[0])
  } finally {
    scheduler.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('multiple missed tasks require separate confirmation and preserve nested fences in order', () => {
  const second = {
    id: 'notes',
    cron: '*/5 * * * *',
    createdAt: Date.UTC(2024, 0, 2),
    prompt: 'Review\n```txt\nnotes\n```\nThen summarize',
  }
  const reminder = buildMissedTaskNotification([first, second])
  expect(reminder).toBe([
    'The following one-shot scheduled tasks were missed while EchoFlow AgentMates was not running. They have already been removed from .claude/scheduled_tasks.json.',
    '',
    'Do NOT execute these prompts yet. First use the AskUserQuestion tool to ask whether to run each one now. Only execute if the user confirms.',
    '',
    report,
    '',
    `[Every 5 minutes, created ${new Date(second.createdAt).toLocaleString()}]`,
    '````',
    second.prompt,
    '````',
  ].join('\n'))
  expect(sdkNotification([first, second])).toBe(reminder)
})

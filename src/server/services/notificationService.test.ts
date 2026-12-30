import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { offlineFetch } from '../__tests__/helpers/offlineFetch.js'
import { handleScheduledTasksApi } from '../api/scheduled-tasks.js'
import { migrationMaintenance } from '../migrationMaintenance.js'
import { adapterService, type AdapterFileConfig } from './adapterService.js'
import { CronScheduler, type TaskRun } from './cronScheduler.js'
import { CronService, type TaskNotificationConfig } from './cronService.js'
import { captureTaskReminders, sendTaskNotification } from './notificationService.js'
import {
  claimScheduledTaskReceipt, finishScheduledTaskReceipt, readScheduledTaskReceipts, scheduledTaskRunId,
  type ScheduledReminder,
} from './scheduledTaskReceipts.js'

const run: TaskRun = {
  id: 'run-1', taskId: 'task-1', taskName: 'private-task', startedAt: '2026-01-01T01:00:00Z',
  status: 'completed', prompt: 'private-prompt', output: 'private-output',
}
const feishu = { appId: 'private-app', appSecret: 'private-secret', pairedUsers: [{ userId: 'private-open-id' }] }
const token = () => Response.json({ code: 0, tenant_access_token: 'private-token' })
const card = () => Response.json({ code: 0 })
const telegram = { botToken: 'private-bot', allowedUsers: [701, 702] }
const sent = () => Response.json({ ok: true })
const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = []
type DeliveryStep = 'chat' | 'token' | 'card'
let firstReply: Partial<Record<DeliveryStep, Response | Error>> = {}
let configAfter: Partial<Record<DeliveryStep, unknown>> = {}
let interruptAfter: Partial<Record<DeliveryStep, AbortController>> = {}
const logs: string[] = []
const restores: (() => void)[] = []
let root: string
let savedEnv: NodeJS.ProcessEnv

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'task-notifications-'))
  savedEnv = { ...process.env }
  const environment = createSandboxedTestEnvironment(root, { CLAUDE_CONFIG_DIR: root, ECHOFLOW_LOCAL_INDEX: 'off' })
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, environment)
  const transport = spyOn(globalThis, 'fetch').mockImplementation(offlineFetch(async (input, init = {}) => {
    const url = String(input)
    requests.push({ url, init, body: JSON.parse(String(init.body)) })
    const step = url.endsWith('/sendMessage') ? 'chat' : url.endsWith('/internal') ? 'token' : 'card'
    if (step in configAfter) {
      await configure(configAfter[step])
      delete configAfter[step]
    }
    interruptAfter[step]?.abort()
    const reply = firstReply[step]
    delete firstReply[step]
    if (reply instanceof Error) throw reply
    return reply ?? { chat: sent, token, card }[step]()
  }))
  restores.push(() => transport.mockRestore())
  for (const level of ['debug', 'info', 'log', 'warn', 'error'] as const) {
    const logger = spyOn(console, level).mockImplementation((...args) => { logs.push(Bun.inspect(args)) })
    restores.push(() => logger.mockRestore())
  }
})

afterEach(async () => {
  for (const restore of restores.splice(0)) restore()
  requests.length = 0
  logs.length = 0
  firstReply = {}
  configAfter = {}
  interruptAfter = {}
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, savedEnv)
  await rm(root, { recursive: true, force: true })
})

async function configure(config: unknown) {
  const bytes = JSON.stringify(config)
  await writeFile(join(root, 'adapters.json'), bytes)
  return bytes
}

async function capabilities() {
  const url = new URL('http://localhost/api/scheduled-tasks/notification-capabilities')
  const response = await handleScheduledTasksApi(new Request(url), url, url.pathname.slice(1).split('/'))
  expect(response.status).toBe(200)
  return response.json()
}

describe('scheduled Feishu and Lark notifications', () => {
  it.each([
    ['lark', 'open.larksuite.com'],
    ['feishu', 'open.feishu.cn'],
    [undefined, 'open.feishu.cn'],
  ])('uses one approved origin for credentials and cards (domain %p)', async (domain, host) => {
    const original = await configure({ feishu: { ...feishu, domain }, futureField: 'keep' })
    expect(await capabilities()).toEqual({ channels: { desktop: true, feishu: true, telegram: false } })
    await sendTaskNotification(run, { enabled: true, channels: ['feishu'] })
    expect(requests.map(request => request.url)).toEqual([
      'https://' + host + '/open-apis/auth/v3/tenant_access_token/internal',
      'https://' + host + '/open-apis/im/v1/messages?receive_id_type=open_id',
    ])
    expect(requests[0].body).toEqual({ app_id: feishu.appId, app_secret: feishu.appSecret })
    expect(new Headers(requests[1].init.headers).get('authorization')).toBe('Bearer private-token')
    expect(requests[1].body).toMatchObject({ receive_id: 'private-open-id', msg_type: 'interactive' })
    expect(JSON.parse(String(requests[1].body.content)).schema).toBe('2.0')
    for (const { init } of requests) {
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
    }
    expect(await readFile(join(root, 'adapters.json'), 'utf8')).toBe(original)
    expect(logs.join(' ')).not.toContain('private-')
  })

  it.each(['https://private-host.invalid', 'constructor', '', null])('disables an invalid stored domain %p', async domain => {
    await configure({ feishu: { ...feishu, domain } })
    await sendTaskNotification(run, { enabled: true, channels: ['feishu'] })
    expect({ readiness: await capabilities(), calls: requests.length }).toEqual({
      readiness: { channels: { desktop: true, feishu: false, telegram: false } }, calls: 0,
    })
    expect(logs.join(' ')).not.toContain('private-')
  })

  it.each([
    ['HTTP', Response.json({ code: 0, tenant_access_token: 'private-token' }, { status: 403 })],
    ['business', Response.json({ code: 9999, msg: 'private-message' })],
    ['empty token', Response.json({ code: 0, tenant_access_token: '   ' })],
    ['invalid header', Response.json({ code: 0, tenant_access_token: 'private-\0token' })],
    ['invalid JSON', new Response('private-body')],
    ['transport', new Error('private-url')],
  ] as const)('stops on token failure (%s) without logging private data', async (_, reply) => {
    await configure({ feishu: { ...feishu, domain: 'lark' } })
    firstReply.token = reply
    await sendTaskNotification(run, { enabled: true, channels: ['feishu'] })
    expect(requests).toHaveLength(1)
    expect(logs.join(' ')).not.toContain('private-')
    expect(logs.join(' ')).toMatch(/Lark.*token/i)
  })

  it.each([
    ['business', Response.json({ code: 230020, msg: 'private-message' }), /rejected.*230020/i],
    ['HTTP', new Response('private-body', { status: 403 }), /rejected.*403/i],
    ['server', new Response('private-body', { status: 502 }), /unknown.*502/i],
    ['invalid JSON', new Response('private-body'), /unknown/i],
    ['wrong schema', Response.json({ code: 'private-code' }), /unknown/i],
    ['transport', new Error('private-url'), /unknown/i],
  ] as const)('diagnoses card failure (%s) without leaking or replaying it', async (_, reply, status) => {
    await configure({ feishu })
    firstReply.card = reply
    await sendTaskNotification(run, { enabled: true, channels: ['feishu'] })
    expect(requests).toHaveLength(2)
    expect(logs.join(' ')).not.toContain('private-')
    expect(logs.join(' ')).toMatch(/Feishu.*recipient.*1/i)
    expect(logs.join(' ')).toMatch(status)
  })
})

describe('scheduled IM recipients', () => {
  it('deduplicates old paired and allowed IDs per channel on create and update, once per run', async () => {
    const original = await configure({
      telegram: { ...telegram, pairedUsers: [{ userId: '701' }], allowedUsers: [701, 702, 702] },
      feishu: { ...feishu, domain: 'lark', pairedUsers: [{ userId: 701 }, { userId: 'ou_A' }], allowedUsers: ['701', 'ou_A', 'ou_a'] },
    })
    const endpoint = 'http://localhost/api/scheduled-tasks'
    const created = new URL(endpoint)
    const post = await handleScheduledTasksApi(new Request(created, {
      method: 'POST', body: JSON.stringify({
        cron: '0 9 * * *', recurring: true, prompt: 'fixture',
        notification: { enabled: true, channels: ['telegram', 'telegram', 'feishu'] },
      }),
    }), created, ['api', 'scheduled-tasks'])
    expect(post.status).toBe(201)
    const { task } = await post.json() as { task: { id: string; notification: TaskNotificationConfig } }
    await sendTaskNotification(run, task.notification)
    const updated = new URL(endpoint + '/' + task.id)
    const put = await handleScheduledTasksApi(new Request(updated, {
      method: 'PUT', body: JSON.stringify({ notification: { enabled: true, channels: ['feishu', 'feishu', 'telegram'] } }),
    }), updated, ['api', 'scheduled-tasks', task.id])
    expect(put.status).toBe(200)
    const result = await put.json() as { task: { notification: TaskNotificationConfig } }
    await sendTaskNotification({ ...run, id: 'run-2' }, result.task.notification)
    expect(requests.map(({ body }) => body.chat_id ?? body.receive_id ?? 'token')).toEqual([
      701, 702, 'token', '701', 'ou_A', 'ou_a',
      'token', '701', 'ou_A', 'ou_a', 701, 702,
    ])
    expect(await readFile(join(root, 'adapters.json'), 'utf8')).toBe(original)
  })

  it.each([
    ['disconnect', new Error('private-url'), new Error('private-url'), 'unknown'],
    ['timeout', new DOMException('private-url', 'TimeoutError'), new DOMException('private-url', 'TimeoutError'), 'unknown'],
    ['HTTP', new Response('private-body', { status: 403 }), new Response('private-body', { status: 403 }), 'rejected'],
    ['business', Response.json({ ok: false, description: 'private-error' }), Response.json({ code: 230020 }), 'rejected'],
    ['invalid receipt', Response.json({ ok: 'true' }), new Response('private-body'), 'unknown'],
  ] as const)('continues after a first-recipient %s on both platforms without retries', async (_, firstChat, firstCard, status) => {
    await configure({ telegram, feishu: { ...feishu, allowedUsers: ['private-second'] } })
    firstReply = { chat: firstChat, card: firstCard }
    await sendTaskNotification(run, { enabled: true, channels: ['telegram', 'feishu'] })
    expect(requests.map(({ body }) => body.chat_id ?? body.receive_id ?? 'token')).toEqual([
      701, 702, 'token', 'private-open-id', 'private-second',
    ])
    expect(requests[0].body).toMatchObject({ parse_mode: 'Markdown', text: expect.stringContaining('private-output') })
    expect(requests.every(({ init }) => init.redirect === 'error' && init.signal instanceof AbortSignal)).toBe(true)
    expect(new Set(requests.map(({ init }) => init.signal)).size).toBe(5)
    expect(logs.join(' ')).not.toMatch(/private-|701|702/)
    for (const platform of ['Telegram', 'Feishu']) {
      expect(logs.some(log => log.includes(platform) && /recipient.*1/.test(log) && log.includes(status))).toBe(true)
      expect(logs.some(log => log.includes(platform) && /recipient.*2.*accepted/.test(log))).toBe(true)
    }
  })

  it('isolates invalid entries and a failed token from other recipients', async () => {
    await configure({
      feishu,
      telegram: { ...telegram, pairedUsers: [null, {}, { userId: '1e3' }, { userId: '701' }], allowedUsers: [false, {}, 702] },
    })
    firstReply.token = new Error('private-url')
    await sendTaskNotification(run, { enabled: true, channels: ['feishu', 'telegram'] })
    expect(requests.map(({ body }) => body.chat_id ?? 'token')).toEqual(['token', 701, 702])
    expect(logs.join(' ')).not.toContain('private-')
  })

  it('does not advertise or contact channels without eligible recipients or valid credentials', async () => {
    for (const config of [
      { telegram: { ...telegram, allowedUsers: [0, -1, 1.5, '1e3', '9007199254740992'] }, feishu: { ...feishu, pairedUsers: [] } },
      { telegram: { ...telegram, allowedUsers: '701' }, feishu: { ...feishu, pairedUsers: [null, { userId: ' ' }, { userId: {} }] } },
      { telegram: { ...telegram, botToken: '****vate' }, feishu: { ...feishu, appSecret: '   ' } },
    ]) {
      await configure(config)
      await sendTaskNotification(run, { enabled: true, channels: ['telegram', 'feishu'] })
      expect(requests).toHaveLength(0)
      expect(await capabilities()).toEqual({ channels: { desktop: true, feishu: false, telegram: false } })
    }
  })

  it('skips disabled and desktop-only notifications', async () => {
    await configure({ telegram, feishu })
    await sendTaskNotification(run, { enabled: false, channels: ['telegram', 'feishu'] })
    await sendTaskNotification(run, { enabled: true, channels: ['desktop'] })
    expect(requests).toHaveLength(0)
  })

  it('keeps configuration read errors out of notification logs', async () => {
    const read = spyOn(adapterService, 'getRawConfig').mockRejectedValue(new Error('private-config'))
    restores.push(() => read.mockRestore())
    await sendTaskNotification(run, { enabled: true, channels: ['telegram', 'feishu'] })
    expect(requests).toHaveLength(0)
    expect(logs.join(' ')).toMatch(/config/i)
    expect(logs.join(' ')).not.toContain('private-')
  })
})

describe('scheduled reminder receipts', () => {
  const notification: TaskNotificationConfig = { enabled: true, channels: ['telegram', 'telegram'] }
  const cards: TaskNotificationConfig = { enabled: true, channels: ['feishu'] }
  // Stored v1 recipient tags for the two allowed Telegram users in run-1.
  const first = '135cbcd20058af022c8dcc88d0cc8b2dcef634f340ed4671f49441d03361c725'
  const second = '93902e62d45dcbec5f46c3d19c1bf8fbf8fe6bcbbc8526caf69d7d5ea91289b0'

  it('captures only deduplicated run-bound recipients and resumes a mixed receipt from disk', async () => {
    const both: TaskNotificationConfig = { enabled: true, channels: ['desktop', 'feishu', 'telegram', 'feishu'] }
    const original = {
      feishu: { ...feishu, domain: 'lark', allowedUsers: ['private-open-id', 'private-peer'] },
      telegram: { ...telegram, pairedUsers: [{ userId: '701' }], allowedUsers: [701, 702, 702] },
    }
    await configure(original)
    const occurrenceId = 'manual:' + run.taskId + ':fixture'
    const runId = scheduledTaskRunId(occurrenceId)
    const completed = { ...run, id: runId, occurrenceId, scheduledFor: run.startedAt, completedAt: run.startedAt }
    const claim = {
      version: 1 as const, taskId: run.taskId, taskRevision: 1, occurrenceId, runId, admitted: true,
      scheduledFor: run.startedAt, claimedAt: run.startedAt, ownerPid: process.pid, state: 'claimed' as const,
      snapshot: { taskName: run.taskName, prompt: run.prompt, createdAt: 1 },
    }
    expect(await claimScheduledTaskReceipt(claim)).toBe(true)
    const reminders = await captureTaskReminders(runId, both)
    expect(reminders.map(item => item.channel)).toEqual(['feishu', 'feishu', 'telegram', 'telegram'])
    expect(reminders.every(item => item.state === 'pending' && /^[a-f0-9]{64}$/.test(item.recipient))).toBe(true)
    expect(JSON.stringify(reminders)).not.toContain('private-')
    expect(await captureTaskReminders('other-run', both)).not.toEqual(reminders)
    expect(requests).toHaveLength(0)
    await finishScheduledTaskReceipt({ ...claim, reminders }, completed)

    async function resume() {
      const [receipt] = await readScheduledTaskReceipts()
      await sendTaskNotification(completed, both, {
        reminders: receipt!.reminders!, signal: new AbortController().signal, allowed: async () => true,
        save: () => finishScheduledTaskReceipt(receipt!, completed),
      })
    }
    firstReply = { token: new Error('private-lost-token'), chat: new Error('private-lost-response') }
    await expect(resume()).rejects.toThrow('token unavailable')
    expect((await readScheduledTaskReceipts())[0]!.reminders!.map(item => item.state))
      .toEqual(['pending', 'pending', 'unknown', 'accepted'])
    await configure({ ...original, feishu: { ...original.feishu, allowedUsers: ['private-open-id', 'private-new'] } })
    firstReply.card = Response.json({ code: 230020, msg: 'private-message' })
    await resume()
    await resume()
    expect(requests.map(({ body }) => body.chat_id ?? body.receive_id ?? 'token'))
      .toEqual(['token', 701, 702, 'token', 'private-open-id'])
    expect((await readScheduledTaskReceipts())[0]!.reminders!.map(item => item.state))
      .toEqual(['rejected', 'cancelled', 'unknown', 'accepted'])
    expect(requests.every(({ init }) => init.redirect === 'error' && init.signal instanceof AbortSignal)).toBe(true)
    expect(new Set(requests.map(request => request.init.signal)).size).toBe(requests.length)
    expect(logs.join(' ')).not.toMatch(/private-|701|702/)
  })

  it.each(['task', 'bot', 'secret', 'region', 'pairing'])('cancels a pending card before token acquisition after a change to %s', async change => {
    const original = { ...feishu, domain: 'lark', pairedUsers: [{ userId: 'private-user', pairedAt: 1 }] }
    await configure({ feishu: original })
    const reminders = await captureTaskReminders(run.id, cards)
    const current = structuredClone(original)
    if (change === 'bot') current.appId = 'private-replacement'
    if (change === 'secret') current.appSecret = 'private-replacement'
    if (change === 'region') current.domain = 'feishu'
    if (change === 'pairing') current.pairedUsers[0]!.pairedAt++
    await configure({ feishu: current })
    const delivery = {
      reminders, signal: new AbortController().signal, allowed: async () => change !== 'task',
      save: async () => {},
    }
    await sendTaskNotification(run, cards, delivery)
    expect(reminders.map(item => item.state)).toEqual(['cancelled'])
    await configure({ feishu: original })
    await sendTaskNotification(run, cards, { ...delivery, allowed: async () => true })
    expect(requests).toHaveLength(0)
  })

  it.each(['task', 'bot', 'pairing'])('rechecks %s after saving the pre-submission receipt', async change => {
    const config = { botToken: telegram.botToken, pairedUsers: [{ userId: 701, pairedAt: 1 }] }
    await configure({ telegram: config })
    const reminders = await captureTaskReminders(run.id, notification)
    let active = true
    await sendTaskNotification(run, notification, {
      reminders, signal: new AbortController().signal, allowed: async channel => active && channel === 'telegram',
      save: async () => {
        if (reminders[0]!.state !== 'unknown') return
        if (change === 'task') active = false
        if (change === 'bot') config.botToken = 'private-replacement'
        if (change === 'pairing') config.pairedUsers[0]!.pairedAt++
        await configure({ telegram: config })
      },
    })
    expect(requests).toHaveLength(0)
    expect(reminders[0]!.state).toBe('cancelled')
  })

  it.each(['interrupted', 'lost response', 'invalid token'])('keeps recipients pending across a restart after token acquisition is %s', async reason => {
    await configure({ feishu: { ...feishu, domain: 'lark', allowedUsers: ['private-second'] } })
    const reminders = await captureTaskReminders(run.id, cards)
    const controller = new AbortController()
    if (reason === 'interrupted') {
      interruptAfter.token = controller
    } else {
      firstReply.token = reason === 'lost response' ? new Error('private-url') : Response.json({ code: 0 })
    }
    const saves: string[][] = []
    const delivery = {
      reminders, signal: controller.signal, allowed: async () => true,
      save: async () => { saves.push(reminders.map(item => item.state)) },
    }
    const failure = await sendTaskNotification(run, cards, delivery).catch(error => error)
    expect(reminders.map(item => item.state)).toEqual(['pending', 'pending'])
    expect(saves).toEqual([])
    expect(requests.map(({ body }) => body.app_id)).toEqual([feishu.appId])
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).not.toContain('private-')

    const restored = structuredClone(reminders)
    await sendTaskNotification(run, cards, {
      ...delivery, reminders: restored, signal: new AbortController().signal,
      save: async () => { saves.push(restored.map(item => item.state)) },
    })
    expect(requests.map(({ body }) => body.receive_id ?? 'token')).toEqual([
      'token', 'token', 'private-open-id', 'private-second',
    ])
    expect(saves).toEqual([
      ['unknown', 'pending'], ['accepted', 'pending'], ['accepted', 'unknown'], ['accepted', 'accepted'],
    ])
    expect(logs.join(' ')).not.toContain('private-')
  })

  it('obtains the token before checkpointing and blocks the card on a failed write', async () => {
    await configure({ feishu })
    const reminders = await captureTaskReminders(run.id, cards)
    const failure = new Error('fixture: receipt unavailable')
    const result = await sendTaskNotification(run, cards, {
      reminders, signal: new AbortController().signal, allowed: async () => true,
      save: async () => {
        expect(reminders[0]!.state).toBe('unknown')
        throw failure
      },
    }).catch(error => error)
    expect(requests.map(({ body }) => body.app_id)).toEqual([feishu.appId])
    expect(result).toBe(failure)
    expect(reminders[0]!.state).toBe('pending')
  })

  it('rechecks the original bot after token acquisition before recording any submission', async () => {
    await configure({ feishu })
    const reminders = await captureTaskReminders(run.id, cards)
    const saves: string[] = []
    configAfter.token = { feishu: { ...feishu, domain: 'lark' } }
    await sendTaskNotification(run, cards, {
      reminders, signal: new AbortController().signal, allowed: async () => true,
      save: async () => { saves.push(reminders[0]!.state) },
    })
    expect(saves).toEqual(['cancelled'])
    expect(requests.map(({ body }) => body.app_id)).toEqual([feishu.appId])
  })

  it.each(['lost response', 'lost acknowledgement write'])('never resubmits a card after a %s', async reason => {
    await configure({ feishu: { ...feishu, allowedUsers: ['private-second'] } })
    const reminders = await captureTaskReminders(run.id, cards)
    let stored = structuredClone(reminders)
    if (reason === 'lost response') firstReply.card = new Error('private-lost-response')
    const delivery = {
      reminders, signal: new AbortController().signal, allowed: async () => true,
      save: async () => {
        if (reminders[0]!.state === 'accepted') throw new Error('fixture: lost acknowledgement')
        stored = structuredClone(reminders)
      },
    }
    const attempt = sendTaskNotification(run, cards, delivery)
    if (reason === 'lost response') await attempt
    else await expect(attempt).rejects.toThrow('fixture: lost acknowledgement')
    expect(stored[0]!.state).toBe('unknown')
    await sendTaskNotification(run, cards, { ...delivery, reminders: stored, save: async () => {} })
    expect(requests.flatMap(({ body }) => body.receive_id ? [body.receive_id] : []))
      .toEqual(['private-open-id', 'private-second'])
    expect(stored.map(item => item.state)).toEqual(['unknown', 'accepted'])
    expect(logs.join(' ')).not.toContain('private-')
  })

  it('resumes only pending recipients and checkpoints each submission before fetch', async () => {
    await configure({ telegram })
    const reminders: ScheduledReminder[] = [
      { channel: 'telegram', recipient: first, state: 'unknown' },
      { channel: 'telegram', recipient: second, state: 'pending' },
    ]
    const saves: string[] = []
    const delivery = {
      reminders, signal: new AbortController().signal, allowed: async () => true,
      save: async () => { saves.push(reminders[1]!.state + ':' + requests.length) },
    }
    await sendTaskNotification(run, notification, delivery)
    expect(requests.map(({ body }) => body.chat_id)).toEqual([702])
    expect(saves).toEqual(['unknown:0', 'accepted:1'])
    expect(reminders.map(item => item.state)).toEqual(['unknown', 'accepted'])
    await sendTaskNotification(run, notification, delivery)
    expect(requests).toHaveLength(1)
  })

  it('blocks fetch when the pre-submission receipt write fails', async () => {
    await configure({ telegram })
    const reminders: ScheduledReminder[] = [{ channel: 'telegram', recipient: first, state: 'pending' }]
    const failure = new Error('fixture: receipt unavailable')
    const result = await sendTaskNotification(run, notification, {
      reminders, signal: new AbortController().signal, allowed: async () => true,
      save: async () => { throw failure },
    }).catch(error => error)
    expect(requests).toHaveLength(0)
    expect(result).toBe(failure)
    expect(reminders[0]!.state).toBe('pending')
  })

  it('interrupts an in-flight submission and leaves the next recipient for restart', async () => {
    await configure({ telegram })
    const reminders = await captureTaskReminders(run.id, notification)
    const controller = new AbortController()
    interruptAfter.chat = controller
    firstReply.chat = new Error('private-interrupted')
    const delivery = {
      reminders, signal: controller.signal, allowed: async () => true, save: async () => {},
    }
    await expect(sendTaskNotification(run, notification, delivery)).rejects.toThrow()
    expect(requests[0]!.init.signal?.aborted).toBe(true)
    expect(reminders.map(item => item.state)).toEqual(['unknown', 'pending'])
    await sendTaskNotification(run, notification, { ...delivery, signal: new AbortController().signal })
    expect(requests.map(({ body }) => body.chat_id)).toEqual([701, 702])
    expect(reminders.map(item => item.state)).toEqual(['unknown', 'accepted'])
    expect(logs.join(' ')).not.toContain('private-')
  })

  it('preserves pending recipients when the current configuration cannot be verified', async () => {
    await configure({ telegram })
    const reminders = await captureTaskReminders(run.id, notification)
    const read = spyOn(adapterService, 'getRawConfig').mockRejectedValue(new Error('private-config'))
    restores.push(() => read.mockRestore())
    const delivery = {
      reminders, signal: new AbortController().signal, allowed: async () => true, save: async () => {},
    }
    await expect(sendTaskNotification(run, notification, delivery)).rejects.toThrow('Cannot verify scheduled reminder recipients')
    expect(reminders.map(item => item.state)).toEqual(['pending', 'pending'])
    expect(await captureTaskReminders(run.id, notification)).toEqual([])
    expect(requests).toHaveLength(0)
    expect(logs.join(' ')).not.toContain('private-')
  })
})

describe('paired recipients and repeated notification channels', () => {
  const paired = (userId: string | number) => ({ userId, displayName: 'fixture', pairedAt: 1 })
  const feishu = { appId: 'fixture-app', appSecret: 'fixture-secret' }

  async function notify(config: AdapterFileConfig, channels: TaskNotificationConfig['channels']) {
    await configure(config)
    await sendTaskNotification(run, { enabled: true, channels })
    return requests.map(({ url, body }) => ({ url, recipient: body.chat_id ?? body.receive_id }))
  }

  it('Telegram sends once per chat across paired string IDs and numeric allowed IDs', async () => {
    const calls = await notify({
      telegram: { botToken: 'fixture', pairedUsers: [paired('42'), paired(7)], allowedUsers: [42, 9, 9] },
    }, ['telegram'])
    expect(calls.map(call => call.recipient)).toEqual(['42', 7, 9])
  })

  it('Feishu uses the domestic host by default and sends once per distinct open ID', async () => {
    const calls = await notify({
      feishu: { ...feishu, pairedUsers: [paired('ou_a'), paired('ou_a')], allowedUsers: ['ou_a', 'ou_b'] },
    }, ['feishu'])
    expect(calls.map(call => call.recipient)).toEqual([undefined, 'ou_a', 'ou_b'])
    expect(calls.every(call => new URL(call.url).host === 'open.feishu.cn')).toBe(true)
  })

  it('Lark requests both the tenant token and the message on the international host', async () => {
    const calls = await notify({ feishu: { ...feishu, domain: 'lark', allowedUsers: ['ou_a'] } }, ['feishu'])
    expect(calls.map(call => call.url)).toEqual([
      'https://open.larksuite.com/open-apis/auth/v3/tenant_access_token/internal',
      'https://open.larksuite.com/open-apis/im/v1/messages?receive_id_type=open_id',
    ])
  })

  it('repeated channels do not replay a send or suppress a separate platform', async () => {
    const calls = await notify({
      telegram: { botToken: 'fixture', allowedUsers: [42] },
      feishu: { ...feishu, allowedUsers: ['42'] },
    }, ['telegram', 'feishu', 'telegram'])
    expect(calls.map(call => call.recipient)).toEqual([42, undefined, '42'])
  })

  it('skips recipients revoked while sending to another user or waiting for a token', async () => {
    const config = {
      telegram: { botToken: 'fixture', pairedUsers: [paired(1), paired(2)], allowedUsers: [3] },
      feishu: { ...feishu, pairedUsers: [paired('old')], allowedUsers: ['keep'] },
    }
    configAfter.chat = { ...config, telegram: { ...config.telegram, pairedUsers: [] } }
    configAfter.token = { feishu: { ...config.feishu, pairedUsers: [] } }
    const calls = await notify(config, ['telegram', 'feishu'])
    expect(calls.map(call => call.recipient)).toEqual([1, 3, undefined, 'keep'])
  })

  it('keeps new pairings and new recipients out of an existing delivery', async () => {
    const config = {
      telegram: { ...telegram, pairedUsers: [paired(1), paired('2'), paired('701')] },
      feishu: { ...feishu, pairedUsers: [paired('old')], allowedUsers: ['keep'] },
    }
    configAfter.chat = {
      telegram: { ...telegram, pairedUsers: [{ ...paired(2), pairedAt: 2 }, paired(4)] },
      feishu: { ...feishu, pairedUsers: [{ ...paired('old'), pairedAt: 2 }, paired('new')], allowedUsers: ['keep'] },
    }
    const calls = await notify(config, ['telegram', 'feishu'])
    expect(calls.map(call => call.recipient)).toEqual([1, '701', 702, undefined, 'keep'])
  })

  it.each([{ appId: 'replacement' }, { appSecret: 'replacement' }, { domain: 'lark' }])(
    'does not forward a pending notification to a replacement bot (%p)', async change => {
      const config = { feishu: { ...feishu, allowedUsers: ['shared-id'] } }
      configAfter.token = { feishu: { ...config.feishu, ...change } }
      const calls = await notify(config, ['feishu'])
      expect(calls.map(call => call.recipient)).toEqual([undefined])
    },
  )

  it('stops on bot rotation before sending the next message or requesting another tenant token', async () => {
    const config = { telegram, feishu: { ...feishu, allowedUsers: ['shared-id'] } }
    configAfter.chat = {
      telegram: { ...telegram, botToken: 'replacement' },
      feishu: { ...config.feishu, appId: 'replacement' },
    }
    const calls = await notify(config, ['telegram', 'feishu'])
    expect(calls.map(call => call.recipient)).toEqual([701])
    expect(logs.join(' ')).not.toContain('private-')
  })

  it('repairs history across two restarts without replaying an unconfirmed delivery', async () => {
    await configure({ telegram })
    const notification: TaskNotificationConfig = { enabled: true, channels: ['telegram', 'telegram'] }
    const cron = new CronService()
    const task = await cron.createTask({
      prompt: run.prompt, execution: { kind: 'new-session' }, notification,
      schedule: { kind: 'once', runAt: '2099-01-01T00:00:00Z', timeZone: 'UTC' },
    })
    const startedAt = new Date().toISOString()
    const occurrenceId = 'manual:' + task.id + ':' + crypto.randomUUID()
    const receipt = {
      version: 1 as const, occurrenceId, taskId: task.id, taskRevision: task.revision ?? 1,
      runId: run.id, scheduledFor: startedAt, claimedAt: startedAt, ownerPid: process.pid, state: 'claimed' as const,
    }
    const completed = { ...run, taskId: task.id, occurrenceId, startedAt, scheduledFor: startedAt, completedAt: startedAt }
    expect(await claimScheduledTaskReceipt(receipt)).toBe(true)
    expect(await cron.admitManualRun(task, startedAt)).toBe(true)
    // Delivery starts after the run is logged, before the one-shot and receipt are finalized.
    await finishScheduledTaskReceipt({ ...receipt, admitted: true }, completed)
    await writeFile(join(root, 'scheduled_tasks_log.json'), JSON.stringify({ runs: [completed] }))
    firstReply.chat = new Error('fixture timeout')
    await sendTaskNotification(completed, notification)
    expect(logs.join(' ')).toContain('Telegram recipient #1 unknown')
    expect(requests.map(({ body }) => body.chat_id)).toEqual([701, 702])

    for (let restart = 0; restart < 2; restart++) {
      const scheduler = new CronScheduler(cron)
      try {
        scheduler.start()
        await migrationMaintenance.drain()
        expect(await readScheduledTaskReceipts()).toMatchObject([{ runId: run.id, historyWritten: true }])
        expect(await cron.getTask(task.id)).toMatchObject({ enabled: false, scheduleState: 'completed' })
        const runs = await scheduler.getTaskRuns(task.id)
        expect(runs).toHaveLength(1)
        expect(runs[0]).toMatchObject({ id: run.id, occurrenceId, status: 'completed' })
        expect(requests.map(({ body }) => body.chat_id)).toEqual([701, 702])
      } finally {
        scheduler.stop()
        await migrationMaintenance.drain()
      }
    }
  })

  it('a lost receipt never retries that recipient or suppresses other recipients', async () => {
    firstReply = { chat: new Error('fixture timeout'), card: new Error('fixture timeout') }
    const calls = await notify({
      telegram: { botToken: 'fixture', pairedUsers: [paired('42')], allowedUsers: [42, 7] },
      feishu: { ...feishu, domain: 'lark', allowedUsers: ['42', '42', 'ou_b'] },
    }, ['telegram', 'telegram', 'feishu'])
    expect(calls.map(call => call.recipient)).toEqual(['42', 7, undefined, '42', 'ou_b'])
    expect(console.error).toHaveBeenCalledTimes(2)
    expect(logs.join(' ')).toContain('Telegram recipient #1 unknown')
    expect(logs.join(' ')).toContain('Lark recipient #1 unknown')
  })
})

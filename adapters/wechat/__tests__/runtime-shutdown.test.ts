import { expect, it } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { ensureEchoFlowConfigRoot } from '../../../src/utils/echoFlowConfigRoot.js'

const run = promisify(execFile)
const entry = fileURLToPath(new URL('../index.ts', import.meta.url))
const runtime = fileURLToPath(new URL('../runtime.ts', import.meta.url))
const lifecycle = fileURLToPath(new URL('../../common/migration-lifecycle.ts', import.meta.url))
const attachmentStore = fileURLToPath(new URL('../../common/attachment/attachment-store.ts', import.meta.url))

it.each(['upload', 'receipt'] as const)('recovers an interrupted %s once without resending the file', async stage => {
  const home = await mkdtemp(join(tmpdir(), 'wechat-recover-'))
  try {
    await writeFile(join(home, 'adapters.json'), JSON.stringify({ wechat: { allowedUsers: ['fixture-chat'] } }))
    await writeFile(join(home, 'report.pdf'), 'fixture')
    const env = createSandboxedTestEnvironment(home, {
      CLAUDE_CONFIG_DIR: home, ADAPTER_DEFAULT_PROJECT_DIR: home, ADAPTER_ALLOWED_PROJECT_ROOTS: home,
      WECHAT_ACCOUNT_ID: 'fixture-account', WECHAT_BOT_TOKEN: 'fixture-token', WECHAT_BASE_URL: 'https://fixture.invalid',
      ADAPTER_SERVER_URL: 'ws://fixture.invalid',
    })
    for (const restart of [false, true]) {
      const { stdout } = await run(process.execPath, ['--no-env-file', '--eval', `
        import { writeSync } from 'node:fs'
        const restart = ${restart}
        const stage = ${JSON.stringify(stage)}
        const message = {
          message_id: 42, from_user_id: 'fixture-chat',
          item_list: [{ type: 1, text_item: { text: '/send report.pdf' } }],
        }
        const interrupted = Promise.withResolvers()
        const hold = () => {
          interrupted.resolve()
          return new Promise(() => {})
        }
        let polls = 0
        globalThis.fetch = async (url, init) => {
          switch (new URL(url).pathname) {
            case '/ilink/bot/getupdates':
              polls++
              if (!restart && polls === 2) {
                await interrupted.promise
                process.exit(0)
              }
              if (restart && polls === 3) process.exit(0)
              if (restart && stage === 'receipt') throw new DOMException('idle', 'TimeoutError')
              return Response.json({ msgs: [message], get_updates_buf: 'next' })
            case '/api/sessions/power-activity-lease': return Response.json({ ok: true })
            case '/ilink/bot/getuploadurl':
              writeSync(1, 'TICKET\\n')
              return Response.json({ ret: 0, upload_param: 'ticket' })
            case '/c2c/upload':
              if (stage === 'upload') return hold()
              return new Response(null, { headers: { 'x-encrypted-param': 'handle' } })
            case '/ilink/bot/sendmessage': {
              const item = JSON.parse(init.body).msg.item_list[0]
              if (item.type !== 1) {
                writeSync(1, 'SUBMITTED\\n')
                return hold()
              }
              writeSync(1, 'NOTICE ' + JSON.stringify(item.text_item.text) + '\\n')
              return Response.json({ ret: 0 })
            }
            default: throw Error('Unexpected fixture request')
          }
        }
        const adapter = await import(${JSON.stringify(runtime)})
        if (!restart) adapter.sessionStore.set('fixture-chat', 'fixture-session', process.cwd())
        adapter.startWeChatAdapter()
      `], { env, cwd: home, timeout: 5_000, killSignal: 'SIGKILL' })
      if (!restart) {
        expect(stdout).toContain('TICKET')
        expect(stdout.includes('SUBMITTED')).toBe(stage === 'receipt')
        continue
      }
      expect(stdout).not.toMatch(/TICKET|SUBMITTED|report\.pdf/)
      expect(stdout.match(/^NOTICE /gm) ?? []).toHaveLength(1)
      expect(stdout).toContain('微信投递批次')
      expect(stdout).toContain('中断')
      if (stage === 'upload') {
        expect(stdout).toContain('文件上传')
        expect(stdout).toContain('未发送 1')
        expect(stdout).toContain('可补发第 1 项')
      } else {
        expect(stdout).toContain('等待投递回执')
        expect(stdout).toContain('未知 1')
        expect(stdout).not.toContain('可补发')
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 15_000)

it.each(['idle poll', 'retry backoff', 'active reply', 'pending attachment GC'] as const)('quiesces WeChat during %s without consuming late updates', async (scenario) => {
  const home = await mkdtemp(join(tmpdir(), 'wechat-quiesce-'))
  const root = join(home, 'data')
  try {
    await ensureEchoFlowConfigRoot(root)
    await writeFile(join(root, 'adapters.json'), JSON.stringify({
      serverUrl: 'ws://fixture.invalid',
      wechat: { accountId: 'fixture-account', botToken: 'fixture-token', baseUrl: 'https://fixture.invalid' },
      pairing: { code: 'ABC234', expiresAt: Date.now() + 60_000 },
    }))
    const { stdout } = await run(process.execPath, ['--no-env-file', '--eval', `
      import assert from 'node:assert/strict'
      import { readFile, readdir } from 'node:fs/promises'
      import { join } from 'node:path'
      const root = process.env.CLAUDE_CONFIG_DIR
      const config = join(root, 'adapters.json')
      const initial = await readFile(config, 'utf8')
      const writers = join(root, 'echoflow-code/migrations/writers')
      const active = ${scenario === 'active reply'}
      const pendingGc = ${scenario === 'pending attachment GC'}
      const message = (id, text) => ({
        message_id: id, from_user_id: 'fixture-user-' + id, item_list: [{ type: 1, text_item: { text } }],
      })
      const late = message(2, 'ABC234')
      const started = Promise.withResolvers()
      const finishReply = Promise.withResolvers()
      const backoff = ${scenario === 'retry backoff'}
      if (backoff) {
        const warn = console.warn
        console.warn = (...args) => {
          warn(...args)
          if (String(args[0]).startsWith('[WeChat] getupdates error:')) started.resolve()
        }
      }
      let aborted = false
      let polls = 0
      let replies = 0
      globalThis.fetch = (url, init) => {
        switch (new URL(url).pathname) {
          case '/ilink/bot/getupdates':
            polls++
            if (backoff) return Response.json({ ret: 1 })
            if (active) return Response.json({ msgs: [message(1, 'ordinary message'), late] })
            return new Promise(resolve => {
              init.signal.addEventListener('abort', () => {
                aborted = true
                // A response can win the race with transport cancellation.
                resolve(Response.json({ msgs: [late] }))
              }, { once: true })
              started.resolve()
            })
          case '/ilink/bot/sendmessage':
            replies++
            started.resolve()
            return finishReply.promise
          default: throw new Error('Unexpected fixture request: ' + url)
        }
      }
      const finishGc = Promise.withResolvers()
      let gcCalls = 0
      if (pendingGc) {
        const { AttachmentStore } = await import(${JSON.stringify(attachmentStore)})
        // Hold the cleanup work while leaving AttachmentStore.gc() lifecycle tracking intact.
        AttachmentStore.prototype.gcOnce = () => {
          gcCalls++
          return finishGc.promise
        }
        await import(${JSON.stringify(runtime)})
        assert.equal(gcCalls, 0, 'importing the runtime must not start attachment GC')
      }
      const { adapterMigrationLifecycle, quiesceAdapterProcess } = await import(${JSON.stringify(lifecycle)})
      process.argv.push('--wechat')
      await import(${JSON.stringify(entry)})
      if (pendingGc) assert.equal(gcCalls, 1, 'starting the adapter must start attachment GC')
      let stage = 'fixture transport did not start'
      const watchdog = setTimeout(() => { throw new Error(stage) }, 2_000)
      await started.promise
      stage = 'WeChat migration quiescence did not complete before the fixture deadline'
      const shutdownStarted = Promise.withResolvers()
      adapterMigrationLifecycle.registerShutdown(shutdownStarted.resolve)
      let drained = false
      const shuttingDown = quiesceAdapterProcess()
      const draining = adapterMigrationLifecycle.quiesce().then(() => { drained = true })
      if (active || pendingGc) {
        await shutdownStarted.promise
        await new Promise(setImmediate)
        if (active) {
          assert.equal(drained, false, 'quiescence must wait for the reply already in progress')
          finishReply.resolve(Response.json({ ret: 0 }))
        }
        if (pendingGc) {
          assert.equal(aborted, true, 'attachment GC must not delay poll cancellation')
          assert.equal(drained, false, 'quiescence must wait for pending attachment GC')
          assert.equal((await readdir(writers)).length, 1, 'attachment GC must retain the writer lease')
          finishGc.resolve({ removed: 0, bytes: 0 })
        }
      }
      await Promise.all([draining, shuttingDown])
      clearTimeout(watchdog)
      if (!active && !backoff) assert.equal(aborted, true, 'the outstanding long poll must be cancelled')
      assert.equal(polls, 1)
      assert.equal(replies, active ? 1 : 0)
      assert.equal(await readFile(config, 'utf8'), initial, 'late update must not write pairing state')
      assert.deepEqual(await readdir(writers), [])
      console.log('WECHAT_QUIESCED')
    `], {
      cwd: home,
      env: createSandboxedTestEnvironment(home, { CLAUDE_CONFIG_DIR: root }),
      timeout: 8_000,
      killSignal: 'SIGKILL',
    })
    expect(stdout).toContain('WECHAT_QUIESCED')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 10_000)

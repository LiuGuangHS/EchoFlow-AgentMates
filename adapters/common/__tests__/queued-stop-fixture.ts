import { expect, spyOn, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as sockets from 'ws'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { enqueue } from '../chat-queue.js'
import * as migration from '../migration-lifecycle.js'
import type { ImPlatform } from '../pairing.js'
import { SessionStore } from '../session-store.js'
import { WsBridge, type ServerMessage } from '../ws-bridge.js'

export const user = 'fixture-user'

class Peer extends EventEmitter {
  readyState = 1
  constructor(readonly sessionId: string, private record: (frame: unknown) => void) { super() }
  send(raw: string) { this.record(JSON.parse(raw)) }
  receive(message: ServerMessage) { this.emit('message', JSON.stringify(message)) }
  close(code: number) {
    this.readyState = 3
    this.emit('close', code, 'fixture')
  }
}

type Fixture = {
  root: string
  spies: Array<{ mockRestore(): void }>
  lifecycle: migration.AdapterMigrationLifecycle
  notices: string[]
}
type Adapter = {
  platform: ImPlatform
  accountId: string
  chatId: string
  userId?: string | number
  stopAlias?: string
  env: Record<string, string>
  fetch?: (url: URL, init: RequestInit | undefined, notices: string[]) => Response | undefined
  start: (fixture: Fixture) => Promise<(text: string, id: number) => unknown>
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

type PermissionScenario = (chat: {
  send(text: string, id: number): Promise<void>
  receive(message: ServerMessage): Promise<void>
  queueReplies(replies: [text: string, id: number][], updates: ServerMessage[]): Promise<void>
  frames: unknown[]
  notices: string[]
}) => Promise<void>

export function testQueuedPermission(adapter: Adapter, name: string, check: PermissionScenario) {
  registerQueuedTests(adapter, name, ['permission'], check)
}

/** Hold the real inbound queue at the power lease while the active socket or turn changes. */
export function testQueuedStops(adapter: Adapter) {
  registerQueuedTests(adapter, 'binds queued /stop to the original target (%s)', [
    'same turn', 'new turn', 'reconnected', 'new lead', 'idle', 'legacy',
    'late legacy', 'legacy replacement', 'binding changed', 'revoked', 'cold active', 'legacy revoked on restore',
  ])
}

function registerQueuedTests(adapter: Adapter, name: string, modes: string[], permission?: PermissionScenario) {
  const { platform, chatId } = adapter
  test.each(modes)(
    platform + ' ' + name,
    async mode => {
      const legacy = mode.includes('legacy')
      const supportsLeases = mode !== 'idle' && mode !== 'legacy' && mode !== 'legacy replacement'
      const root = await mkdtemp(join(tmpdir(), 'im-stop-'))
      const env = createSandboxedTestEnvironment(root, {
        CLAUDE_CONFIG_DIR: root, ADAPTER_SERVER_URL: 'ws://fixture.invalid',
        ADAPTER_ALLOWED_PROJECT_ROOTS: root, ADAPTER_DEFAULT_PROJECT_DIR: root,
        WHATSAPP_AUTH_DIR: join(root, 'whatsapp-auth', 'default'),
        ECHOFLOW_LOCAL_ACCESS_TOKEN: '', ...adapter.env,
      })
      const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]))
      const lifecycle = new migration.AdapterMigrationLifecycle()
      const spies: Fixture['spies'] = []
      const notices: string[] = []
      const frames: unknown[] = []
      const leaseAtSend: number[] = []
      const unexpected: string[] = []
      const leases = new Set<string>()
      const gate = Promise.withResolvers<void>()
      const originalFetch = globalThis.fetch
      let hold = false
      let waiting = false
      let bridge!: WsBridge
      let peer!: Peer
      let turnId: string | null = mode === 'cold active' ? 'A' : null
      try {
        Object.assign(process.env, env)
        await writeFile(join(root, 'adapters.json'), JSON.stringify({
          [platform]: { allowedUsers: [adapter.userId ?? user], defaultWorkDir: root },
        }))
        const store = new SessionStore(undefined, { platform, accountId: adapter.accountId })
        store.set(chatId, 'lead', root)

        globalThis.fetch = (async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input))
          if (url.origin === 'http://fixture.invalid') {
            if (url.pathname === '/api/sessions/power-activity-lease') {
              const { leaseId, active } = JSON.parse(String(init?.body))
              if (active && hold) {
                waiting = true
                await gate.promise
              }
              if (!supportsLeases) return new Response(null, { status: 404 })
              if (active) leases.add(leaseId)
              else leases.delete(leaseId)
              return Response.json({ ok: true })
            }
            if (url.pathname.startsWith('/api/sessions/')) return Response.json({ workDir: root })
          }
          const response = adapter.fetch?.(url, init, notices)
          if (response) return response
          unexpected.push(url.pathname)
          throw new Error('Unexpected fixture request: ' + url.pathname)
        }) as typeof fetch

        const connect = WsBridge.prototype.connectSession
        spies.push(
          spyOn(migration, 'registerAdapterShutdown').mockImplementation(lifecycle.registerShutdown.bind(lifecycle)),
          spyOn(migration.adapterMigrationLifecycle, 'track').mockImplementation(lifecycle.track.bind(lifecycle)),
          spyOn(WsBridge.prototype, 'connectSession').mockImplementation(function (this: WsBridge, chat, session) {
            bridge = this
            return connect.call(this, chat, session)
          }),
        )
        const ws = sockets as unknown as { default: (url: URL) => Peer }
        const transport = spyOn(ws, 'default').mockImplementation(url => {
          const socket = new Peer(url.pathname.slice(4), frame => {
            frames.push(frame)
            leaseAtSend.push(leases.size)
          })
          peer = socket
          const hello = () => socket.receive(legacy
            ? { type: 'connected' }
            : { type: 'connected', sessionId: socket.sessionId, stopTurnId: turnId, teamStopApproval: true })
          if (mode === 'legacy revoked on restore') writeFileSync(join(root, 'adapters.json'), '{}')
          if (mode === 'late legacy' || mode === 'cold active' || mode === 'legacy revoked on restore') setImmediate(hello)
          else queueMicrotask(hello)
          return socket
        })
        spies.push(Object.assign(transport, { OPEN: 1, CLOSED: 3 }))

        const deliver = await adapter.start({ root, spies, lifecycle, notices })
        const send = async (text: string, id: number) => {
          await deliver(text, id)
          await tick()
          await enqueue(chatId, async () => {})
          await tick()
        }
        const stop = (id: number) => send(id === 3 && adapter.stopAlias ? adapter.stopAlias : '/stop', id)
        await stop(1)
        if (permission) {
          // The first inbound message restores the saved session and binds its real WS handler.
          expect(peer.sessionId).toBe('lead')
          expect(frames).toEqual([])
          notices.length = 0
          const receive = async (message: ServerMessage) => {
            peer.receive(message)
            await tick()
          }
          await permission({
            send, receive, frames, notices,
            async queueReplies(replies, updates) {
              // Hold inbound commands while the independent WS handler updates the visible cards.
              const blocked = Promise.withResolvers<void>()
              void enqueue(chatId, () => blocked.promise)
              const queued = Promise.all(replies.map(([text, id]) => send(text, id)))
              try {
                for (const update of updates) await receive(update)
              } finally {
                blocked.resolve()
                await queued
              }
            },
          })
          expect(transport).toHaveBeenCalledTimes(1)
          return
        }
        if (mode === 'legacy revoked on restore') {
          expect(frames).toEqual([])
          expect(peer.listenerCount('message')).toBe(1)
          return
        }
        if (legacy) {
          await stop(1)
          expect(frames).toEqual([{ type: 'stop_generation' }])
          expect(notices.at(-1)).toContain('已发送停止信号')
          expect(peer.listenerCount('message')).toBe(1)
          expect(leaseAtSend).toEqual([supportsLeases ? 1 : 0])
          if (mode !== 'legacy replacement') return
          frames.length = 0
          leaseAtSend.length = 0
        }
        expect(frames).toEqual([])
        if (mode === 'cold active') {
          await stop(1)
          expect(frames).toEqual([])
          await stop(3)
          expect(frames).toEqual([{ type: 'stop_generation', target: { sessionId: 'lead', turnId: 'A' } }])
          return
        }
        if (mode !== 'idle') peer.receive({ type: 'status', state: 'streaming', stopTurnId: legacy ? undefined : 'A' })
        hold = true
        const old = peer
        const pending = stop(2)
        try {
          await tick()
          expect(waiting).toBe(true)
          turnId = mode === 'new turn' || mode === 'idle' ? 'B' : 'A'
          if (mode === 'revoked') await writeFile(join(root, 'adapters.json'), '{}')
          if (mode === 'new lead' || mode === 'binding changed') store.set(chatId, 'next-lead', root)
          if (mode === 'reconnected' || mode === 'new lead') {
            old.close(1006)
            bridge.connectSession(chatId, store.get(chatId)!.sessionId)
            await tick()
            old.receive({ type: 'status', state: 'streaming', stopTurnId: 'old' })
          }
          if (mode === 'new turn' || mode === 'legacy replacement') peer.receive({ type: 'message_complete' })
          peer.receive({ type: 'status', state: 'streaming', stopTurnId: legacy ? undefined : turnId })
        } finally {
          hold = false
          gate.resolve()
          await pending
        }
        if (mode === 'revoked' || mode === 'binding changed') {
          expect(frames).toEqual([])
          expect(peer).toBe(old)
          expect(old.readyState).toBe(1)
          if (mode === 'binding changed') expect(store.get(chatId)?.sessionId).toBe('next-lead')
          return
        }
        const sessionId = mode === 'new lead' ? 'next-lead' : 'lead'
        const frame = legacy ? { type: 'stop_generation' } : { type: 'stop_generation', target: { sessionId, turnId } }
        expect(frames).toEqual(mode === 'same turn' ? [frame] : [])
        expect(notices.at(-1)).toContain(mode === 'same turn' ? '已发送停止信号' : '停止目标已变化')
        // Redelivery of the old command still belongs to A. Only a new message can stop B.
        await stop(2)
        expect(frames).toEqual(mode === 'same turn' ? [frame] : [])
        if (mode !== 'same turn') await stop(3)
        expect(frames).toEqual([frame])
        expect(leaseAtSend).toEqual([supportsLeases ? 1 : 0])
        expect(store.get(chatId)).toMatchObject({ sessionId, workDir: root })
      } finally {
        gate.resolve()
        try {
          await lifecycle.quiesce()
        } finally {
          for (const spy of spies.reverse()) spy.mockRestore()
          globalThis.fetch = originalFetch
          for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
          await rm(root, { recursive: true, force: true })
        }
        expect(leases.size).toBe(0)
        expect(unexpected).toEqual([])
      }
    },
  )
}

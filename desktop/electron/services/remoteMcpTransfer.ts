import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { RemoteSyncEntry } from '../../../src/server/services/remoteHostProtocol'
import type { RemoteMcpAction, RemoteMcpChoice } from '../../src/lib/desktopHost/remoteHosts'
import { RemoteHostFault, RemoteSyncNotExecuted } from './remoteHostConnection'

type Candidate = { choice: RemoteMcpChoice; config: unknown; receipt?: string }
type Send = (path: string, item: RemoteSyncEntry) => Promise<Record<string, unknown>>

const receiptPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export class RemoteMcpTransfer {
  private candidates = new Map<string, Candidate>()
  private running = false

  constructor(private readonly send: Send, private readonly recoverAddition = false) {}

  list(items: RemoteSyncEntry[]) {
    if (this.running) throw new RemoteHostFault('failed')
    const saved = new Map(Array.from(this.candidates.values(), item => [item.choice.name, item]))
    this.candidates.clear()
    return items.map(({ name, data }) => {
      const id = randomUUID()
      const prior = saved.get(name)
      const candidate: Candidate = prior?.choice.operation && isDeepStrictEqual(prior.config, data)
        ? { ...prior, choice: { ...prior.choice, id } }
        : { choice: { id, name, status: 'idle', operation: 'preflight' }, config: data }
      this.candidates.set(id, candidate)
      return candidate.choice
    })
  }

  async run(id: string, operation: RemoteMcpAction) {
    const candidate = this.candidates.get(id)
    if (!candidate || this.running) throw new RemoteHostFault('failed')
    const { choice } = candidate
    const preview = operation === 'preflight'
    // Legacy hosts allow manual apply retries. Checking instead must never replay the write.
    const checkLegacyApply = preview && choice.operation === 'apply' && choice.unconfirmed
    if (choice.operation !== operation && !checkLegacyApply) throw new RemoteHostFault('failed')
    const data = preview
      ? { scope: 'user', action: operation, config: candidate.config, ...(this.recoverAddition && { recoverAddition: true }) }
      : { scope: 'user', action: operation, receipt: candidate.receipt }
    // A missing response can follow a committed write. Reconcile before another mutation.
    if (operation !== 'apply' || this.recoverAddition) choice.operation = 'preflight'
    this.running = true
    try {
      const reply = await this.send(preview ? '/sync/preview' : '/sync/apply', { kind: 'mcp', name: choice.name, data })
      if (preview) {
        candidate.receipt = undefined
        choice.checks = {}
        const checks = reply.checks as Record<string, unknown> | undefined
        for (const key of ['command', 'dependency', 'environment', 'network', 'connection'] as const) {
          const value = checks?.[key]
          if (value === 'ok' || value === 'failed') choice.checks[key] = value
        }
        choice.changes = ['type', 'command', 'args', 'env', 'url', 'headers'].filter(key =>
          Array.isArray(reply.changes) && reply.changes.includes(key))
        if (choice.unconfirmed && choice.checks.connection !== 'ok') {
          choice.status = 'failed'
          return choice
        }
        if ((reply.status === 'ready' || reply.status === 'conflict' || reply.status === 'added') &&
            choice.checks.connection === 'ok' && typeof reply.receipt === 'string' && receiptPattern.test(reply.receipt)) {
          delete choice.unconfirmed
          candidate.receipt = reply.receipt
          choice.status = reply.status
          choice.operation = ({ ready: 'apply', conflict: 'replace', added: 'rollback' } as const)[reply.status]
          return choice
        }
      }
      if (reply.status === 'added' && operation !== 'rollback') {
        delete choice.unconfirmed
        choice.status = 'added'
        choice.operation = preview ? undefined : 'rollback'
      } else if (reply.status === 'restored' && operation === 'rollback') {
        delete choice.unconfirmed
        choice.status = 'restored'
        choice.operation = 'preflight'
      } else if (reply.status === 'unsupported' || reply.status === 'conflict') {
        choice.status = preview ? 'unsupported' : 'changed'
        choice.operation = 'preflight'
      } else {
        choice.status = 'failed'
        if (!preview && reply.status !== 'failed') choice.unconfirmed = true
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      choice.status = 'failed'
      if (!preview && !(error instanceof RemoteSyncNotExecuted)) choice.unconfirmed = true
    } finally {
      if (choice.operation === 'preflight') candidate.receipt = undefined
      this.running = false
    }
    return choice
  }
}

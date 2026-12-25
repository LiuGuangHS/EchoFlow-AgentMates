import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { RemoteSyncEntry } from '../../../src/server/services/remoteHostProtocol'
import type { RemoteMcpAction, RemoteMcpChoice } from '../../src/lib/desktopHost/remoteHosts'
import { RemoteHostFault } from './remoteHostConnection'

type Candidate = { choice: RemoteMcpChoice; config: unknown; receipt?: string }
type Send = (path: string, item: RemoteSyncEntry) => Promise<Record<string, unknown>>

export class RemoteMcpTransfer {
  private candidates = new Map<string, Candidate>()
  private running = false

  constructor(private readonly send: Send) {}

  list(items: RemoteSyncEntry[]) {
    if (this.running) throw new RemoteHostFault('failed')
    const saved = new Map(Array.from(this.candidates.values(), item => [item.choice.name, item]))
    this.candidates.clear()
    return items.map(({ name, data }) => {
      const id = randomUUID()
      const prior = saved.get(name)
      const candidate: Candidate = prior && isDeepStrictEqual(prior.config, data)
        ? { ...prior, choice: { ...prior.choice, id } }
        : { choice: { id, name, status: 'idle', operation: 'preflight' }, config: data }
      this.candidates.set(id, candidate)
      return candidate.choice
    })
  }

  async run(id: string, operation: RemoteMcpAction) {
    const candidate = this.candidates.get(id)
    if (!candidate || this.running || candidate.choice.operation !== operation) throw new RemoteHostFault('failed')
    const { choice } = candidate
    const preview = operation === 'preflight'
    const data = preview
      ? { scope: 'user', action: operation, config: candidate.config }
      : { scope: 'user', action: operation, receipt: candidate.receipt }
    this.running = true
    try {
      const reply = await this.send(preview ? '/sync/preview' : '/sync/apply', { kind: 'mcp', name: choice.name, data })
      if (preview) {
        choice.checks = {}
        const checks = reply.checks as Record<string, unknown> | undefined
        for (const key of ['command', 'dependency', 'environment', 'network', 'connection'] as const) {
          const value = checks?.[key]
          if (value === 'ok' || value === 'failed') choice.checks[key] = value
        }
        choice.changes = ['type', 'command', 'args', 'env', 'url', 'headers'].filter(key =>
          Array.isArray(reply.changes) && reply.changes.includes(key))
        if ((reply.status === 'ready' || reply.status === 'conflict') && choice.checks.connection === 'ok' &&
            typeof reply.receipt === 'string' && /^[a-f0-9-]{36}$/.test(reply.receipt)) {
          candidate.receipt = reply.receipt
          choice.status = reply.status
          choice.operation = reply.status === 'ready' ? 'apply' : 'replace'
          return choice
        }
      }
      if (reply.status === 'added' && operation !== 'rollback') {
        choice.status = 'added'
        choice.operation = preview ? undefined : 'rollback'
      } else if (reply.status === 'restored' && operation === 'rollback') {
        choice.status = 'restored'
        choice.operation = 'preflight'
      } else if (reply.status === 'unsupported' || reply.status === 'conflict') {
        choice.status = preview ? 'unsupported' : 'changed'
        choice.operation = 'preflight'
        candidate.receipt = undefined
      } else {
        choice.status = 'failed'
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error
      choice.status = 'failed'
    } finally {
      this.running = false
    }
    return choice
  }
}

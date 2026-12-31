import { ApiClient, ApiError } from '../core/client'
import { phoneId } from '../core/localRuntime'
import type { Storage } from './storage'
import type { PushProvider } from './pushProvider'
import { parseStoredJson, stringifyStoredJson, updateStoredEntries, updateStoredRecord } from './workspaceStorage'
import { LEGACY_MOBILE_STORAGE_KEYS } from '../../../src/shared/brandCompatibility'

type PushClient = Pick<ApiClient, 'host' | 'request'>
export type PushRegistrationInput = {
  platform: 'ios' | 'android'
  /** Absent for the computer's own APNs / FCM; only sent to computers that list it. */
  provider?: 'expo' | 'desktop'
  token: string
  hostId: string
  kind?: 'notification' | 'liveActivity'
  deviceToken?: string
  hostName?: string
  sessionId?: string
  activityId?: string
  name?: string
  preferences: { decisions: boolean; completed: boolean; errors: boolean }
  quietHours: { enabled: boolean; start: string; end: string }
  timeZone: string
  /** 告诉电脑这台手机怎么投递（渠道、时效性通知、锁屏活动过滤）；旧版电脑不认识。 */
  delivery?: PushDelivery
}
export type PushDelivery = {
  channels?: 'split'
  timeSensitive?: boolean
  liveActivity?: 'running' | 'decisions'
  showCommand?: boolean
}
export type PushRegistrationResult = {
  registered: boolean
  status: 'registered' | 'notConfigured'
  id?: string
}
export type PushRegistrationProofs = {
  version: 1
  tokens: string[]
  lanNotifications?: unknown[]
}
export type RetirePreviousChannel = (signal: AbortSignal) => Promise<void>
type LanNotification = {
  kind: 'notification'
  platform: PushRegistrationInput['platform']
  provider: PushProvider
  token: string
  binding?: string
  receipt: PushRegistrationResult & { id: string }
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && !!id.trim() && id !== '.' && id !== '..'
}

function validBinding(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

/** Token-only proofs also cover Live Activities and PUTs with lost replies. */
function isLanNotification(value: unknown): value is LanNotification {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'detached' in value) return false
  const item = value as Partial<LanNotification>
  return item.kind === 'notification' &&
    (item.platform === 'ios' || item.platform === 'android') &&
    (item.provider === 'direct' || item.provider === 'expo' ||
      (item.provider === 'desktop' && item.platform === 'android')) &&
    validBinding(item.binding) &&
    typeof item.token === 'string' && !!item.token &&
    item.receipt?.registered === true && item.receipt.status === 'registered' && validId(item.receipt.id)
}

function sameReceipt(left: LanNotification, right: LanNotification) {
  return left.binding === right.binding && left.platform === right.platform &&
    left.provider === right.provider && left.token === right.token && left.receipt.id === right.receipt.id
}

function pairedNotifications(proof: PushRegistrationProofs, binding: string) {
  return (proof.lanNotifications ?? []).filter(isLanNotification)
    .filter(item => item.binding === binding && proof.tokens.includes(item.token))
}

function sameConnection(left: PushClient, right: PushClient) {
  return left === right ||
    (left instanceof ApiClient && right instanceof ApiClient && left.sameConnection(right))
}

/**
 * 登记时附带的投递方式。Android 只声明渠道已拆分（调用方必须先创建好渠道才传
 * channelsReady）；iOS 带上时效性通知和锁屏活动的过滤设置。
 */
export function buildDelivery(
  platform: 'ios' | 'android',
  options: {
    channelsReady?: boolean
    timeSensitive: boolean
    liveActivity: 'running' | 'decisions'
    liveActivityShowCommand: boolean
  }
): PushDelivery | undefined {
  if (platform === 'android')
    return options.channelsReady ? { channels: 'split' } : undefined
  return {
    timeSensitive: options.timeSensitive,
    liveActivity: options.liveActivity,
    showCommand: options.liveActivityShowCommand,
  }
}
export const pushProofKey = (hostId: string) => `agentmates.push.${hostId}`

/** This record belongs in SecureStore, never the public host metadata or AsyncStorage. */
export function migratePushProofs(raw: string | null): PushRegistrationProofs {
  if (raw === null) return { version: 1, tokens: [] }
  const value = parseStoredJson(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('通知登记凭据无法读取，原始数据已保留')
  if (value.version !== undefined && value.version !== 0 && value.version !== 1)
    throw new Error('通知登记来自更新版本，请先升级 App')
  if (
    !Array.isArray(value.tokens) ||
    (value.version === 1 && value.lanNotifications !== undefined && !Array.isArray(value.lanNotifications)) ||
    value.tokens.some(
      (token: unknown) =>
        typeof token !== 'string' || !token || token.length > 4096
    )
  )
    throw new Error('通知登记凭据无法读取，原始数据已保留')
  // Older proofs authorize token revocation only. Their other fields are not v1 receipts.
  return updateStoredRecord(value.version === 1 ? value : {}, {
    version: 1 as const,
    tokens: [...new Set<string>(value.tokens)],
  })
}

const cancelled = () => new ApiError('通知登记已取消', 0, 'ABORTED')
/** 移除一台电脑时，最多花这么久请它注销本机的通知登记。 */
const REMOVE_REVOKE_BUDGET_MS = 3000

/** One queue per host drains accepted writes before removal. A durable token is saved
 * before PUT, so a restart, timeout or lost response cannot lose the revoke proof. */
export class PushRegistrationCoordinator {
  private queues = new Map<string, Promise<unknown>>()
  private lanNotifications = new Map<string, { client: PushClient; records: LanNotification[] }>()
  private blocked = new Set<string>()
  private removals = new Map<string, Promise<unknown>>()
  private localCleanup = new Map<string, Set<() => Promise<void>>>()
  constructor(
    private secrets: Storage,
    private options: { revokeBudgetMs?: number } = {}
  ) {}

  /** Local duty retries bypass register(), but share its removal fence. */
  isBlocked(hostId: string) {
    return this.blocked.has(hostId)
  }

  register(
    client: PushClient,
    input: PushRegistrationInput,
    signal?: AbortSignal,
    deferRetirement?: (retire: RetirePreviousChannel) => void,
    /** Omitted for connection-local callers. Null means ownership is ambiguous. */
    lanBinding?: string | null
  ): Promise<PushRegistrationResult> {
    const hostId = client.host.id
    if (hostId !== input.hostId)
      return Promise.reject(new Error('通知登记的电脑不匹配'))
    if (this.blocked.has(hostId) || signal?.aborted)
      return Promise.reject(cancelled())
    return this.serial(hostId, async () => {
      const stopped = () => this.blocked.has(hostId) || signal?.aborted
      const check = () => { if (stopped()) throw cancelled() }
      check()
      const deviceToken =
        input.kind === 'liveActivity' ? input.deviceToken : input.token
      if (!deviceToken) throw new Error('锁屏活动缺少设备通知凭据')
      const raw = await this.secrets.getItem(pushProofKey(hostId))
      const previous = migratePushProofs(raw ?? await this.secrets.getItem(LEGACY_MOBILE_STORAGE_KEYS.pushProof(hostId)))
      check()
      const lan = client.host.auth === 'lan' && !client.host.page && hostId !== phoneId && input.kind !== 'liveActivity'
      const binding = lanBinding === undefined || validBinding(lanBinding) ? lanBinding : null
      // Re-pairing can overwrite the same token-derived ID even if the PUT reply
      // is lost. Keep the old proof, but stop using it for automatic retirement.
      const entries = previous.lanNotifications
      const next = stringifyStoredJson(updateStoredRecord(previous, {
        tokens: [...new Set([...previous.tokens, deviceToken])],
        lanNotifications: lan && binding !== undefined && entries
          ? updateStoredEntries(entries, item => isLanNotification(item) && item.binding !== binding
              ? updateStoredRecord(item, { detached: true })
              : item)
          : entries,
      }))
      const changed = raw !== next
      if (changed) await this.secrets.setItem(pushProofKey(hostId), next)
      try {
        check()
      } catch (error) {
        if (changed) {
          if (raw === null) await this.secrets.removeItem(pushProofKey(hostId))
          else await this.secrets.setItem(pushProofKey(hostId), raw)
        }
        throw error
      }
      // Logical cancellation must not hide a successful write. Let this bounded PUT
      // settle, then compensate before the next registration/removal enters the queue.
      const put = (body: PushRegistrationInput) =>
        client.request<PushRegistrationResult>('/api/sessions/mobile-push', {
          method: 'PUT',
          body,
          timeoutMs: 8000,
        })
      let result: PushRegistrationResult
      try {
        result = await put(input)
      } catch (error) {
        // 旧版电脑严格校验登记字段，遇到 delivery 会整体回 400：去掉后重试一次。
        if (!(input.delivery && error instanceof ApiError && error.status === 400))
          throw error
        check()
        const { delivery: _delivery, ...legacy } = input
        result = await put(legacy)
      }
      if (result.registered && !validId(result.id))
        throw new ApiError('服务器未返回通知登记编号', 0, 'INVALID_RESPONSE')
      if (result.registered !== true || result.status !== 'registered' || !result.id) {
        check()
        return result
      }
      const { id } = result
      const current: LanNotification | undefined = lan && binding !== null
        ? {
            kind: 'notification', platform: input.platform, provider: input.provider ?? 'direct',
            token: input.token, receipt: { ...result, id }, binding,
          }
        : undefined
      if (!current && input.kind !== 'liveActivity') this.lanNotifications.delete(hostId)
      const known = current ? this.knownNotifications(client, previous, current.binding) : []
      const retire = current && !stopped()
        ? await this.confirmChannel(client, current, known, check)
        : undefined
      // Receipt persistence is also asynchronous. Cancellation there still owns
      // just the accepted PUT, never its predecessor.
      if (stopped()) {
        const renewal = current && known.some(item => sameReceipt(item, current))
        if (!renewal && !(lan && binding === null))
          await this.deleteOne(client, id, input.token)
        throw cancelled()
      }
      // A phone that still needs to start or stop duty confirms the local handoff first.
      if (retire && deferRetirement) {
        deferRetirement(attempt => this.serial(hostId, () => retire(attempt)))
      } else if (retire) await retire()
      return result
    })
  }

  private knownNotifications(client: PushClient, proof: PushRegistrationProofs, binding?: string) {
    // Only the native pairing can carry receipts across a registry reload. Other
    // callers must still share the exact in-memory connection.
    if (binding) return pairedNotifications(proof, binding)
    const live = this.lanNotifications.get(client.host.id)
    if (!live || !sameConnection(live.client, client)) return []
    return live.records.filter(item => proof.tokens.includes(item.token))
  }

  private async confirmChannel(
    client: PushClient, current: LanNotification, known: LanNotification[], check: () => void
  ) {
    const hostId = client.host.id
    const { platform, provider, token, receipt, binding } = current
    const prior = known.filter(item => item.receipt.id !== receipt.id && item.token !== token)
    const records = [...prior, current]
    this.lanNotifications.set(hostId, { client, records })
    const previous = prior.filter(item => item.platform === platform && item.provider !== provider)
    let pendingSave = false
    if (binding) {
      try {
        await this.saveNotification(hostId, current)
      } catch (error) {
        if (error instanceof ApiError) throw error
        // PUT already succeeded. Complete the local write at handoff without replaying it.
        pendingSave = true
      }
    }
    if (!previous.length && !pendingSave) return

    return async (signal?: AbortSignal) => {
      const checkOwner = () => {
        check()
        // Each confirmed PUT replaces the array, even if a switch back reuses the same ID.
        if (signal?.aborted || this.lanNotifications.get(hostId)?.records !== records || !records.includes(current))
          throw cancelled()
      }
      checkOwner()
      if (pendingSave) {
        await this.saveNotification(hostId, current)
        pendingSave = false
      }
      for (const item of previous) {
        if (!records.includes(item)) {
          // The computer already acknowledged this DELETE. Only the local write may remain.
          if (binding) await this.forgetNotification(hostId, item)
          continue
        }
        if (binding) {
          const proof = migratePushProofs(await this.secrets.getItem(pushProofKey(hostId)))
          const saved = pairedNotifications(proof, binding)
          const latest = saved.findLast(row => row.platform === platform)
          if (!latest || !sameReceipt(latest, current)) throw cancelled()
          if (!saved.some(row => sameReceipt(row, item))) continue
        }
        checkOwner()
        await this.deleteOne(client, item.receipt.id, item.token)
      }
    }
  }

  private async saveNotification(hostId: string, current: LanNotification) {
    const key = pushProofKey(hostId)
    const raw = await this.secrets.getItem(key)
    const proof = migratePushProofs(raw)
    if (!proof.tokens.includes(current.token)) throw cancelled()
    const entries = proof.lanNotifications ?? []
    const existing = entries.find((item): item is LanNotification => isLanNotification(item) && sameReceipt(item, current))
    const renewed = updateStoredRecord(existing ?? {}, {
      ...current,
      receipt: updateStoredRecord(existing?.receipt ?? {}, current.receipt),
    })
    const lanNotifications = updateStoredEntries(entries, item => item === existing ? undefined : item)
    lanNotifications.push(renewed)
    const next = stringifyStoredJson(updateStoredRecord(proof, { lanNotifications }))
    if (next !== raw) await this.secrets.setItem(key, next)
  }

  private async forgetNotification(hostId: string, removed: LanNotification) {
    const key = pushProofKey(hostId)
    const proof = migratePushProofs(await this.secrets.getItem(key))
    const entries = proof.lanNotifications ?? []
    const remaining = updateStoredEntries(entries, item =>
      isLanNotification(item) && sameReceipt(item, removed) ? undefined : item)
    if (remaining.length !== entries.length) {
      const next = updateStoredRecord(proof, { lanNotifications: remaining })
      await this.secrets.setItem(key, stringifyStoredJson(next))
    }
  }

  unregister(client: PushClient, id: string, token: string) {
    return this.serial(client.host.id, () => this.deleteOne(client, id, token))
  }

  /** Also used after OS notification permission is revoked. */
  clearRegistrations(client: PushClient) {
    return this.serial(client.host.id, async () => {
      this.lanNotifications.delete(client.host.id)
      const { proof, legacy } = await this.revocationProof(client.host.id)
      await this.revokeTokens(client, proof.tokens)
      if (legacy !== null) await this.secrets.removeItem(LEGACY_MOBILE_STORAGE_KEYS.pushProof(client.host.id))
      await this.secrets.removeItem(pushProofKey(client.host.id))
    })
  }

  onRemoveHost(hostId: string, cleanup: () => Promise<void>) {
    const callbacks = this.localCleanup.get(hostId) ?? new Set()
    callbacks.add(cleanup)
    this.localCleanup.set(hostId, callbacks)
    return () => {
      callbacks.delete(cleanup)
      if (!callbacks.size) this.localCleanup.delete(hostId)
    }
  }

  /**
   * Forgets a computer on this phone. Nothing on the computer can veto it: people remove a
   * computer when it is asleep, gone or on another network, so asking it to drop this phone's
   * registrations is tried once, within a short budget, and never required. A registration it
   * keeps expires on its own, or when the pairing is revoked there. Only a local failure
   * rejects, and then the computer and its credential stay.
   */
  removeHost<T>(
    hostId: string,
    client: PushClient | null,
    removeLocal: () => Promise<T>,
    stopDuty?: () => boolean
  ): Promise<T> {
    const pending = this.removals.get(hostId)
    if (pending) return pending as Promise<T>
    this.blocked.add(hostId)
    const proofKey = pushProofKey(hostId)
    const result = (async () => {
      const savedProof = await this.serial(hostId, async () => {
        if (client && client.host.id !== hostId)
          throw new Error('通知注销的电脑不匹配')
        const saved = await this.revocationProof(hostId)
        const { proof } = saved
        if (client && proof.tokens.length)
          await this.revokeWithinBudget(client, proof.tokens)
        return saved
      })
      // These callbacks only end the native UI. When the computer answered, the
      // collection DELETE already retired every associated Live Activity,
      // including process-recovered ones.
      for (const cleanup of this.localCleanup.get(hostId) ?? []) await cleanup()
      return this.serial(hostId, async () => {
        if (stopDuty?.() === false) throw new Error('无法停止这台电脑的后台连接，请重试。')
        const legacyKey = LEGACY_MOBILE_STORAGE_KEYS.pushProof(hostId)
        try {
          if (savedProof.legacy !== null) await this.secrets.removeItem(legacyKey)
          await this.secrets.removeItem(proofKey)
          const removed = await removeLocal()
          this.lanNotifications.delete(hostId)
          return removed
        } catch (error) {
          // HostRepository retains the pairing on failure. Keep its exact proof for the next attempt.
          if (savedProof.raw !== null) await this.secrets.setItem(proofKey, savedProof.raw)
          if (savedProof.legacy !== null) await this.secrets.setItem(legacyKey, savedProof.legacy)
          throw error
        }
      })
    })()
      .catch((error) => {
        this.blocked.delete(hostId)
        throw new Error(
          `移除未完成，电脑和凭据已保留。${error instanceof Error ? error.message : '请稍后重试'}`
        )
      })
      .finally(() => {
        this.removals.delete(hostId)
      })
    this.removals.set(hostId, result)
    return result
  }

  private async revokeWithinBudget(client: PushClient, tokens: string[]) {
    const budget = new AbortController()
    const timer = setTimeout(
      () => budget.abort(),
      this.options.revokeBudgetMs ?? REMOVE_REVOKE_BUDGET_MS
    )
    try {
      await this.revokeTokens(client, tokens, budget.signal)
    } catch {
      // Whatever the computer answered, or didn't, is not the user's problem here.
    } finally {
      clearTimeout(timer)
    }
  }

  private async revocationProof(hostId: string) {
    const raw = await this.secrets.getItem(pushProofKey(hostId))
    const legacy = await this.secrets.getItem(LEGACY_MOBILE_STORAGE_KEYS.pushProof(hostId))
    // The current record takes precedence, but neither copy can be discarded
    // when it belongs to a newer app.
    if (raw !== null && legacy !== null) migratePushProofs(legacy)
    return { raw, legacy, proof: migratePushProofs(raw ?? legacy) }
  }
  private async revokeTokens(
    client: PushClient,
    tokens: string[],
    signal?: AbortSignal
  ) {
    for (const token of tokens) {
      try {
        await client.request<{ removed: number }>('/api/sessions/mobile-push', {
          method: 'DELETE',
          body: { token, hostId: client.host.id },
          timeoutMs: 6000,
          signal,
        })
      } catch (error) {
        // 电脑已经不认这份凭据（重新配对后旧条目、电脑清了授权）：远程撤销不可能成功，
        // 当作已撤销，登记凭证才不会因为反复重试而永远留着。
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return
        throw error
      }
    }
  }
  private async deleteOne(client: PushClient, id: string, token: string) {
    try {
      await client.request(
        `/api/sessions/mobile-push/${encodeURIComponent(id)}`,
        { method: 'DELETE', body: { token }, timeoutMs: 6000 }
      )
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 404)) throw error
    }
    const live = this.lanNotifications.get(client.host.id)
    if (!live || !sameConnection(live.client, client)) return
    const index = live.records.findIndex(item => item.receipt.id === id && item.token === token)
    if (index < 0) return
    const [removed] = live.records.splice(index, 1)
    if (removed?.binding) await this.forgetNotification(client.host.id, removed)
  }
  private serial<T>(hostId: string, task: () => Promise<T>): Promise<T> {
    const result = (this.queues.get(hostId) ?? Promise.resolve()).then(task)
    const settled = result.catch(() => {})
    this.queues.set(hostId, settled)
    void settled.then(() => {
      if (this.queues.get(hostId) === settled) this.queues.delete(hostId)
    })
    return result
  }
}

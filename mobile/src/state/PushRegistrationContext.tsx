import { phoneId } from '../core/localRuntime'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type PropsWithChildren,
} from 'react'
import { AppState, Platform } from 'react-native'
import { isAppForeground } from '../core/appVisibility'
import { foregroundGate } from '../core/foregroundGate'
import * as Notifications from 'expo-notifications'
import { backgroundDuty, pushRegistrations, pushTokens, useApp, useConnection } from './AppContext'
import type { DutyHost } from './backgroundDuty'
import { usePreferences } from './PreferencesContext'
import { subscribePermissionDecided } from './notifyPromptGate'
import { ensureNotificationChannel } from './notificationChannel'
import { buildDelivery, type RetirePreviousChannel } from './pushRegistrations'
import { choosePushProvider, relayFailure, type HostPushStatus } from './pushProvider'
import { ApiError } from '../core/client'
import { connectionHeaders } from '../core/connection'
import {
  PushRegistrationRecovery,
  pushRegistrationFailure,
  type PushInfo,
  type PushStage,
} from './pushRegistrationRecovery'

export type { PushStatus, PushIssue, PushInfo } from './pushRegistrationRecovery'

type RetryRegistry = Map<string, () => void>
type LocalHandoff = {
  info: PushInfo
  host?: DutyHost
  retire?: RetirePreviousChannel
  installed?: boolean
}
const Context = createContext<Record<string, PushInfo>>({})
const RetryContext = createContext<RetryRegistry>(new Map())
function RegisterHost({
  id,
  onChange,
  retries,
}: {
  id: string
  onChange(id: string, info: PushInfo): void
  retries: RetryRegistry
}) {
  const { client, error: connectionError, credential } = useConnection(id)
  const { preferences, ready, error: preferencesError } = usePreferences()
  useEffect(() => {
    if (Platform.OS === 'web') return
    if (!client) {
      onChange(id, connectionError
        ? { status: 'error', issue: 'authorization', error: connectionError }
        : { status: 'loading' })
      return
    }
    if (!ready || preferencesError) {
      onChange(id, preferencesError
        ? { status: 'error', issue: 'storage', error: preferencesError }
        : { status: 'loading' })
      return
    }
    let observedToken: string | undefined
    // Retry only the unfinished handoff for this connection and preferences lifetime.
    let pendingDuty: LocalHandoff | undefined
    const recovery = new PushRegistrationRecovery(async (signal, nativeToken) => {
      let stage: PushStage = 'permission'
      const check = () => {
        if (signal.aborted || pushRegistrations.isBlocked(id)) throw new ApiError('通知登记已取消', 0, 'ABORTED')
      }
      const syncDuty = async (next: LocalHandoff): Promise<{ info: PushInfo; retry?: boolean }> => {
        const { info, host, retire } = next
        const issue = next.installed ? undefined : backgroundDuty.update(id, host)
        pendingDuty = issue ? next : undefined
        if (issue) {
          const status = info.status === 'permissionRequired' ? 'permissionRequired' : 'error'
          return { info: { status, provider: info.provider, issue }, retry: true }
        }
        if (retire) {
          try {
            await retire(signal)
          } catch (error) {
            // The new channel is live. Retry only the outstanding single-registration DELETE.
            const failure = pushRegistrationFailure(error, 'registration')
            if (failure.retry) pendingDuty = { ...next, installed: true }
            return { info: { ...info, issue: failure.info.issue, error: failure.info.error }, retry: failure.retry }
          }
        }
        return { info }
      }
      try {
        const permission = await Notifications.getPermissionsAsync()
        check()
        if (!permission.granted) {
          if (pendingDuty?.info.status === 'permissionRequired') return syncDuty(pendingDuty)
          const stopped = await syncDuty({ info: { status: 'permissionRequired' } })
          check()
          // Revocation proofs remain durable if the computer is offline. A cleanup
          // failure must not hide the already-known system permission state.
          try {
            await pushRegistrations.clearRegistrations(client)
            return stopped
          } catch (error) {
            if (stopped.retry) return stopped
            return { info: { ...pushRegistrationFailure(error, 'registration').info, status: 'permissionRequired' } }
          }
        }
        // A direct token rotation supersedes the previous accepted registration.
        if (pendingDuty?.info.status === 'permissionRequired' || (nativeToken && pendingDuty?.info.provider === 'direct'))
          pendingDuty = undefined
        if (pendingDuty) return syncDuty(pendingDuty)
        // The computer decides which channel can reach this phone, and so which token to fetch.
        stage = 'host'
        const configured = await client.get<HostPushStatus>('/api/sessions/mobile-push', { signal })
        check()
        const platform = Platform.OS === 'ios' ? 'ios' : 'android'
        if (typeof configured?.platforms?.[platform] !== 'boolean')
          throw new ApiError('电脑返回的推送状态无效', 0, 'INVALID_RESPONSE')
        const provider = choosePushProvider(platform, configured)
        if (!provider) return syncDuty({ info: { status: 'notConfigured' } })
        stage = 'device'
        // A rotated native token only replaces a direct registration; relays derive their own.
        const token = provider === 'direct' && nativeToken ? nativeToken : await pushTokens.token(provider, id)
        if (provider === 'direct') observedToken = token
        check()
        const { decisions, completed, errors } = preferences.notifications
        const { enabled, start, end } = preferences.quietHours
        // Android only declares split channels after channel creation succeeds.
        let channelsReady = false
        if (platform === 'android')
          channelsReady = await ensureNotificationChannel().then(() => true, () => false)
        check()
        stage = 'registration'
        let retire: RetirePreviousChannel | undefined
        const result = await pushRegistrations.register(
          client,
          {
            platform,
            ...(provider === 'direct' ? {} : { provider }),
            token,
            hostId: id,
            preferences: { decisions, completed, errors },
            quietHours: { enabled, start, end },
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            delivery: buildDelivery(platform, {
              channelsReady,
              timeSensitive: preferences.timeSensitive,
              liveActivity: preferences.liveActivity,
              liveActivityShowCommand: preferences.liveActivityShowCommand,
            }),
          },
          signal,
          cleanup => { retire = cleanup }
        )
        check()
        if (result.registered === true && result.status === 'registered' && result.id) {
          // Nothing to wait for when every reminder is off; don't hold a connection for it.
          const host = provider === 'desktop' && (decisions || completed || errors) ? {
            hostId: id,
            hostName: client.host.name || '电脑',
            origin: client.host.url,
            headers: connectionHeaders(client.host, credential ?? ''),
            token,
          } : undefined
          const failure = relayFailure(provider, configured)
          const info: PushInfo = failure
            ? { status: 'registered', provider, issue: 'relayFailing', error: failure }
            : { status: 'registered', provider }
          return syncDuty({ info, host, retire })
        }
        if (result.registered === false && result.status === 'notConfigured') {
          return syncDuty({ info: { status: 'notConfigured' } })
        }
        throw new ApiError('电脑返回的通知登记结果无效', 0, 'INVALID_RESPONSE')
      } catch (error) {
        return pushRegistrationFailure(error, stage)
      }
    }, (info) => onChange(id, info), { gate: foregroundGate })
    const refresh = () => recovery.refresh()
    retries.set(id, refresh)
    recovery.setActive(isAppForeground(AppState.currentState))
    const listener = AppState.addEventListener('change', (state) => {
      recovery.setActive(isAppForeground(state))
    })
    const decided = subscribePermissionDecided(refresh)
    const tokens = Notifications.addPushTokenListener((token) => {
      if (typeof token.data === 'string' && token.data !== observedToken) {
        observedToken = token.data
        recovery.refresh(token.data)
      }
    })
    return () => {
      recovery.stop()
      if (retries.get(id) === refresh) retries.delete(id)
      listener.remove()
      decided()
      tokens.remove()
    }
  }, [
    client,
    credential,
    connectionError,
    retries,
    id,
    onChange,
    preferences.notifications,
    preferences.quietHours,
    preferences.timeSensitive,
    preferences.liveActivity,
    preferences.liveActivityShowCommand,
    ready,
    preferencesError,
  ])
  return null
}
export function PushRegistrationProvider({ children }: PropsWithChildren) {
  const { registry } = useApp()
  const [statuses, setStatuses] = useState<Record<string, PushInfo>>({})
  const [onChange] = useState(
    () => (id: string, info: PushInfo) =>
      setStatuses((current) => ({ ...current, [id]: info }))
  )
  const [retries] = useState<RetryRegistry>(() => new Map())
  return (
    <Context.Provider value={statuses}>
      <RetryContext.Provider value={retries}>
        {registry.hosts.filter(host => host.id !== phoneId).map((host) => (
          <RegisterHost key={host.id} id={host.id} onChange={onChange} retries={retries} />
        ))}
        {children}
      </RetryContext.Provider>
    </Context.Provider>
  )
}
export function usePushRegistration(hostId?: string) {
  return useContext(Context)[hostId ?? '']
}

/** Explicit retry also rechecks a configured-but-not-yet-registered computer. */
export function useRetryPushRegistration(hostId?: string) {
  const retries = useContext(RetryContext)
  return useCallback(() => {
    if (hostId) retries.get(hostId)?.()
  }, [hostId, retries])
}

import { useEffect, useRef } from 'react'
import { AppState, Platform } from 'react-native'
import { router, useRootNavigationState } from 'expo-router'
import * as Notifications from 'expo-notifications'
import { channelTriggerFor } from './channelIds'
import { ensureNotificationChannel } from './notificationChannel'
import { notificationPresentation } from './notificationPresentation'
import { usePushRegistration } from './PushRegistrationContext'
import { useApp } from './AppContext'
import { usePreferences } from './PreferencesContext'
import { useDashboard } from './DashboardContext'
import { foregroundTransitions } from '../core/appVisibility'
import { phoneId } from '../core/localRuntime'
import {
  cancelNotificationApproval,
  pendingNotificationHost,
  queueNotificationApproval,
  takeNotificationApproval,
} from '../core/approvalHandoff'
import {
  hasDutyTap,
  isResultNotification,
  notificationData,
  notificationResponseKey,
  notificationTarget,
  routeNotificationResponse,
  scheduledResponseKey,
  type NotificationRequestData,
  type NotificationTarget,
} from '../core/notifications'
import { addressNotice } from './hostAddress'
import AgentMatesDuty from '../../modules/agentmates-duty'
import { NotificationFallback } from '../core/notificationFallback'
import { openWorkspaceTarget } from '../ui/navigation'
import { CURRENT_PUSH_CATEGORIES, LEGACY_PERSISTED_TAGS } from '../../../src/shared/brandCompatibility'

type DutyResultHandler = (
  hostId: string, sessionId: string, protocol: string, eventType: string, runId?: string,
) => boolean
export let openDutyResult: DutyResultHandler | undefined

type Response = Notifications.NotificationResponse

function clearIfLatest(key: string) {
  const latest = Notifications.getLastNotificationResponse()
  if (!latest || notificationResponseKey(latest) !== key) return false
  Notifications.clearLastNotificationResponse()
  return true
}

// Validate the tap independently of registry readiness. Routing still checks the actual host list.
function tapTarget(response: Response) {
  const data = notificationData(response.notification.request)
  if (typeof data?.hostId !== 'string' || !data.hostId) return
  return notificationTarget(data, response.actionIdentifier, new Set([data.hostId]))
}

function replacementInstance(previous: Response, current: Response) {
  const before = tapTarget(previous)
  const after = tapTarget(current)
  return !!after?.requestInstanceId && before?.hostId === after.hostId && before.sessionId === after.sessionId &&
    before.requestId === after.requestId && before.action === after.action &&
    before.requestInstanceId !== after.requestInstanceId &&
    previous.notification.request.identifier === current.notification.request.identifier
}

// Only the mounted Android bridge can take a live URL. An older cleanup must not detach its replacement.
function bindDutyResult(open: DutyResultHandler) {
  openDutyResult = open
  return () => {
    if (openDutyResult === open) openDutyResult = undefined
  }
}

/** System buttons always open the app and revalidate the exact pending request. */
export function NotificationBridge() {
  const { registry, ready: loaded, error, recoverAddress, phoneBusy, phoneError, workspaceAvailable, startPhone } = useApp()
  const ready = loaded && !error
  // A registry retry can finish before the saved phone has its verified runtime receipt.
  const restoringPhone = registry.selectedId === phoneId && phoneBusy
  const navigation = useRootNavigationState()
  // Expo Router 58 wraps the app stack in its __root route.
  const root = navigation?.routes?.[0]
  const stack = root?.name === '__root' ? root.state : navigation
  const routes = stack?.routes
  // A mounted editor can still own the create or first-send receipt after its draft was cleared.
  const nativeEditor = routes?.some(route => route.name === 'new' || route.name === 'chat/[id]')
  const workspaceStack = !stack?.stale && routes?.[0]?.name === 'index' && !nativeEditor &&
    !routes.some(({ name, params }, index) => (index > 0 && name === 'index') ||
      name === 'connect' || name === 'hosts' ||
      (params && 'host' in params && params.host !== registry.selectedId))
  // Both result sources dismiss to the existing home. Only its current owner can take a tap.
  const resultHostId = ready && workspaceAvailable && !phoneBusy && !phoneError && navigation?.key && workspaceStack
    ? registry.hosts.find(host => host.id === registry.selectedId && !host.page)?.id
    : undefined
  const {
    preferences,
    ready: preferencesReady,
    error: preferencesError,
  } = usePreferences()
  const { snapshot, fresh } = useDashboard()
  const push = usePushRegistration(snapshot?.hostId)
  const fallback = useRef(new NotificationFallback())
  const handled = useRef(new Set<string>())
  const deferredTap = useRef<{ key: string; decision?: Response } | null>(null)
  const selection = useRef<string | null | undefined>(undefined)
  const pendingLocation = useRef<Omit<NotificationTarget, 'action'> | null>(null)
  const appProtocol = startPhone ? 'agentmates-standalone:' : 'codemobile:'
  const recovery = useRef(recoverAddress)
  useEffect(() => { recovery.current = recoverAddress }, [recoverAddress])
  useEffect(() => {
    if (Platform.OS !== 'android' || !resultHostId || resultHostId === phoneId) return
    // Android can deliver ACTION_VIEW before AppState resumes. Never queue it across a device change.
    return bindDutyResult((hostId, sessionId, protocol, eventType, runId) => {
      if (protocol !== appProtocol || hostId !== resultHostId) return false
      if (runId) {
        fallback.current.recordScheduledReceipt({ hostId, sessionId, runId, eventType })
        if (handled.current.has(scheduledResponseKey(hostId, sessionId, runId))) return true
      }
      if (pendingNotificationHost() || pendingLocation.current) return false
      return openWorkspaceTarget(hostId, { type: 'session', sessionId })
    })
  }, [resultHostId, appProtocol])
  useEffect(() => {
    if (Platform.OS === 'web' || !ready) return
    let lifetime = new AbortController()
    const active = new Map<string, { pulled: boolean }>()
    const duty = Platform.OS === 'android' ? AgentMatesDuty : null
    const recover = (data: Record<string, unknown> | null, pulled = false) => {
      const { signal } = lifetime
      if (signal.aborted || !recovery.current) return
      const notice = addressNotice(data)
      if (!notice) return
      const key = notice.hostId + ':' + notice.addressProof
      const existing = active.get(key)
      if (existing) {
        if (pulled) existing.pulled = true
        return
      }
      const attempt = { pulled }
      active.set(key, attempt)
      void recovery.current(notice, signal)
        .then(outcome => {
          if (attempt.pulled && !signal.aborted && (outcome === 'verified' || outcome === 'obsolete')) {
            duty?.confirmAddress?.(notice.hostId, notice.addressProof)
          }
        })
        .catch(() => {}) // A stale notice or locked credential store must not replace the saved host.
        .finally(() => { if (!signal.aborted) active.delete(key) })
    }
    let pendingTap: Record<string, unknown> | undefined
    const receive = (request: NotificationRequestData, fromTap = false) => {
      const data = notificationData(request)
      fallback.current.recordScheduledReceipt(data)
      if (Platform.OS === 'android' && AppState.currentState !== 'active') {
        if (fromTap && data?.eventType === 'host_address') pendingTap = data
        return
      }
      recover(data)
    }
    const pulled = () => {
      if (AppState.currentState !== 'active' || lifetime.signal.aborted) return
      try {
        for (const [hostId, addressProof] of Object.entries(duty?.pendingAddresses?.() ?? {})) {
          recover({ eventType: 'host_address', hostId, addressProof }, true)
        }
      } catch {}
    }
    const subscription = duty?.pendingAddresses ? duty.addListener?.('onAddressChange', pulled) : undefined
    const presented = () => {
      if (AppState.currentState !== 'active') return
      const { signal } = lifetime
      pulled()
      if (pendingTap) {
        recover(pendingTap)
        pendingTap = undefined
      }
      void Notifications.getPresentedNotificationsAsync()
        .then(entries => { if (!signal.aborted) entries.forEach(entry => receive(entry.request)) })
        .catch(() => {})
    }
    const incoming = Notifications.addNotificationReceivedListener(item => receive(item.request))
    const tapped = Notifications.addNotificationResponseReceivedListener(response => receive(response.notification.request, true))
    const response = Notifications.getLastNotificationResponse()
    if (response) receive(response.notification.request, true)
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') {
        if (lifetime.signal.aborted) lifetime = new AbortController()
        presented()
      } else if (Platform.OS === 'android') {
        lifetime.abort()
        active.clear()
      }
    })
    presented()
    return () => {
      lifetime.abort()
      subscription?.remove()
      incoming.remove()
      tapped.remove()
      listener.remove()
    }
  }, [ready])
  useEffect(() => {
    if (Platform.OS === 'web') return
    Notifications.setNotificationHandler({
      handleNotification: async (notification) =>
        notificationPresentation(
          AppState.currentState === 'active',
          notification.request.content.data
        ),
    })
    void Promise.all([
      Notifications.setNotificationCategoryAsync(CURRENT_PUSH_CATEGORIES.tool, [
        {
          identifier: 'deny',
          buttonTitle: '拒绝',
          options: {
            opensAppToForeground: true,
            isAuthenticationRequired: true,
          },
        },
        {
          identifier: 'allow',
          buttonTitle: '允许',
          options: {
            opensAppToForeground: true,
            isAuthenticationRequired: true,
          },
        },
      ]),
      Notifications.setNotificationCategoryAsync(CURRENT_PUSH_CATEGORIES.decision, [
        {
          identifier: 'open',
          buttonTitle: '查看并处理',
          options: { opensAppToForeground: true },
        },
      ]),
      Notifications.setNotificationCategoryAsync(CURRENT_PUSH_CATEGORIES.result, [
        {
          identifier: 'open',
          buttonTitle: '查看结果',
          options: { opensAppToForeground: true },
        },
      ]),
      ensureNotificationChannel(),
      // Keep legacy category registrations so in-flight APNs pushes from older desktops keep actions.
      Notifications.setNotificationCategoryAsync(LEGACY_PERSISTED_TAGS.pushCategoryTool, []),
      Notifications.setNotificationCategoryAsync(LEGACY_PERSISTED_TAGS.pushCategoryDecision, []),
      Notifications.setNotificationCategoryAsync(LEGACY_PERSISTED_TAGS.pushCategoryResult, []),
    ]).catch(() => {})
  }, [])
  useEffect(() => {
    if (Platform.OS === 'web') return
    let active = true
    const hostIds = new Set(registry.hosts.map((host) => host.id))
    const waitingForPhone = (hostId: unknown) => restoringPhone && hostId === phoneId && !hostIds.has(phoneId)
    function discard(key: string) {
      handled.current.add(key)
      if (handled.current.size > 256) handled.current.delete(handled.current.values().next().value!)
    }
    function expireDecision(response: Response) {
      // An expired approval can only locate the chat, even if its host becomes available again.
      routeNotificationResponse(response, {
        ready: true,
        hostIds: new Set(),
        handled: handled.current,
        open: () => false,
        keepLocation: target => {
          if (clearIfLatest(notificationResponseKey(response))) pendingLocation.current = target
        },
      })
    }
    function cancelDecision(cached?: Response | null) {
      cancelNotificationApproval()
      const deferred = deferredTap.current?.decision
      if (deferred) {
        deferredTap.current = null
        expireDecision(deferred)
      }
      // The OS may have already replaced the same notification before the JS callback arrives.
      if (cached && !(deferred && replacementInstance(deferred, cached))) expireDecision(cached)
    }
    // Navigation can be queued before the destination has mounted its own listeners.
    const pendingHost = pendingNotificationHost()
    const switched = selection.current !== undefined && selection.current !== registry.selectedId
    if (ready) {
      if (switched || (pendingHost && !hostIds.has(pendingHost) && !waitingForPhone(pendingHost))) cancelDecision()
      selection.current = registry.selectedId
    }
    function open(target: NotificationTarget, preferWorkspace = false) {
      if (!navigation?.key || (target.action && AppState.currentState === 'background')) return false
      const notificationTap = queueNotificationApproval(target)
      try {
        if (preferWorkspace && target.hostId === resultHostId &&
            openWorkspaceTarget(target.hostId, { type: 'session', sessionId: target.sessionId })) {
          pendingLocation.current = null
          return true
        }
        router.push({
          pathname: '/chat/[id]',
          params: {
            id: target.sessionId,
            host: target.hostId,
            ...(target.requestId ? { requestId: target.requestId } : {}),
            ...(notificationTap ? { notificationTap } : {}),
          },
        })
      } catch {
        if (notificationTap) takeNotificationApproval(notificationTap)
        // Leave the tap or read-only location available for the next navigation attempt.
        return false
      }
      pendingLocation.current = null
      return true
    }
    function respond(response: Response | null, live = false) {
      if (!active || !response) return
      const data = notificationData(response.notification.request)
      const key = notificationResponseKey(response)
      const hadPendingTap = pendingNotificationHost() || pendingLocation.current
      const target = tapTarget(response)
      const liveResult = live && isResultNotification(data, response.notification.request.content.categoryIdentifier)
      if (Platform.OS === 'android' && target && data?.runId && hasDutyTap(appProtocol, key)) {
        discard(key)
        if (deferredTap.current?.key === key) deferredTap.current = null
        clearIfLatest(key)
        return
      }
      if (target && !handled.current.has(key)) {
        const latest = Notifications.getLastNotificationResponse()
        const latestKey = latest && notificationResponseKey(latest)
        if (latest && latestKey !== key) {
          // Only a result for a known missing host may yield to a live tap.
          // A view waiting for navigation or device recovery still owns the cache.
          const cached = notificationData(latest.notification.request)
          const unavailableResult = ready && latestKey === deferredTap.current?.key &&
            typeof cached?.hostId === 'string' && !hostIds.has(cached.hostId) && !waitingForPhone(cached.hostId) &&
            isResultNotification(cached, latest.notification.request.content.categoryIdentifier)
          if (!unavailableResult || !liveResult || !hostIds.has(target.hostId)) {
            discard(key)
            return
          }
        }
        if (deferredTap.current?.key !== key) {
          if (deferredTap.current) discard(deferredTap.current.key)
          cancelNotificationApproval()
          pendingLocation.current = null
          deferredTap.current = { key, decision: target.action ? response : undefined }
        }
      }
      if (!ready || waitingForPhone(data?.hostId)) return
      const unavailablePhone = data?.hostId === phoneId && !hostIds.has(phoneId)
      if (data?.eventType !== 'host_address') {
        // Only a live body tap may return to the workspace. Explicit buttons stay native.
        const resultTap = liveResult && !hadPendingTap &&
          response.actionIdentifier === Notifications.DEFAULT_ACTION_IDENTIFIER && data?.requestInstanceId === undefined
        routeNotificationResponse(response, {
          ready,
          hostIds,
          handled: handled.current,
          open: target => open(target, resultTap),
          keepLocation: target => {
            // A tap on an inactive phone must not navigate when the user later switches back.
            // During cold launch only the read-only location can wait for navigation.
            if (unavailablePhone && navigation?.key) return
            const latest = Notifications.getLastNotificationResponse()
            if (!latest || notificationResponseKey(latest) === key) pendingLocation.current = target
          },
        })
        if (!unavailablePhone && !handled.current.has(key)) return
      }
      if (deferredTap.current?.key === key) deferredTap.current = null
      clearIfLatest(key)
    }
    const transition = foregroundTransitions(AppState.currentState)
    const listener = AppState.addEventListener('change', state => {
      const change = transition(state)
      if (change === 'left') cancelDecision(Notifications.getLastNotificationResponse())
      if (change === 'returned' && deferredTap.current?.decision) respond(deferredTap.current.decision)
    })
    const subscription =
      Notifications.addNotificationResponseReceivedListener(response => respond(response, true))
    respond(Notifications.getLastNotificationResponse())
    const target = pendingLocation.current
    if (ready && target && hostIds.has(target.hostId) && !Notifications.getLastNotificationResponse()) open(target)
    return () => {
      active = false
      listener.remove()
      subscription.remove()
    }
  }, [registry.hosts, registry.selectedId, ready, restoringPhone, navigation?.key, resultHostId, appProtocol])
  useEffect(() => {
    const currentFallback = fallback.current
    const host = registry.hosts.find((item) => item.id === snapshot?.hostId)
    if (
      Platform.OS === 'web' ||
      !ready ||
      !snapshot ||
      !host ||
      (registry.selectedId !== undefined && registry.selectedId !== snapshot.hostId) ||
      !fresh ||
      !preferencesReady ||
      preferencesError
    ) {
      currentFallback.suspend()
      return
    }
    void currentFallback
      .observe(snapshot, push?.status, preferences, {
        permitted: async () => (await Notifications.getPermissionsAsync()).granted,
        presented: async () => (await Notifications.getPresentedNotificationsAsync()).map(item => item.request),
        dismiss: identifier => Notifications.dismissNotificationAsync(identifier),
        schedule: (event) =>
          Notifications.scheduleNotificationAsync({
            identifier: `${snapshot.hostId}:${event.key}`,
            content: {
              title: event.runId ? '定时任务' :
                snapshot.sessions.find(session => session.id === event.sessionId)?.title || host.name,
              subtitle: host.name,
              body: event.preview,
              categoryIdentifier: event.category,
              sound: 'default',
              data: {
                hostId: snapshot.hostId,
                sessionId: event.sessionId,
                requestId: event.requestId ?? '',
                ...(event.requestInstanceId && { requestInstanceId: event.requestInstanceId }),
                ...(event.runId && { runId: event.runId }),
                eventType: event.kind,
              },
            },
            trigger: channelTriggerFor(Platform.OS, event.kind),
          }).then(() => true, (error: unknown) => {
            // An interrupted bridge may have already handed the notification to the OS.
            const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
            if (code === 'ERR_NOTIFICATIONS_FAILED_TO_SCHEDULE' || code === 'ERR_UNAVAILABLE') return false
            throw error
          }),
      })
      .catch(() => {})
    return () => currentFallback.cancel()
  }, [
    ready,
    snapshot,
    fresh,
    registry.hosts,
    registry.selectedId,
    preferences,
    preferencesReady,
    preferencesError,
    push?.status,
  ])
  return null
}

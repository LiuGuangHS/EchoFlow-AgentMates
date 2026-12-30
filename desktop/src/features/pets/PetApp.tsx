import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { TriangleAlert } from 'lucide-react'
import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import {
  desktopUiPreferencesApi,
  type DesktopPetPreferences,
} from '../../api/desktopUiPreferences'
import { sessionsApi, type PetSessionRuntimeStatus } from '../../api/sessions'
import { useTranslation } from '../../i18n'
import { getDesktopHost } from '../../lib/desktopHost'
import type { DesktopPetPanelPlacement } from '../../lib/desktopHost/types'
import { initializeDesktopServerUrl } from '../../lib/desktopRuntime'
import { useChatStore, type PerSessionState } from '../../stores/chatStore'
import { useSessionStore } from '../../stores/sessionStore'
import { BUILTIN_PETS, findBuiltinPet } from './builtinPets'
import {
  getPetAnimationDurationMs,
  quantizePetLookDirection,
  type PetAnimationState,
  type PetLookDirection,
} from './petAnimation'
import { PetActivityPanel } from './PetActivityPanel'
import { PetRenderer } from './PetRenderer'
import {
  buildPetSessionActivities,
  petStatusAnimation,
  type PetSessionActivity,
} from './petSessionModel'
import type { CustomPet, PetDescriptor } from './types'

const TASK_SESSION_LIMIT = 9
const SESSION_REFRESH_INTERVAL_MS = 5_000
const STATUS_REFRESH_INTERVAL_MS = 2_000
const CUSTOM_PET_REFRESH_INTERVAL_MS = 30_000
const PET_DRAG_THRESHOLD_PX = 4
// The host owns this: it is the only side that knows where the window sits on
// which display. Until it answers, the panel keeps its usual spot above the
// mascot.
const DEFAULT_PANEL_PLACEMENT: DesktopPetPanelPlacement = {
  vertical: 'above',
  horizontal: 'center',
}

type PetDragGesture = {
  pointerId: number
  startScreenX: number
  startScreenY: number
  directionScreenX: number
  lastScreenX: number
  lastScreenY: number
  startPromise: Promise<void> | null
}

type SessionObservation = {
  status: PetSessionRuntimeStatus | null
  resolvedChat?: PerSessionState
}

type PreferenceWrite = {
  owner: AbortSignal
  settledAtRead?: number
}

type ApprovalNavigation = {
  id: string
  controller: AbortController
  newerWaiting: boolean
}

async function readSessionStatus(id: string, signal: AbortSignal) {
  const owner = connectionSignal()
  try {
    const result = await sessionsApi.getChatStatus(id, signal)
    if (!owner.aborted) return result.activityState
  } catch (error) {
    // A missing or inaccessible session must disappear. Transient failures
    // leave the last observation intact and cannot authorize navigation.
    if (!owner.aborted && error instanceof ApiError && [401, 403, 404].includes(error.status)) return null
  }
}

function toCustomPets(result: Awaited<ReturnType<ReturnType<typeof getDesktopHost>['pets']['list']>>): CustomPet[] {
  return result.pets.map((pet) => ({ source: 'custom' as const, ...pet }))
}

export function PetApp() {
  const t = useTranslation()
  const sessions = useSessionStore((state) => state.sessions)
  const chats = useChatStore((state) => state.sessions)
  const [preferences, setPreferences] = useState<DesktopPetPreferences | null>(null)
  const [customPets, setCustomPets] = useState<CustomPet[]>([])
  const [observations, setObservations] = useState<Record<string, SessionObservation>>({})
  const statusPolls = useRef(new Map<string, AbortController>())
  const approvalNavigation = useRef<ApprovalNavigation | null>(null)
  const [startupError, setStartupError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [permissionPanelOpen, setPermissionPanelOpen] = useState(false)
  const [transientState, setTransientState] = useState<PetAnimationState | null>(null)
  const [isMascotDragging, setIsMascotDragging] = useState(false)
  const [dragDirection, setDragDirection] = useState<'left' | 'right' | null>(null)
  const [lookDirection, setLookDirection] = useState<PetLookDirection | null | undefined>(undefined)
  const [panelPlacement, setPanelPlacement] = useState<DesktopPetPanelPlacement>(
    DEFAULT_PANEL_PLACEMENT,
  )
  const preferencesRef = useRef<DesktopPetPreferences | null>(null)
  const preferenceReads = useRef({ started: 0, applied: 0 })
  const preferenceWrites = useRef(new Map<keyof DesktopPetPreferences, PreferenceWrite>())
  const transientTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stackRef = useRef<HTMLDivElement | null>(null)
  const mascotRef = useRef<HTMLButtonElement | null>(null)
  const taskBadgeRef = useRef<HTMLButtonElement | null>(null)
  const permissionBadgeRef = useRef<HTMLButtonElement | null>(null)
  const activityCardRef = useRef<HTMLElement | null>(null)
  const panelToggleRef = useRef<HTMLButtonElement | null>(null)
  const dragGestureRef = useRef<PetDragGesture | null>(null)
  const suppressNextMascotClickRef = useRef(false)
  const suppressClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        await initializeDesktopServerUrl()
        const [preferenceResult, customResult] = await Promise.all([
          desktopUiPreferencesApi.getPetPreferences(),
          getDesktopHost().pets.list(),
        ])
        if (cancelled) return
        const petPreferences = preferenceResult.pet
        preferencesRef.current = petPreferences
        setPreferences(petPreferences)
        setCustomPets(toCustomPets(customResult))
        await useSessionStore.getState().fetchSessions()
      } catch (error) {
        if (!cancelled) {
          setStartupError(error instanceof Error ? error.message : String(error))
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const persistPreference = useCallback(async <K extends keyof DesktopPetPreferences>(
    key: K,
    value: DesktopPetPreferences[K],
  ) => {
    const current = preferencesRef.current
    if (!current) return false

    const write: PreferenceWrite = { owner: connectionSignal() }
    preferenceWrites.current.set(key, write)
    const next = { ...current, [key]: value }
    preferencesRef.current = next
    setPreferences(next)
    try {
      await desktopUiPreferencesApi.updatePetPreferences({ [key]: value })
      return true
    } catch {
      // The next preference refresh reconciles a rejected optimistic update.
      return false
    } finally {
      write.settledAtRead = preferenceReads.current.started
    }
  }, [])

  const refreshPreferences = useCallback(async (signal: AbortSignal) => {
    const owner = connectionSignal()
    const read = ++preferenceReads.current.started
    const { pet } = await desktopUiPreferencesApi.getPetPreferences()
    const current = preferencesRef.current
    if (signal.aborted || owner.aborted || !current || read < preferenceReads.current.applied) return

    preferenceReads.current.applied = read
    const next = { ...pet }
    for (const [key, write] of preferenceWrites.current) {
      // Only reads started after the receipt can reconcile this field.
      if (write.owner.aborted || (write.settledAtRead !== undefined && read > write.settledAtRead)) {
        preferenceWrites.current.delete(key)
      } else {
        Object.assign(next, { [key]: current[key] })
      }
    }
    preferencesRef.current = next
    setPreferences(next)
    return next
  }, [])

  useEffect(() => {
    if (!preferences) return
    const controller = new AbortController()
    const timer = setInterval(() => {
      void refreshPreferences(controller.signal).catch(() => {})
    }, 1_500)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [preferences !== null, refreshPreferences])

  useEffect(() => {
    if (!preferences) return
    let cancelled = false
    let inFlight = false
    const refresh = async () => {
      if (inFlight) return
      inFlight = true
      try {
        await useSessionStore.getState().fetchSessions()
      } finally {
        inFlight = false
      }
    }
    const timer = setInterval(() => void refresh(), SESSION_REFRESH_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
      void cancelled
    }
  }, [preferences !== null])

  const selectedPetId = preferences?.selectedPetId
  const missingCustomPet = selectedPetId?.startsWith('custom:')
    && !customPets.some(pet => pet.id === selectedPetId)

  useEffect(() => {
    if (!selectedPetId) return
    const controller = new AbortController()
    let inFlight = false
    const refresh = async () => {
      if (inFlight) return
      inFlight = true
      const owner = connectionSignal()
      const isCurrent = () => !controller.signal.aborted && !owner.aborted
        && preferencesRef.current?.selectedPetId === selectedPetId
      try {
        const result = await getDesktopHost().pets.list()
        if (!isCurrent()) return
        const nextPets = toCustomPets(result)
        setCustomPets(nextPets)
        if (missingCustomPet && !nextPets.some(pet => pet.id === selectedPetId)) {
          // The settings window can save another choice between polls.
          const confirmed = await refreshPreferences(controller.signal)
          if (isCurrent() && confirmed?.selectedPetId === selectedPetId) {
            void persistPreference('selectedPetId', BUILTIN_PETS[0]!.id)
          }
        }
      } catch {
        // Keep the last validated catalog while a package is being replaced.
      } finally {
        inFlight = false
      }
    }
    if (missingCustomPet) void refresh()
    const timer = setInterval(() => void refresh(), CUSTOM_PET_REFRESH_INTERVAL_MS)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [missingCustomPet, persistPreference, refreshPreferences, selectedPetId])

  const observedSessions = useMemo(
    () => [...sessions]
      .sort((left, right) => Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt)),
    [sessions],
  )

  const cancelNavigation = useCallback(() => {
    approvalNavigation.current?.controller.abort()
    approvalNavigation.current = null
  }, [])

  const recordStatus = useCallback((
    id: string,
    status: PetSessionRuntimeStatus | null,
    chat: PerSessionState | undefined,
    rechecked = false,
  ) => {
    setObservations(current => {
      const previous = current[id]
      // A later local approval must remain visible even if a previous one
      // on the same session was already resolved by the server.
      const resolved = rechecked || status === null || previous?.status === 'waiting' || previous?.resolvedChat === chat
      const resolvedChat = resolved && status !== 'waiting' && chat?.chatState === 'permission_pending'
        ? chat
        : undefined
      if (!previous && status === 'idle' && !resolvedChat) return current
      if (previous?.status === status && previous.resolvedChat === resolvedChat) return current
      return { ...current, [id]: { status, resolvedChat } }
    })
  }, [])

  useEffect(() => {
    const polls = statusPolls.current
    const ids = new Set(observedSessions.map(session => session.id))
    setObservations(current => Object.fromEntries(Object.entries(current).filter(([id]) => ids.has(id))))
    if (!ids.size) return

    const refresh = () => {
      for (const id of ids) {
        if (polls.has(id)) continue
        const controller = new AbortController()
        const chat = useChatStore.getState().sessions[id]
        polls.set(id, controller)
        void readSessionStatus(id, controller.signal).then(status => {
          if (controller.signal.aborted) return
          polls.delete(id)
          if (status === undefined) return
          const pending = approvalNavigation.current
          const rechecked = pending?.id === id
          if (rechecked) {
            if (status === 'waiting') pending.newerWaiting = true
            else cancelNavigation()
          }
          recordStatus(id, status, chat, rechecked)
        })
      }
    }
    const stopPolls = () => {
      for (const controller of polls.values()) controller.abort()
      polls.clear()
    }
    const unsubscribe = subscribeConnection(() => {
      cancelNavigation()
      stopPolls()
      setObservations({})
    })
    refresh()
    const timer = setInterval(refresh, STATUS_REFRESH_INTERVAL_MS)
    return () => {
      unsubscribe()
      clearInterval(timer)
      stopPolls()
    }
  }, [cancelNavigation, observedSessions, recordStatus])

  const { activities, permissionActivities } = useMemo(() => {
    const visible = observedSessions.filter(({ id }) => observations[id]?.status !== null)
    const observedStatuses: Record<string, PetSessionRuntimeStatus | undefined> = {}
    const visibleChats: Record<string, PerSessionState | undefined> = {}
    for (const { id } of visible) {
      const observation = observations[id]
      observedStatuses[id] = observation?.status ?? undefined
      if (chats[id] !== observation?.resolvedChat) visibleChats[id] = chats[id]
    }
    const inputs = { chats: visibleChats, observedStatuses }
    return {
      activities: buildPetSessionActivities({
        ...inputs,
        sessions: visible.slice(0, TASK_SESSION_LIMIT),
        limit: TASK_SESSION_LIMIT,
      }).filter(activity => activity.status !== 'idle'),
      // Older approvals must not be hidden by the recent-task display limit.
      permissionActivities: buildPetSessionActivities({
        ...inputs,
        sessions: visible,
        limit: visible.length,
      }).filter(activity => activity.status === 'waiting'),
    }
  }, [chats, observations, observedSessions])

  useEffect(() => {
    if (permissionActivities.length === 0) setPermissionPanelOpen(false)
  }, [permissionActivities.length])

  useEffect(() => () => {
    if (transientTimerRef.current) clearTimeout(transientTimerRef.current)
    if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current)
    void getDesktopHost().pets.setIgnoreMouseEvents(true)
  }, [])

  const playTransient = useCallback((state: PetAnimationState) => {
    if (transientTimerRef.current) clearTimeout(transientTimerRef.current)
    setTransientState(state)
    transientTimerRef.current = setTimeout(() => {
      setTransientState(null)
      transientTimerRef.current = null
    }, getPetAnimationDurationMs(state) * 3)
  }, [])

  const closePet = useCallback(async () => {
    cancelNavigation()
    const persisted = await persistPreference('enabled', false)
    if (!persisted) {
      setActionError(t('pet.window.saveError'))
      return
    }
    setActionError(null)
    try {
      await getDesktopHost().pets.hide()
    } catch {
      await persistPreference('enabled', true)
      setActionError(t('pet.window.closeError'))
    }
  }, [cancelNavigation, persistPreference, t])

  const primaryActivity = permissionActivities[0] ?? activities[0]
  const baseAnimation = primaryActivity ? petStatusAnimation(primaryActivity.status) : 'idle'
  const animationState = dragDirection
    ? `running-${dragDirection}` as const
    : transientState ?? baseAnimation
  const allPets: readonly PetDescriptor[] = [...BUILTIN_PETS, ...customPets]
  const selectedPet = allPets.find((pet) => pet.id === selectedPetId)
    ?? findBuiltinPet(selectedPetId ?? '')
  const showPermissionCard = permissionPanelOpen && permissionActivities.length > 0
  const showTaskCard = !showPermissionCard && (
    Boolean(actionError) || Boolean(preferences?.showTaskPanel && activities.length > 0)
  )
  const showActivityCard = showPermissionCard || showTaskCard
  const expanded = showActivityCard
  const panelActivities = showPermissionCard ? permissionActivities : activities

  useLayoutEffect(() => cancelNavigation, [cancelNavigation, showActivityCard, showPermissionCard])
  useLayoutEffect(() => {
    const pending = approvalNavigation.current
    if (pending && !panelActivities.some(item => item.session.id === pending.id && item.status === 'waiting')) {
      cancelNavigation()
    }
  }, [cancelNavigation, panelActivities])

  async function openActivity({ session: { id }, status }: PetSessionActivity) {
    if (status === 'waiting' && approvalNavigation.current?.id === id) return
    cancelNavigation()
    if (status !== 'waiting') {
      await getDesktopHost().pets.focusSession(id).catch(() => undefined)
      return
    }

    // A poll begun before the click cannot confirm that the approval still exists.
    statusPolls.current.get(id)?.abort()
    statusPolls.current.delete(id)
    const navigation: ApprovalNavigation = { id, controller: new AbortController(), newerWaiting: false }
    approvalNavigation.current = navigation
    try {
      const next = await readSessionStatus(id, navigation.controller.signal)
      if (navigation.controller.signal.aborted || next === undefined) return
      if (!navigation.newerWaiting) recordStatus(id, next, chats[id], true)
      if (next === 'waiting') await getDesktopHost().pets.focusSession(id).catch(() => undefined)
    } finally {
      if (approvalNavigation.current === navigation) approvalNavigation.current = null
    }
  }

  // Ignoring an unchanged placement matters: the host answers every region
  // report and every drag tick, and a fresh object each time would re-render the
  // pet on every frame of a drag.
  const applyPanelPlacement = useCallback((next: DesktopPetPanelPlacement | undefined) => {
    if (!next) return
    setPanelPlacement((current) => (
      current.vertical === next.vertical && current.horizontal === next.horizontal
        ? current
        : next
    ))
  }, [])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let cancelled = false
    void getDesktopHost().pets.onPanelPlacementChanged(applyPanelPlacement)
      .then((dispose) => {
        if (cancelled) dispose()
        else unlisten = dispose
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [applyPanelPlacement])

  useLayoutEffect(() => {
    if (!preferences) return
    const elements = [
      mascotRef.current,
      taskBadgeRef.current,
      permissionBadgeRef.current,
      activityCardRef.current,
      panelToggleRef.current,
    ]
    const targets = elements.filter((element) => element !== null) as HTMLElement[]
    const updateRegions = () => {
      const regions = targets.map((element) => {
        const rect = element.getBoundingClientRect()
        return {
          x: Math.max(0, Math.floor(rect.x)),
          y: Math.max(0, Math.floor(rect.y)),
          width: Math.max(1, Math.ceil(rect.width)),
          height: Math.max(1, Math.ceil(rect.height)),
        }
      })
      if (regions.length === 0) return
      void getDesktopHost().pets.setInteractiveRegions(regions)
        .then(applyPanelPlacement)
        .catch(() => undefined)
    }

    updateRegions()
    const observer = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(updateRegions)
    targets.forEach((target) => observer?.observe(target))
    window.addEventListener('resize', updateRegions)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateRegions)
    }
  }, [
    activities.length,
    applyPanelPlacement,
    expanded,
    // A flip re-lays the window out without resizing anything in it, so
    // ResizeObserver never fires and the reported boxes would keep describing
    // the old side. The host needs the new ones to hold the mascot still.
    panelPlacement.horizontal,
    panelPlacement.vertical,
    permissionActivities.length,
    preferences?.size,
    selectedPet,
    showActivityCard,
    showPermissionCard,
  ])

  const isInteractivePoint = useCallback((x: number, y: number) => [
    mascotRef.current,
    taskBadgeRef.current,
    permissionBadgeRef.current,
    activityCardRef.current,
    panelToggleRef.current,
  ].some((element) => {
    if (!element) return false
    const rect = element.getBoundingClientRect()
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
  }), [])

  const finishMascotDrag = useCallback((
    event: ReactPointerEvent<HTMLButtonElement>,
    releaseCapture: boolean,
  ) => {
    const gesture = dragGestureRef.current
    if (!gesture || gesture.pointerId !== event.pointerId) return

    const x = Number.isFinite(event.screenX) ? event.screenX : gesture.lastScreenX
    const y = Number.isFinite(event.screenY) ? event.screenY : gesture.lastScreenY
    const wasDragging = gesture.startPromise !== null
    dragGestureRef.current = null
    setIsMascotDragging(false)
    setDragDirection(null)

    if (wasDragging && gesture.startPromise) {
      event.preventDefault()
      suppressNextMascotClickRef.current = true
      if (suppressClickTimerRef.current) clearTimeout(suppressClickTimerRef.current)
      suppressClickTimerRef.current = setTimeout(() => {
        suppressNextMascotClickRef.current = false
        suppressClickTimerRef.current = null
      }, 0)
      void gesture.startPromise
        .then(() => getDesktopHost().pets.dragWindow({ phase: 'end', x, y }))
        .then(applyPanelPlacement)
        .catch(() => undefined)
    }

    if (releaseCapture) {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId)
        }
      } catch {
        // The browser may release capture first when a pointer is cancelled.
      }
    }
    if (!isInteractivePoint(event.clientX, event.clientY)) {
      setLookDirection(undefined)
      void getDesktopHost().pets.setIgnoreMouseEvents(true)
    }
  }, [applyPanelPlacement, isInteractivePoint])

  const releasePointerPassthrough = useCallback((nextTarget: EventTarget | null) => {
    if (dragGestureRef.current) return
    const nextNode = typeof Node !== 'undefined' && nextTarget instanceof Node
      ? nextTarget
      : null
    const remainsInteractive = nextNode !== null && [
      mascotRef.current,
      taskBadgeRef.current,
      permissionBadgeRef.current,
      activityCardRef.current,
      panelToggleRef.current,
    ].some((element) => element?.contains(nextNode))
    if (remainsInteractive) return

    setLookDirection(undefined)
    void getDesktopHost().pets.setIgnoreMouseEvents(true)
  }, [])

  if (startupError) {
    return (
      <main className="pet-window-root">
        <div role="alert" className="pet-error-card">{startupError}</div>
      </main>
    )
  }

  if (!preferences) {
    return <main className="pet-window-root" aria-busy="true" />
  }

  return (
    <main
      className="pet-window-root"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div
        ref={stackRef}
        className="pet-window-stack"
        data-panel-placement={panelPlacement.vertical}
        data-panel-horizontal={panelPlacement.horizontal}
        onMouseEnter={() => void getDesktopHost().pets.setIgnoreMouseEvents(false)}
        onMouseMove={(event) => {
          if (dragGestureRef.current) return
          if (animationState !== 'idle') return
          const rect = mascotRef.current?.getBoundingClientRect()
          if (!rect) return
          setLookDirection(quantizePetLookDirection(
            event.clientX - (rect.left + rect.width / 2),
            event.clientY - (rect.top + rect.height / 2),
            12,
          ))
        }}
        onMouseLeave={() => {
          if (dragGestureRef.current) return
          setLookDirection(undefined)
          void getDesktopHost().pets.setIgnoreMouseEvents(true)
        }}
      >
        <div className="pet-mascot-wrap">
          <button
            ref={mascotRef}
            type="button"
            className="pet-mascot-button"
            data-dragging={isMascotDragging ? 'true' : 'false'}
            data-drag-direction={dragDirection ?? undefined}
            aria-label={t('pet.window.interact')}
            onMouseEnter={() => {
              void getDesktopHost().pets.setIgnoreMouseEvents(false)
              if (!dragGestureRef.current && animationState === 'idle') {
                playTransient('jumping')
              }
            }}
            onClick={() => {
              if (suppressNextMascotClickRef.current) {
                suppressNextMascotClickRef.current = false
                if (suppressClickTimerRef.current) {
                  clearTimeout(suppressClickTimerRef.current)
                  suppressClickTimerRef.current = null
                }
                return
              }
              cancelNavigation()
              void getDesktopHost().pets.focusMainWindow().catch(() => undefined)
              playTransient('waving')
            }}
            onContextMenu={(event) => {
              event.preventDefault()
              event.stopPropagation()
              void getDesktopHost().pets.showContextMenu(t('pet.window.close'))
                .then((shouldClose) => {
                  if (shouldClose) void closePet()
                })
                .catch(() => setActionError(t('pet.window.closeError')))
            }}
            onPointerDown={(event) => {
              if (event.button !== 0 || event.isPrimary === false || dragGestureRef.current) return
              suppressNextMascotClickRef.current = false
              if (suppressClickTimerRef.current) {
                clearTimeout(suppressClickTimerRef.current)
                suppressClickTimerRef.current = null
              }
              dragGestureRef.current = {
                pointerId: event.pointerId,
                startScreenX: event.screenX,
                startScreenY: event.screenY,
                directionScreenX: event.screenX,
                lastScreenX: event.screenX,
                lastScreenY: event.screenY,
                startPromise: null,
              }
              void getDesktopHost().pets.setIgnoreMouseEvents(false)
              try {
                event.currentTarget.setPointerCapture(event.pointerId)
              } catch {
                // Pointer capture can fail when the pointer has already been cancelled.
              }
            }}
            onPointerMove={(event) => {
              const gesture = dragGestureRef.current
              if (!gesture || gesture.pointerId !== event.pointerId || (event.buttons & 1) === 0) return
              gesture.lastScreenX = event.screenX
              gesture.lastScreenY = event.screenY
              if (!gesture.startPromise) {
                const distance = Math.hypot(
                  event.screenX - gesture.startScreenX,
                  event.screenY - gesture.startScreenY,
                )
                if (distance < PET_DRAG_THRESHOLD_PX) return
                suppressNextMascotClickRef.current = true
                setIsMascotDragging(true)
                gesture.startPromise = Promise.resolve()
                  .then(() => getDesktopHost().pets.dragWindow({
                    phase: 'start',
                    x: gesture.startScreenX,
                    y: gesture.startScreenY,
                  }))
                  .then(applyPanelPlacement)
                void gesture.startPromise.catch(() => undefined)
              }
              const directionDelta = event.screenX - gesture.directionScreenX
              if (Math.abs(directionDelta) >= PET_DRAG_THRESHOLD_PX) {
                setDragDirection(directionDelta < 0 ? 'left' : 'right')
                gesture.directionScreenX = event.screenX
              }
              event.preventDefault()
            }}
            onPointerUp={(event) => finishMascotDrag(event, true)}
            onPointerCancel={(event) => finishMascotDrag(event, true)}
            onLostPointerCapture={(event) => finishMascotDrag(event, false)}
            onMouseLeave={(event) => releasePointerPassthrough(event.relatedTarget)}
          >
            <PetRenderer
              pet={selectedPet}
              state={animationState}
              size={preferences.size}
              motionEnabled={preferences.motionEnabled}
              lookDirection={animationState === 'idle'
                ? lookDirection
                : undefined}
            />
          </button>
          {activities.length > 0 && !showTaskCard && (
            <button
              ref={taskBadgeRef}
              type="button"
              className="pet-task-badge"
              aria-label={t('pet.window.expandTasks', { count: activities.length })}
              aria-expanded="false"
              aria-controls={showActivityCard ? 'pet-activity-panel' : undefined}
              onMouseEnter={() => void getDesktopHost().pets.setIgnoreMouseEvents(false)}
              onMouseLeave={(event) => releasePointerPassthrough(event.relatedTarget)}
              onClick={() => {
                setPermissionPanelOpen(false)
                void persistPreference('showTaskPanel', true)
              }}
            >
              {activities.length}
            </button>
          )}
          {permissionActivities.length > 0 && !showPermissionCard && (
            <button
              ref={permissionBadgeRef}
              type="button"
              className="pet-task-badge pet-permission-badge"
              aria-label={t('pet.window.expandPermissions', { count: permissionActivities.length })}
              aria-expanded="false"
              aria-controls={showActivityCard ? 'pet-activity-panel' : undefined}
              title={t('pet.window.expandPermissions', { count: permissionActivities.length })}
              onMouseEnter={() => void getDesktopHost().pets.setIgnoreMouseEvents(false)}
              onMouseLeave={(event) => releasePointerPassthrough(event.relatedTarget)}
              onClick={() => setPermissionPanelOpen(true)}
            >
              <TriangleAlert size={11} strokeWidth={1.75} aria-hidden="true" />
              {permissionActivities.length}
            </button>
          )}
        </div>

        {showActivityCard && (
          <PetActivityPanel
            activities={panelActivities}
            permissions={showPermissionCard}
            error={actionError}
            cardRef={activityCardRef}
            toggleRef={panelToggleRef}
            onOpen={openActivity}
            onMouseEnter={() => void getDesktopHost().pets.setIgnoreMouseEvents(false)}
            onMouseLeave={(event) => releasePointerPassthrough(event.relatedTarget)}
            onCollapse={() => {
              setPermissionPanelOpen(false)
              setActionError(null)
              if (!showPermissionCard) void persistPreference('showTaskPanel', false)
            }}
          />
        )}
      </div>
    </main>
  )
}

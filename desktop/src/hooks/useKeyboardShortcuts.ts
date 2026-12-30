import { useEffect, useRef } from 'react'
import { topDialog } from '@/components/ui/Modal'
import { isImeComposing } from '@/lib/ime'
import { useChatStore } from '../stores/chatStore'
import { useTabStore } from '../stores/tabStore'
import { useUIStore } from '../stores/uiStore'
import {
  getAppZoomKeyboardAction,
  nextAppZoomLevel,
} from '../lib/appZoom'
import { useSettingsStore } from '../stores/settingsStore'
import { hasRunningSubagentTasks } from '../lib/backgroundTasks'
import { detectPlatform } from '../lib/workspace/shortcuts'

export function useKeyboardShortcuts() {
  const stopGeneration = useChatStore((s) => s.stopGeneration)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const canStopActiveSession = useChatStore((s) => {
    const session = activeTabId ? s.sessions[activeTabId] : undefined
    return Boolean(
      session &&
      (session.chatState !== 'idle' || hasRunningSubagentTasks(session.backgroundAgentTasks)),
    )
  })
  const uiZoom = useSettingsStore((s) => s.uiZoom)
  const setUiZoom = useSettingsStore((s) => s.setUiZoom)

  const canStopActiveSessionRef = useRef(canStopActiveSession)
  canStopActiveSessionRef.current = canStopActiveSession
  const activeTabIdRef = useRef(activeTabId)
  activeTabIdRef.current = activeTabId
  const appZoomLevelRef = useRef(uiZoom)
  appZoomLevelRef.current = uiZoom

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e)) return
      if (e.key === 'Escape') {
        const { activeModal, closeModal } = useUIStore.getState()
        if (activeModal && !topDialog()) closeModal()
        return
      }
      if (!e.metaKey && !e.ctrlKey) return

      const zoomAction = getAppZoomKeyboardAction(e)
      if (zoomAction) {
        e.preventDefault()
        const nextZoom = nextAppZoomLevel(appZoomLevelRef.current, zoomAction)
        appZoomLevelRef.current = nextZoom
        setUiZoom(nextZoom)
        return
      }

      // Cmd alone on macOS, Ctrl alone elsewhere.
      const primaryChord = detectPlatform() === 'mac' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey

      // Cmd+N — what the sidebar's "New session" item does (it shows ⌘N).
      // Cmd only on macOS: Ctrl+N is "next line" in a macOS text field.
      const newSession = primaryChord && e.key.toLowerCase() === 'n' && !e.shiftKey && !e.altKey

      // Cmd+K — Open global session search
      const globalSearch = e.key === 'k'

      // Cmd+F (Ctrl+F off macOS) — Open find-in-page bar. Only the bare chord:
      // ⌃⌘F is the macOS View menu's fullscreen accelerator, and the menu never
      // sees a key this handler has already prevented.
      const findInPage = primaryChord && e.key === 'f'

      // Cmd+. — Stop generation
      const stopSessionId = e.key === '.' && canStopActiveSessionRef.current ? activeTabIdRef.current : null
      if (!newSession && !globalSearch && !findInPage && !stopSessionId) return

      e.preventDefault()
      const { activeModal, openModal, requestNewSession } = useUIStore.getState()
      if ((activeModal && activeModal !== 'findInPage') || topDialog()) return

      if (newSession) requestNewSession()
      else if (globalSearch) openModal('globalSearch')
      else if (findInPage) openModal('findInPage')
      else if (stopSessionId) stopGeneration(stopSessionId)
    }

    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [setUiZoom, stopGeneration])
}

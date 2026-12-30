import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { phoneProjectWorkDir } from '@/components/chat/PhoneProjectPicker'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import { getSessionBrowsablePath } from '@/lib/sessionWorkspace'
import { useSessionStore } from '@/stores/sessionStore'
import { useUIStore } from '@/stores/uiStore'

export function useExtensionWorkspace() {
  const workspace = getPhoneWorkspace()
  const readOnly = !!workspace || isPhoneWorkspaceMode()
  const activeSessionId = useSessionStore(state => state.activeSessionId)
  const session = useSessionStore(state => state.sessions.find(item => item.id === activeSessionId))
  const draftDir = useUIStore(state => state.newSessionDraft?.workDir)
  const root = workspace?.remote ? undefined : workspace?.projectRoot
  const cwd = root
    ? phoneProjectWorkDir(root, getSessionBrowsablePath(session) || draftDir || workspace?.newDraft?.workDir || root)
    : session?.workDir || undefined
  return { cwd, activeSessionId, readOnly, available: !readOnly || !!root }
}

type DetailState = { isDetailLoading: boolean; clearSelection: () => void }

export function useExtensionList(
  tab: 'skills' | 'plugins',
  fetchList: (cwd?: string) => Promise<void>,
  getState: () => DetailState,
  owner?: AbortSignal,
) {
  const workspace = useExtensionWorkspace()
  const { cwd, readOnly } = workspace
  const connection = useSyncExternalStore(subscribeConnection, connectionSignal)
  // Back from a linked skill clears selection before Settings consumes its
  // pending tab. Skip the transient list and its request.
  const redirecting = useUIStore(state =>
    readOnly && !!state.pendingSettingsTab && state.pendingSettingsTab !== tab,
  )
  const available = workspace.available && !redirecting
  const [searchQuery, setSearchQuery] = useState('')
  const [retryDetail, setRetryDetail] = useState<() => Promise<void>>()

  const refresh = useCallback(() => {
    if (!available || connection.aborted || owner?.aborted) return
    setRetryDetail(undefined)
    void fetchList(cwd)
  }, [available, connection, cwd, fetchList, owner])

  useEffect(() => {
    if (readOnly) setSearchQuery('')
    refresh()
    if (!readOnly || !available) return
    return () => {
      // The list unmounts on success. Only invalidate an unfinished detail read.
      const state = getState()
      if (state.isDetailLoading) state.clearSelection()
    }
  }, [available, getState, readOnly, refresh])

  function openDetail(load: () => Promise<void>) {
    if (!available || connection.aborted || owner?.aborted) return
    if (readOnly) setRetryDetail(() => load)
    void load()
  }

  return {
    ...workspace, available, searchQuery, setSearchQuery, refresh, openDetail,
    retry: readOnly ? retryDetail ?? refresh : undefined,
    detailRequested: !!retryDetail,
  }
}

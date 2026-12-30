import { useCallback, useEffect, useId, useState } from 'react'
import { ChevronLeft, FileDiff, FolderInput, FolderOpen, GitCompare, History, MessageCirclePlus, RefreshCw, Share2 } from 'lucide-react'
import { isPhoneWorkspaceFile } from '../../../../src/shared/phoneWorkspace'
import { normalizePathKey } from '../../../../src/shared/projectPath'
import { sessionsApi, type SessionTurnCheckpoint, type WorkspaceStatusResult } from '@/api/sessions'
import { MobileTurnDiffSheet } from '@/components/chat/MobileTurnDiffSheet'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { PanelMessage } from '@/components/workspace/surfaces/PanelMessage'
import { useTranslation } from '@/i18n'
import { cx } from '@/lib/cx'
import { getPhoneWorkspace, type PhoneWorkspace } from '@/lib/phoneWorkspace'
import { isSideChatSession } from '@/lib/sideChatSessions'
import { canReadPhoneWorkspace, isForegroundSession, openPhoneWorkspaceFiles, phoneFileTarget, reportOpenFailure } from '@/lib/systemFileOpen'
import { basenameOf, type WorkspaceFileTab as FileTab } from '@/lib/workspace/types'
import { approvalConnectionReady, useChatStore, usesNativeAgent, type PerSessionState } from '@/stores/chatStore'
import { useWorkspaceChatContextStore, type WorkspaceChatReference } from '@/stores/workspaceChatContextStore'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { sameCheckpointFile } from '@/stores/workspaceReviewStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { WorkspaceChangedFiles } from './WorkspaceChangedFiles'
import { WorkspaceFileTab } from './WorkspaceFileTab'
import { WorkspaceFileTreePane } from './WorkspaceFileTreePane'
import { WorkspaceReviewTab } from './WorkspaceReviewTab'
import { PhoneHandoff } from './PhoneHandoff'

const panelClassName = 'h-[92dvh] [&>div:first-child_button]:min-h-11 [&>div:first-child_button]:min-w-11'
const contentClassName = cx(
  'flex min-w-0 flex-col',
  '[&_input[type=search]]:pr-12 [&_input[type=search]+button]:right-0',
  '[&_input[type=search]+button]:min-h-11 [&_input[type=search]+button]:min-w-11',
)

type FileTurn = { target: SessionTurnCheckpoint['target']; partial: boolean }

function recordedFileTurns(checkpoints: SessionTurnCheckpoint[], workDir: string, path: string) {
  const root = normalizePathKey(workDir)
  const turns: FileTurn[] = []
  let incomplete = false
  for (const checkpoint of checkpoints) {
    if (typeof checkpoint?.workDir !== 'string' || normalizePathKey(checkpoint.workDir) !== root) continue
    const { target, code } = checkpoint
    if (typeof target?.targetUserMessageId !== 'string' || !target.targetUserMessageId.trim() ||
      !Number.isSafeInteger(target.userMessageIndex) || target.userMessageIndex < 0 ||
      !Array.isArray(code?.filesChanged)) continue
    const partial = code.available === false
    if (partial) incomplete = true
    if (code.filesChanged.some(file => typeof file === 'string' && sameCheckpointFile(file, path, workDir))) {
      turns.push({ target, partial })
    }
  }
  turns.sort((a, b) => b.target.userMessageIndex - a.target.userMessageIndex)
  return { turns, incomplete }
}

/** Only index the selected file here. The conversation owns the single-file comparison. */
function PhoneFileHistory({ sessionId, path, workDir, phone, isCurrent, onBack }: {
  sessionId: string
  path: string
  workDir: string
  phone: PhoneWorkspace
  isCurrent: () => boolean
  onBack: () => void
}) {
  const t = useTranslation()
  const descriptionId = useId()
  const [history, setHistory] = useState<ReturnType<typeof recordedFileTurns> | null>()
  const [selected, setSelected] = useState<SessionTurnCheckpoint['target']>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setHistory(undefined)
    void sessionsApi.getTurnCheckpoints(sessionId, { signal }, true).then(({ checkpoints }) => {
      if (signal.aborted || phone !== getPhoneWorkspace()) return
      setHistory(Array.isArray(checkpoints) ? recordedFileTurns(checkpoints, workDir, path) : null)
    }).catch(() => {
      if (!signal.aborted && phone === getPhoneWorkspace()) setHistory(null)
    })
    return () => controller.abort()
  }, [sessionId, path, workDir, phone, retry])

  if (selected) {
    return <MobileTurnDiffSheet sessionId={sessionId} targetUserMessageId={selected.targetUserMessageId}
      userMessageIndex={selected.userMessageIndex} paths={[path]} openPath={path}
      onOpenPathChange={() => setSelected(undefined)} />
  }
  const title = t('chat.turnChangesHistoricalSubtitle')
  const retryButton = (
    <Button variant="secondary" className="min-h-11" onClick={() => {
      if (isCurrent()) setRetry(value => value + 1)
    }}>{t('common.retry')}</Button>
  )
  return (
    <MobileBottomSheet open tall panelClassName={panelClassName} ariaLabel={title + ' ' + path}
      onClose={onBack} closeLabel={t('common.close')}
      title={<div className="flex min-w-0 items-center gap-2">
        <IconButton size="2xl" label={t('mobile.nav.back')} icon={<ChevronLeft size={20} />} onClick={onBack} />
        <div className="min-w-0">
          <span className="block text-xs text-[var(--color-text-secondary)]">{title}</span>
          <span className="block truncate">{path}</span>
        </div>
      </div>}>
      {history === undefined && <PanelMessage busy message={t('common.loading')} />}
      {history === null && <PanelMessage tone="error" message={t('workspace.loadError')} action={retryButton} />}
      {history?.turns.length === 0 && (history.incomplete
        ? <PanelMessage tone="error" message={t('sidebar.incompleteHistory')} action={retryButton} />
        : <PanelMessage message={t('workspace.review.empty')} />)}
      {history?.turns.map(({ target, partial }) => {
        const label = t('trace.turnLabel', { index: target.userMessageIndex + 1 })
        const description = partial ? descriptionId + '-' + target.userMessageIndex : undefined
        return (
          <Button key={target.userMessageIndex} aria-label={label} aria-describedby={description}
            variant="ghost" block className="min-h-11" onClick={() => {
              if (isCurrent()) setSelected(target)
            }}>
            <span className="flex-1 text-left">{label}</span>
            {partial && <span id={description} className="text-xs">{t('workspace.review.git.partial')}</span>}
          </Button>
        )
      })}
    </MobileBottomSheet>
  )
}

function PhoneProjectChanges({ sessionId, phone }: { sessionId: string; phone: PhoneWorkspace }) {
  const t = useTranslation()
  const [status, setStatus] = useState<WorkspaceStatusResult | null>()
  useEffect(() => {
    const controller = new AbortController()
    void sessionsApi.getWorkspaceStatus(sessionId, controller.signal).then(result => {
      if (!controller.signal.aborted) setStatus(result ?? null)
    }).catch(() => {
      if (!controller.signal.aborted) setStatus(null)
    })
    return () => controller.abort()
  }, [sessionId])

  if (status === undefined) return <PanelMessage busy message={t('common.loading')} />
  if (status?.state === 'missing_workdir') return <PanelMessage tone="error" message={t('workspace.review.missingWorkdir')} />
  if (status?.state === 'not_git_repo') return <PanelMessage message={t('workspace.review.notGitRepo')} />
  if (status?.state !== 'ok' || !Array.isArray(status.changedFiles)) {
    return <PanelMessage tone="error" message={t('workspace.loadError')} />
  }
  if (!status.workDir || !canReadPhoneWorkspace(phone, sessionId, status.workDir)) {
    return <PanelMessage tone="error" message={t('workspace.document.outsideWorkspace')} />
  }
  // Session history can supply changes even for a plain folder.
  if (!status.changedFiles.length) return <PanelMessage message={t('chat.workspaceChangesFallbackEmpty')} />
  const files = status.changedFiles.filter(file => isPhoneWorkspaceFile(sessionId, file?.path) &&
    (!file.oldPath || isPhoneWorkspaceFile(sessionId, file.oldPath)))
  return (
    <>
      {files.length < status.changedFiles.length && (
        <PanelMessage compact tone="error" message={t('workspace.document.outsideWorkspace')} />
      )}
      {files.length > 0 && <WorkspaceChangedFiles sessionId={sessionId} files={files} />}
    </>
  )
}

// Both directory references and line comments carry a relative path to the CLI.
function canReferenceCliPath(sessionId: string, session: PerSessionState | undefined) {
  if (!session || !approvalConnectionReady(session) || session.isSwitchingProject) return false
  return !isSideChatSession(sessionId) && !usesNativeAgent(session) &&
    (!session.antigravity || session.antigravity.state === 'available')
}

/** The file sheet hosts read-only surfaces without starting the mixed desktop dock or its watcher. */
export function PhoneWorkspaceFiles({ sessionId, sessionRoot, tab, phone }: {
  sessionId: string
  sessionRoot?: string
  tab: FileTab
  phone: PhoneWorkspace
}) {
  const t = useTranslation()
  const [revision, setRevision] = useState(0)
  const [changes, setChanges] = useState(false)
  const [review, setReview] = useState<{ tab: FileTab; phone: PhoneWorkspace }>()
  const [history, setHistory] = useState<{ tab: FileTab; phone: PhoneWorkspace; workDir: string }>()
  const [importedPath, setImportedPath] = useState<string | null>(null)
  const cliReferences = useChatStore(state => canReferenceCliPath(sessionId, state.sessions[sessionId]))
  const workDir = useWorkspaceContentStore(state => state.statusBySession[sessionId]?.workDir) ?? sessionRoot
  const entry = useWorkspaceContentStore(state => tab.path ? state.getFile(sessionId, tab.path) : undefined)
  const fileReady = entry?.state === 'ok' && !entry.refreshError && typeof entry.watchPath === 'string' &&
    entry.watchPath.normalize() === tab.path.normalize()
  const textFile = fileReady && typeof entry.content === 'string' && (!entry.previewType || entry.previewType === 'text')
  const target = tab.path ? phoneFileTarget(sessionId, tab.path, workDir) : null
  // Restored tabs have not passed through the current host's path checks.
  const valid = phone === getPhoneWorkspace() &&
    (tab.path ? target?.relPath === tab.path : canReadPhoneWorkspace(phone, sessionId, workDir))
  // All connected hosts support session reads. Only a local project can receive an import.
  const canImport = valid && !!phone.projectRoot && !tab.path
  const canReview = valid && phone.projectRoot === undefined && !tab.path && isForegroundSession(sessionId)
  const canShowChanges = canImport || canReview
  const showChanges = canShowChanges && changes
  useEffect(() => {
    if (!canImport) return
    return phone.onWorkspaceImported((id, path) => {
      if (id !== sessionId || phone !== getPhoneWorkspace() || !isPhoneWorkspaceFile(id, path)) return
      const store = useWorkspaceContentStore.getState()
      // Each cached parent can hide the next directory. Invalidate the
      // branch before the tree follows the copy and expands its parents.
      const parts = path.split('/')
      const branch = parts.map((_, index) => parts.slice(0, index + 1).join('/'))
      store.invalidatePaths(id, branch)
      store.setTreeView(id, { open: true, filter: '', scrollTop: 0 })
      setChanges(false)
      setImportedPath(path)
      setRevision(value => value + 1)
    })
  }, [canImport, phone, sessionId])

  // A delayed tap can outlive the originating host, conversation or preview.
  const isCurrent = useCallback(() => {
    const store = useWorkspaceStore.getState()
    return phone === getPhoneWorkspace() && phone.connected && isForegroundSession(sessionId) &&
      store.getSession(sessionId).layout !== 'hidden' && store.getActiveTab(sessionId, 'side') === tab
  }, [phone, sessionId, tab])
  const addToChat = (reference: Omit<WorkspaceChatReference, 'id'>) => {
    if (!isCurrent() || phoneFileTarget(sessionId, reference.path, workDir)?.relPath !== reference.path) return
    if (reference.isDirectory || reference.kind === 'code-comment') {
      if (!canReferenceCliPath(sessionId, useChatStore.getState().sessions[sessionId])) return
    }
    if (tab.path) {
      if (!fileReady || reference.path !== tab.path || entry !== useWorkspaceContentStore.getState().getFile(sessionId, tab.path)) return
    }
    useWorkspaceChatContextStore.getState().addReference(sessionId, reference)
    useWorkspaceStore.getState().setLayout(sessionId, 'hidden')
  }

  if (valid && history?.tab === tab && history.phone === phone && history.workDir === workDir) {
    return <PhoneFileHistory sessionId={sessionId} path={tab.path} workDir={history.workDir} phone={phone}
      isCurrent={isCurrent} onBack={() => setHistory(undefined)} />
  }

  if (canReview && review?.tab === tab && review.phone === phone) {
    const title = t('workspace.reviewWorkspace')
    return (
      <MobileBottomSheet open tall panelClassName={panelClassName} ariaLabel={title}
        closeLabel={t('common.close')} onClose={() => setReview(undefined)}
        contentClassName={contentClassName}
        title={<div className="flex min-w-0 items-center gap-2">
          <IconButton size="2xl" label={t('mobile.nav.back')} icon={<ChevronLeft size={20} strokeWidth={1.75} />} onClick={() => setReview(undefined)} />
          <span className="truncate">{title}</span>
        </div>}>
        <WorkspaceReviewTab sessionId={sessionId} tab={tab} isPhoneCurrent={isCurrent} />
      </MobileBottomSheet>
    )
  }

  const title = tab.path || t(showChanges ? 'chat.turnChangesCurrentWorkspaceDiff' : 'workspace.launcher.files')
  // The native sheet also links to the full turn history from its changes tab.
  // A healthy paired tree already lists and searches the same workspace.
  const pairedTree = canReview && !showChanges
  const nativeFiles = (
    <Button className="min-h-11" variant="secondary" icon={<FolderInput size={16} />} onClick={() => {
      if (phone !== getPhoneWorkspace() || !phone.connected || (canReview && !isCurrent())) return
      phone.openFiles(sessionId)
    }}>
      {t(canImport ? 'configImport.import' : 'workspace.allFiles')}
    </Button>
  )
  return (
    <MobileBottomSheet
      open
      tall
      ariaLabel={title}
      panelClassName={panelClassName}
      contentClassName={cx(
        contentClassName,
        '[&_[role=group]>button]:min-h-11 [&_[role=group]>button]:min-w-11',
      )}
      closeLabel={t('common.close')}
      onClose={() => useWorkspaceStore.getState().setLayout(sessionId, 'hidden')}
      title={
        <div className="flex min-w-0 items-center gap-2">
          {tab.path && (
            <IconButton size="2xl" label={t(changes ? 'workspace.changedFiles' : 'workspace.files.tree')} icon={<FolderOpen size={20} />}
              onClick={() => { if (isCurrent()) openPhoneWorkspaceFiles(sessionId) }} />
          )}
          <span className="truncate" title={title}>{title}</span>
          {canReview && (
            <Button size="base" className="min-h-11 shrink-0" variant="ghost" icon={<GitCompare size={16} strokeWidth={1.75} />}
              onClick={() => { if (isCurrent()) setReview({ tab, phone }) }}>
              {t('workspace.launcher.review')}
            </Button>
          )}
        </div>
      }
      footer={valid && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1">
          <IconButton size="2xl" label={t('workspace.refresh')} icon={<RefreshCw size={18} />}
            onClick={() => {
              setImportedPath(null)
              setRevision(value => value + 1)
            }} />
          {fileReady && workDir && entry.previewType === 'text' && (
            <IconButton size="2xl" label={t('chat.turnChangesHistoricalSubtitle')} icon={<History size={18} />}
              onClick={() => { if (isCurrent()) setHistory({ tab, phone, workDir }) }} />
          )}
          {fileReady && (
            <IconButton size="2xl" label={t('workspace.addSelectionToChat') + ': ' + tab.path}
              icon={<MessageCirclePlus size={18} />} onClick={() => addToChat({
                kind: 'file', name: basenameOf(tab.path), path: tab.path, isDirectory: false,
              })} />
          )}
          {canShowChanges && (
            <Button variant="ghost" size="base" className="min-h-11" onClick={() => {
              setImportedPath(null)
              setChanges(value => !value)
            }}
              icon={showChanges ? <FolderOpen size={16} strokeWidth={1.75} /> : <FileDiff size={16} strokeWidth={1.75} />}>
              {t(showChanges ? 'workspace.files.tree' : 'workspace.changedFiles')}
            </Button>
          )}
          {((target && textFile) || showChanges) && (
            <PhoneHandoff key={tab.path} sessionId={sessionId} phone={phone} review={showChanges}
              file={target ? { path: tab.path, line: tab.reveal?.line ?? 1 } : undefined} />
          )}
          {target ? (
            <Button className="min-h-11" variant="secondary" icon={<Share2 size={16} />}
              onClick={() => { if (isCurrent()) target.openNative() }}>
              {t('workspace.files.openTitle')}
            </Button>
          ) : !pairedTree && nativeFiles}
        </div>
      )}
    >
      {!valid ? (
        <PanelMessage tone="error" message={t('workspace.document.outsideWorkspace')} />
      ) : tab.path ? (
        <WorkspaceFileTab key={revision} sessionId={sessionId} tab={tab} phone onAddToChat={addToChat}
          allowLineComments={cliReferences && isCurrent()} />
      ) : showChanges ? (
        <PhoneProjectChanges key={`${sessionId}:${revision}`} sessionId={sessionId} phone={phone} />
      ) : (
        <WorkspaceFileTreePane key={revision} sessionId={sessionId} selectedPath={importedPath} phone onAddToChat={addToChat}
          readErrorAction={pairedTree && nativeFiles}
          allowDirectoryReferences={cliReferences && isCurrent()}
          onOpen={path => {
            if (phone !== getPhoneWorkspace()) return
            const file = phoneFileTarget(sessionId, path, workDir)
            if (!file) return reportOpenFailure(path)
            setImportedPath(null)
            file.openFromTree()
          }} />
      )}
    </MobileBottomSheet>
  )
}

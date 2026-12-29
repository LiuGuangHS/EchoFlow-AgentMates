import { useEffect, useState } from 'react'
import { FileDiff, FolderInput, FolderOpen, RefreshCw, Share2 } from 'lucide-react'
import { isPhoneWorkspaceFile } from '../../../../src/shared/phoneWorkspace'
import { sessionsApi, type WorkspaceStatusResult } from '@/api/sessions'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { PanelMessage } from '@/components/workspace/surfaces/PanelMessage'
import { useTranslation } from '@/i18n'
import type { PhoneWorkspace } from '@/lib/phoneWorkspace'
import { canReadPhoneWorkspace, openPhoneWorkspaceFile, openPhoneWorkspaceFiles, phoneFileTarget } from '@/lib/systemFileOpen'
import type { WorkspaceFileTab as FileTab } from '@/lib/workspace/types'
import { useWorkspaceContentStore } from '@/stores/workspaceContentStore'
import { useWorkspaceStore } from '@/stores/workspaceStore'
import { WorkspaceChangedFiles } from './WorkspaceChangedFiles'
import { WorkspaceFileTab } from './WorkspaceFileTab'
import { WorkspaceFileTreePane } from './WorkspaceFileTreePane'

function PhoneProjectChanges({ sessionId, phone }: { sessionId: string; phone: PhoneWorkspace }) {
  const t = useTranslation()
  const [status, setStatus] = useState<WorkspaceStatusResult | null>()
  useEffect(() => {
    const controller = new AbortController()
    void sessionsApi.getWorkspaceStatus(sessionId, controller.signal).then(result => {
      if (!controller.signal.aborted) setStatus(result)
    }).catch(() => {
      if (!controller.signal.aborted) setStatus(null)
    })
    return () => controller.abort()
  }, [sessionId])

  if (status === undefined) return <PanelMessage busy message={t('common.loading')} />
  if (status?.state === 'missing_workdir') return <PanelMessage tone="error" message={t('workspace.review.missingWorkdir')} />
  if (status?.state !== 'ok' || !Array.isArray(status.changedFiles)) {
    return <PanelMessage tone="error" message={t('workspace.loadError')} />
  }
  if (!status.workDir || !canReadPhoneWorkspace(phone, sessionId, status.workDir)) {
    return <PanelMessage tone="error" message={t('workspace.document.outsideWorkspace')} />
  }
  // The phone can have recorded file changes even without a Git repository.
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

/** Only the file resource runs here. The mixed desktop dock also starts a watcher and hosts PTYs. */
export function PhoneWorkspaceFiles({ sessionId, sessionRoot, tab, phone }: {
  sessionId: string
  sessionRoot?: string
  tab: FileTab
  phone: PhoneWorkspace
}) {
  const t = useTranslation()
  const [revision, setRevision] = useState(0)
  const [changes, setChanges] = useState(false)
  const showChanges = !!phone.projectRoot && !tab.path && changes
  const workDir = useWorkspaceContentStore(state => state.statusBySession[sessionId]?.workDir) ?? sessionRoot
  const target = tab.path ? phoneFileTarget(sessionId, tab.path, workDir) : null
  // Restored tabs have not passed through the current host's path checks.
  const valid = tab.path ? target?.relPath === tab.path : canReadPhoneWorkspace(phone, sessionId, workDir)
  const title = tab.path || t(showChanges ? 'chat.turnChangesCurrentWorkspaceDiff' : 'workspace.launcher.files')
  return (
    <MobileBottomSheet
      open
      tall
      ariaLabel={title}
      panelClassName="h-[92dvh] [&>div:first-child_button]:min-h-11 [&>div:first-child_button]:min-w-11"
      contentClassName="flex min-w-0 flex-col"
      closeLabel={t('common.close')}
      onClose={() => useWorkspaceStore.getState().setLayout(sessionId, 'hidden')}
      title={
        <div className="flex min-w-0 items-center gap-2">
          {tab.path && (
            <IconButton size="2xl" label={t(changes ? 'workspace.changedFiles' : 'workspace.files.tree')} icon={<FolderOpen size={20} />}
              onClick={() => openPhoneWorkspaceFiles(sessionId)} />
          )}
          <span className="truncate" title={title}>{title}</span>
        </div>
      }
      footer={valid && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1">
          <IconButton size="2xl" label={t('workspace.refresh')} icon={<RefreshCw size={18} />}
            onClick={() => setRevision(value => value + 1)} />
          {phone.projectRoot && !tab.path && (
            <Button variant="ghost" size="base" className="min-h-11" onClick={() => setChanges(value => !value)}
              icon={showChanges ? <FolderOpen size={16} strokeWidth={1.75} /> : <FileDiff size={16} strokeWidth={1.75} />}>
              {t(showChanges ? 'workspace.files.tree' : 'workspace.changedFiles')}
            </Button>
          )}
          {target ? (
            <Button className="min-h-11" variant="secondary" icon={<Share2 size={16} />} onClick={target.openNative}>
              {t('workspace.files.openTitle')}
            </Button>
          ) : (
            <Button className="min-h-11" variant="secondary" icon={<FolderInput size={16} />} onClick={() => phone.openFiles(sessionId)}>
              {t(phone.projectRoot ? 'configImport.import' : 'workspace.allFiles')}
            </Button>
          )}
        </div>
      )}
    >
      {!valid ? (
        <PanelMessage tone="error" message={t('workspace.document.outsideWorkspace')} />
      ) : tab.path ? (
        <WorkspaceFileTab key={revision} sessionId={sessionId} tab={tab} phone />
      ) : showChanges ? (
        <PhoneProjectChanges key={`${sessionId}:${revision}`} sessionId={sessionId} phone={phone} />
      ) : (
        <WorkspaceFileTreePane key={revision} sessionId={sessionId} selectedPath={null} phone
          onOpen={path => openPhoneWorkspaceFile(sessionId, path)} />
      )}
    </MobileBottomSheet>
  )
}

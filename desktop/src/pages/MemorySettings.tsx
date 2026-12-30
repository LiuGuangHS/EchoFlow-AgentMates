import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, CircleAlert, FileText, Folder, FolderGit2, PencilLine, RefreshCw, RotateCcw, Save, Search } from 'lucide-react'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { EmptyState } from '@/components/ui/EmptyState'
import { SearchField } from '@/components/ui/SearchField'
import { SettingsPageHeader } from '@/components/settings/SettingsSection'
import { getFileNameFromPath } from '@/lib/composerAttachments'
import { MarkdownRenderer } from '../components/markdown/MarkdownRenderer'
import type { MemoryFileSnapshot } from '../api/memory'
import { useTranslation } from '../i18n'
import { cx } from '../lib/cx'
import { formatBytes } from '../lib/formatBytes'
import { getPhoneWorkspace } from '../lib/phoneWorkspace'
import { isTouchH5Document } from '../lib/touchH5'
import { canReloadMemoryProject, useMemoryStore } from '../stores/memoryStore'
import { useSessionStore } from '../stores/sessionStore'
import { useUIStore } from '../stores/uiStore'
import type { MemoryFile, MemoryProject } from '../types/memory'
import type { PreviewLinkTarget } from '@/lib/previewLinkRouter'

const DEFAULT_MEMORY_PATH = 'MEMORY.md'

type PendingDiscard = {
  projectId: string | null
  file: MemoryFileSnapshot
  draft: string
  action: () => void
}

export function MemorySettings() {
  const t = useTranslation()
  const errorId = useId()
  const {
    projects,
    files,
    selectedProjectId,
    selectedAutomatically,
    selectedFile,
    draftContent,
    isLoadingProjects,
    isLoadingFiles,
    isLoadingFile,
    isSaving,
    error,
    lastSavedAt,
    fetchProjects,
    selectProject,
    fetchFiles,
    openFile,
    updateDraft,
    saveFile,
  } = useMemoryStore()
  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const pendingMemoryPath = useUIStore((s) => s.pendingMemoryPath)
  const setPendingMemoryPath = useUIStore((s) => s.setPendingMemoryPath)
  const [resourceQuery, setResourceQuery] = useState('')
  const [expandedProjectId, setExpandedProjectId] = useState<string | null>(null)
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set())
  const [isEditing, setIsEditing] = useState(false)
  const [pendingDiscard, setPendingDiscard] = useState<PendingDiscard | null>(null)

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId),
    [activeSessionId, sessions],
  )
  const workspace = getPhoneWorkspace()
  const touch = !!workspace || isTouchH5Document()
  const draftDir = useUIStore(state => workspace && state.newSessionDraft?.workDir)
  const activeCwd = activeSession?.workDir || draftDir || workspace?.projectRoot || activeSession?.projectPath || undefined
  const selectedProject = projects.find((project) => project.id === selectedProjectId) ?? null
  const isDirty = Boolean(selectedFile && draftContent !== selectedFile.content)
  const requestDiscard = useCallback((action: () => void) => {
    if (isSaving) return
    if (!isDirty || !selectedFile) {
      action()
    } else {
      setPendingDiscard({ projectId: selectedProjectId, file: selectedFile, draft: draftContent, action })
    }
  }, [draftContent, isDirty, isSaving, selectedFile, selectedProjectId])

  const confirmDiscard = () => {
    setPendingDiscard(null)
    const current = useMemoryStore.getState()
    if (
      !pendingDiscard || current.isSaving || useUIStore.getState().pendingMemoryPath ||
      current.selectedProjectId !== pendingDiscard.projectId ||
      current.selectedFile !== pendingDiscard.file ||
      current.draftContent !== pendingDiscard.draft
    ) return
    pendingDiscard.action()
  }
  const filteredProjects = useMemo(
    () => filterProjects(projects, resourceQuery, selectedProjectId, files),
    [files, projects, resourceQuery, selectedProjectId],
  )
  const filteredFiles = useMemo(
    () => filterFiles(files, resourceQuery),
    [files, resourceQuery],
  )
  const fileTree = useMemo(
    () => buildMemoryFileTree(filteredFiles),
    [filteredFiles],
  )
  const previewContent = stripMarkdownFrontmatter(draftContent)
  const selectedFilePath = selectedFile?.path ?? null

  useEffect(() => {
    setPendingDiscard(null)
    void fetchProjects(activeCwd, { followCurrent: !!workspace })
  }, [activeCwd, fetchProjects, workspace])

  // A retained automatic selection needs a fresh lookup even at the same cwd.
  // Check the live store too: the preceding effect starts the lookup in this commit.
  const listProjectId = selectedAutomatically && isLoadingProjects ? null : selectedProjectId
  useEffect(() => {
    if (!listProjectId || !canReloadMemoryProject(useMemoryStore.getState(), listProjectId)) return
    void fetchFiles(listProjectId)
  }, [fetchFiles, listProjectId])

  useEffect(() => {
    if (!selectedProjectId) return
    setExpandedProjectId(selectedProjectId)
  }, [selectedProjectId])

  useEffect(() => {
    // The store survives leaving Settings. Resume a retained phone draft on return.
    const current = useMemoryStore.getState()
    setIsEditing(touch && !!current.selectedFile && current.draftContent !== current.selectedFile.content)
  }, [selectedFilePath, selectedProjectId, touch])

  useEffect(() => {
    if (!selectedProjectId || selectedFile || isLoadingFiles || isLoadingFile || isLoadingProjects) return
    const current = useMemoryStore.getState()
    if (pendingMemoryPath || error || current.isLoadingFiles || !canReloadMemoryProject(current, selectedProjectId)) return
    const firstFile = files[0]
    if (firstFile) {
      void openFile(selectedProjectId, firstFile.path)
    }
  }, [error, files, isLoadingFile, isLoadingFiles, isLoadingProjects, openFile, pendingMemoryPath, selectedFile, selectedProjectId])

  useEffect(() => {
    if (!pendingMemoryPath || isLoadingProjects || useMemoryStore.getState().isLoadingProjects) return
    if (pendingDiscard || isSaving) return
    const target = resolveMemoryFileTarget(projects, pendingMemoryPath)
    // Consume this request before starting I/O. A late read must never
    // acknowledge another chat link or trigger a second open on rerender.
    setPendingMemoryPath(null)
    if (!target) return
    requestDiscard(() => {
      const latest = resolveMemoryFileTarget(useMemoryStore.getState().projects, pendingMemoryPath)
      if (latest?.projectId !== target.projectId || latest.path !== target.path) return
      if (selectedProjectId !== target.projectId) selectProject(target.projectId)
      void openFile(target.projectId, target.path)
    })
  }, [
    isLoadingProjects,
    isSaving,
    openFile,
    pendingDiscard,
    pendingMemoryPath,
    projects,
    requestDiscard,
    selectProject,
    selectedProjectId,
    setPendingMemoryPath,
  ])

  const handleRefresh = () => requestDiscard(async () => {
    const lookup = fetchProjects(activeCwd)
    if (!selectedProjectId) return
    if (selectedAutomatically) {
      // The list effect follows the validated project. Only reread the body
      // if the same file and draft still own the refresh after the lookup.
      if (!(await lookup)) return
      const current = useMemoryStore.getState()
      if (!current.selectedAutomatically || !canReloadMemoryProject(current, selectedProjectId) || current.isLoadingFile ||
          current.selectedFile !== selectedFile || current.draftContent !== draftContent) return
    } else {
      void fetchFiles(selectedProjectId)
    }
    if (selectedFile) void openFile(selectedProjectId, selectedFile.path)
  })

  const handleProjectToggle = (projectId: string) => {
    if (projectId === selectedProjectId) {
      setExpandedProjectId(expandedProjectId === projectId ? null : projectId)
      return
    }
    requestDiscard(() => {
      if (!useMemoryStore.getState().projects.some(project => project.id === projectId)) return
      setExpandedProjectId(projectId)
      selectProject(projectId)
    })
  }

  const handleFileOpen = (path: string) => {
    if (!selectedProjectId) return
    requestDiscard(() => {
      const currentFiles = useMemoryStore.getState().files
      if (currentFiles !== files && !currentFiles.some(file => file.path === path)) return
      void openFile(selectedProjectId, path)
    })
  }

  const handleSave = async () => {
    if (!selectedFile || isSaving || pendingDiscard) return
    if (!isDirty) {
      setIsEditing(false)
      return
    }
    const saved = await saveFile()
    const current = useMemoryStore.getState()
    if (
      saved &&
      !current.isSaving &&
      current.selectedProjectId === selectedProjectId &&
      current.selectedFile?.path === selectedFile.path &&
      current.draftContent === current.selectedFile.content
    ) {
      setIsEditing(false)
    }
  }

  useEffect(() => {
    if (!isEditing || !selectedFile) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 's') return
      event.preventDefault()
      void handleSave()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  })

  const handlePreviewLinkClick = (href: PreviewLinkTarget): boolean => {
    if (!selectedProjectId || !selectedFile) return false
    const targetPath = resolveMarkdownMemoryLink(
      href,
      selectedFile.path,
      selectedProject?.memoryDir,
      files,
    )
    if (!targetPath || targetPath === selectedFile.path) return false
    handleFileOpen(targetPath)
    return true
  }

  const toggleFolder = (path: string) => {
    setCollapsedFolders((previous) => {
      const next = new Set(previous)
      if (next.has(path)) {
        next.delete(path)
      } else {
        next.add(path)
      }
      return next
    })
  }

  const forceExpandFiles = Boolean(resourceQuery.trim())

  const resetEdit = (close: boolean) => {
    if (!selectedFile) return
    const reset = () => {
      updateDraft(selectedFile.content)
      if (close) setIsEditing(false)
    }
    if (touch) requestDiscard(reset)
    else reset()
  }

  const touchButton = touch ? 'min-h-11 min-w-11' : undefined
  const memoryDirectory = selectedProject?.memoryDir && (
    <code
      title={selectedProject.memoryDir}
      className={cx(
        'block min-w-0 font-mono text-[11px]',
        touch ? 'select-text whitespace-pre-wrap [overflow-wrap:anywhere]' : 'truncate',
      )}
    >
      {selectedProject.memoryDir}
    </code>
  )
  const fileActions = selectedFile && (isEditing ? (
    <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={touchButton}
        disabled={isSaving}
        onClick={() => resetEdit(true)}
      >
        {t('common.cancel')}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={touchButton}
        disabled={!isDirty || isSaving}
        onClick={() => resetEdit(false)}
        icon={<RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />}
      >
        {t('settings.memory.revert')}
      </Button>
      <Button
        type="button"
        variant="primary"
        size="sm"
        className={touchButton}
        loading={isSaving}
        onClick={() => void handleSave()}
        icon={<Save size={14} strokeWidth={1.75} aria-hidden="true" />}
      >
        {t('common.save')}
      </Button>
    </div>
  ) : (
    <Button
      type="button"
      variant={touch ? 'ghost' : 'secondary'}
      size="sm"
      className={touchButton}
      aria-label={t('settings.memory.edit')}
      title={t('settings.memory.edit')}
      onClick={() => setIsEditing(true)}
      icon={<PencilLine size={14} strokeWidth={1.75} aria-hidden="true" />}
    >
      {t('settings.memory.edit')}
    </Button>
  ))
  const touchToolbar = touch && (
    <div className="sticky top-0 z-[var(--z-sticky)] flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-sidebar)] py-1 pl-4 pr-2 text-xs text-[var(--color-text-tertiary)]">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="font-medium text-[var(--color-text-secondary)]">
          {isEditing ? t('settings.memory.editor') : t('settings.memory.preview')}
        </span>
        <span aria-hidden="true" className="h-[3px] w-[3px] rounded-full bg-[var(--color-text-tertiary)]" />
        {isEditing ? <span>Markdown</span> : <span>{t('settings.memory.rendered')}</span>}
      </div>
      {fileActions}
    </div>
  )
  const errorAlert = error && (
    <div id={errorId} role="alert" className={cx(
      'flex items-start gap-2 rounded-[var(--radius-md)] bg-[var(--color-error-container)] px-3 py-2 text-xs leading-[1.5] text-[var(--color-on-error-container)]',
      !touch && 'mt-6',
    )}>
      <CircleAlert size={14} strokeWidth={1.75} className="mt-px shrink-0" aria-hidden="true" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
    </div>
  )

  return (
    <div className={cx('min-w-0', !touch && '@container')}>
      <SettingsPageHeader
        title={t('settings.memory.title')}
        description={t('settings.memory.description')}
        action={(
          <Button
            type="button"
            variant={touch ? 'secondary' : 'ghost'}
            size="base"
            className={touchButton}
            onClick={handleRefresh}
            disabled={isSaving}
            loading={isLoadingProjects || isLoadingFiles || isLoadingFile}
            icon={<RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />}
          >
            {t('settings.memory.refresh')}
          </Button>
        )}
      />

      {!touch && errorAlert}

      <div className={cx(
        'grid min-w-0 grid-cols-[minmax(0,1fr)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]',
        touch
          ? 'mt-6 overflow-clip rounded-[var(--radius-lg)]'
          : 'mt-4 h-[calc(100vh_-_240px)] min-h-[28rem] grid-rows-[clamp(10rem,28vh,14rem)_minmax(0,1fr)] overflow-hidden rounded-[var(--radius-md)] @[600px]:min-h-[20rem] @[600px]:grid-cols-[clamp(13rem,26%,15rem)_minmax(0,1fr)] @[600px]:grid-rows-1',
      )}>
        <aside
          aria-label={t('settings.memory.resourceManager')}
          className={cx(
            'flex min-h-0 min-w-0 flex-col border-b border-[var(--color-border)] bg-[var(--color-surface-sidebar)]',
            touch ? 'max-h-[clamp(12rem,38dvh,18rem)]' : '@[600px]:border-b-0 @[600px]:border-r',
          )}
        >
          <div className={cx('flex shrink-0 items-center justify-between gap-2 px-3', touch ? 'h-10' : 'h-9')}>
            <h3 className="truncate text-xs font-semibold text-[var(--color-text-secondary)]">
              {t('settings.memory.resourceManager')}
            </h3>
            {isLoadingProjects ? (
              <span className="shrink-0 text-[11px] text-[var(--color-text-tertiary)]">{t('common.loading')}</span>
            ) : null}
          </div>
          <div className="shrink-0 px-2 pb-2">
            <SearchField
              value={resourceQuery}
              onChange={setResourceQuery}
              label={t('settings.memory.resourceSearchPlaceholder')}
              placeholder={t('settings.memory.resourceSearchPlaceholder')}
              clearLabel={t('settings.memory.clearSearch')}
              size={touch ? 'xl' : 'sm'}
              className={touch ? undefined : 'text-ellipsis'}
              containerClassName={touch ? '[&_button]:min-h-11 [&_button]:min-w-11 [&_input]:pr-14' : undefined}
            />
          </div>
          <div className={cx('min-h-0 min-w-0 overflow-y-auto px-2 pb-2', touch ? 'flex-auto' : 'flex-1')}>
            {projects.length === 0 && !isLoadingProjects ? (
              <EmptyState icon={<FolderGit2 size={18} strokeWidth={1.75} />} description={t('settings.memory.emptyProjects')} variant="plain" size="sm" />
            ) : filteredProjects.length === 0 ? (
              <EmptyState icon={<Search size={18} strokeWidth={1.75} />} description={t('settings.memory.noProjectMatches')} variant="plain" size="sm" />
            ) : (
              <fieldset disabled={isSaving} className="flex min-w-0 flex-col gap-px">
                {filteredProjects.map((project) => {
                  const isExpanded = project.id === expandedProjectId
                  const isSelected = project.id === selectedProjectId
                  const visibleFileTree = isSelected ? fileTree : []
                  return (
                    <ProjectTreeRow
                      key={project.id}
                      touch={touch}
                      project={project}
                      expanded={isExpanded}
                      active={isSelected}
                      loading={isSelected && isLoadingFiles}
                      fileTree={visibleFileTree}
                      activePath={selectedFile?.path ?? null}
                      collapsedFolders={collapsedFolders}
                      forceExpanded={forceExpandFiles}
                      onToggle={() => handleProjectToggle(project.id)}
                      onToggleFolder={toggleFolder}
                      onFileSelect={file => handleFileOpen(file.path)}
                      emptyText={t('settings.memory.emptyFiles')}
                    />
                  )
                })}
              </fieldset>
            )}
          </div>
        </aside>

        <section className={cx('flex min-h-0 min-w-0 flex-col', !touch && 'overflow-hidden')}>
          <div className={cx(
            'flex shrink-0 border-b border-[var(--color-border)]',
            touch ? 'min-h-[52px] flex-col items-start gap-1 px-4 py-2.5' : 'flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2',
          )}>
            <div className={cx('flex min-w-0 items-center gap-2', touch ? 'w-full flex-wrap' : 'flex-1 basis-36')}>
              <h3
                className={cx('text-sm font-semibold text-[var(--color-text-primary)]', touch ? '[overflow-wrap:anywhere]' : 'truncate')}
                title={touch ? undefined : selectedFile?.path}
              >
                {selectedFile?.path ? getFileNameFromPath(selectedFile.path) : t('settings.memory.noFileSelected')}
              </h3>
              <span role="status" className="shrink-0 empty:hidden">
                {isSaving && !touch ? (
                  <Badge tone="info">{t('settings.general.leanModeSaving')}</Badge>
                ) : isDirty ? (
                  <Badge tone="warning">{t('settings.memory.unsaved')}</Badge>
                ) : lastSavedAt && <Badge tone="success">{t('settings.memory.saved')}</Badge>}
              </span>
            </div>
            {!touch && fileActions}
            <div className={cx(
              'flex w-full min-w-0 text-[var(--color-text-tertiary)]',
              touch ? 'flex-col gap-1' : 'items-center justify-between gap-3',
            )}>
              {touch && selectedProject?.memoryDir ? (
                <details key={selectedProject.memoryDir} className="min-w-0 text-[13px] text-[var(--color-text-secondary)]">
                  <summary className="min-h-11 cursor-pointer truncate py-3 leading-5 focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]">
                    {getFileNameFromPath(selectedProject.label)}
                  </summary>
                  {memoryDirectory}
                </details>
              ) : memoryDirectory || (
                <p className="truncate text-xs">{t('settings.memory.selectProject')}</p>
              )}
              {selectedFile && (
                <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
                  <span>{formatBytes(selectedFile.bytes)}</span>
                  {selectedFile.updatedAt && (
                    <>
                      <span aria-hidden="true" className="h-[3px] w-[3px] rounded-full bg-[var(--color-text-tertiary)]" />
                      <span>{formatDate(selectedFile.updatedAt)}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {touch && !isEditing && errorAlert}
          {selectedFile ? (
            <div className={cx('flex min-h-0 min-w-0 flex-col', !touch && 'flex-1 overflow-hidden')}>
              {touchToolbar}
              {isEditing ? (
                <>
                  {touch && errorAlert}
                  <textarea
                    autoFocus={!touch}
                    aria-label={t('settings.memory.editor')}
                    aria-describedby={error ? errorId : undefined}
                    value={draftContent}
                    onChange={(event) => updateDraft(event.target.value)}
                    spellCheck={false}
                    className={cx(
                      'w-full resize-none overflow-auto bg-transparent font-mono text-[13px] leading-6 text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)]',
                      touch
                        ? 'h-[clamp(10rem,calc(var(--touch-h5-viewport-height,100dvh)_-_16rem),34rem)] scroll-mt-24 px-5 py-4'
                        : 'min-h-0 flex-1 px-4 py-3 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]',
                    )}
                  />
                </>
              ) : (
                <div
                  role="region"
                  aria-label={t('settings.memory.preview')}
                  tabIndex={touch ? undefined : 0}
                  className={cx(
                    'min-h-0 min-w-0 overflow-auto [overflow-wrap:anywhere]',
                    touch
                      ? 'max-h-[65dvh] px-4 py-5'
                      : 'flex-1 px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]',
                  )}
                >
                  <MarkdownRenderer
                    content={previewContent || ' '}
                    variant="document"
                    onLinkClick={handlePreviewLinkClick}
                  />
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 items-center justify-center p-8">
              <EmptyState icon={<FileText size={18} strokeWidth={1.75} />} description={isLoadingFile ? t('common.loading') : t('settings.memory.selectFile')} variant="plain" size="sm" />
            </div>
          )}
        </section>
      </div>
      <ConfirmDialog
        open={!!pendingDiscard}
        title={t('settings.memory.discardUnsavedConfirm')}
        body={(
          <p className="text-sm text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
            {selectedProject?.label}<br />{pendingDiscard?.file.path}
          </p>
        )}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('voice.composer.discard')}
        onClose={() => setPendingDiscard(null)}
        onConfirm={confirmDiscard}
      />
    </div>
  )
}

const TREE_ROW_BASE =
  'flex w-full min-w-0 items-center gap-1.5 rounded-[var(--radius-sm)] pr-2 text-left text-[13px] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)] disabled:opacity-50 motion-reduce:transition-none'
const TREE_ROW_IDLE =
  'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)]'
const TREE_ROW_ACTIVE =
  'bg-[var(--color-surface-selected)] font-medium text-[var(--color-text-primary)]'

function treeRowClass(touch: boolean, active = false) {
  return cx(
    TREE_ROW_BASE,
    touch ? 'min-h-11 py-1.5' : 'h-7',
    active ? TREE_ROW_ACTIVE : TREE_ROW_IDLE,
  )
}

function treeLabelClass(touch: boolean) {
  return cx('min-w-0 flex-1', touch ? '[overflow-wrap:anywhere]' : 'truncate')
}

function ProjectTreeRow({
  touch,
  project,
  expanded,
  active,
  loading,
  fileTree,
  activePath,
  collapsedFolders,
  forceExpanded,
  onToggle,
  onToggleFolder,
  onFileSelect,
  emptyText,
}: {
  touch: boolean
  project: MemoryProject
  expanded: boolean
  active: boolean
  loading: boolean
  fileTree: MemoryTreeNode[]
  activePath: string | null
  collapsedFolders: Set<string>
  forceExpanded: boolean
  onToggle: () => void
  onToggleFolder: (path: string) => void
  onFileSelect: (file: MemoryFile) => void
  emptyText: string
}) {
  const t = useTranslation()
  const display = projectDisplayName(project.label)
  return (
    <div>
      <button
        type="button"
        data-testid="memory-project-row"
        onClick={onToggle}
        title={project.label}
        aria-expanded={expanded}
        aria-label={t('settings.memory.toggleFolder', { name: display })}
        className={cx(treeRowClass(touch, active && (touch || !expanded)), touch ? 'pl-2' : 'pl-1 font-medium')}
      >
        {!touch && (
          <ChevronRight
            size={12}
            strokeWidth={1.75}
            className={cx('shrink-0 text-[var(--color-text-tertiary)]', expanded && 'rotate-90')}
            aria-hidden="true"
          />
        )}
        <Folder
          size={14}
          strokeWidth={1.75}
          className={`shrink-0 ${active ? 'text-[var(--color-brand)]' : 'text-[var(--color-text-tertiary)]'}`}
          aria-hidden="true"
        />
        <span className={treeLabelClass(touch)}>{display}</span>
        {!project.exists ? (
          <span className="shrink-0 text-[11px] font-normal text-[var(--color-text-tertiary)]">{t('settings.memory.missing')}</span>
        ) : null}
      </button>

      {expanded ? (
        <div className={cx('my-0.5 flex min-w-0 flex-col gap-px border-l border-[var(--color-border)]', touch ? 'ml-[15px] pl-1.5' : 'ml-2.5 pl-1')}>
          {loading ? (
            <div className="px-2 py-1.5 text-xs text-[var(--color-text-tertiary)]">{t('common.loading')}</div>
          ) : fileTree.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-[var(--color-text-tertiary)]">{emptyText}</div>
          ) : (
            fileTree.map((node) => (
              <MemoryTreeRow
                key={node.id}
                touch={touch}
                node={node}
                depth={1}
                activePath={activePath}
                collapsedFolders={collapsedFolders}
                forceExpanded={forceExpanded}
                onToggleFolder={onToggleFolder}
                onFileSelect={onFileSelect}
              />
            ))
          )}
        </div>
      ) : null}
    </div>
  )
}

function FileRow({
  touch,
  file,
  active,
  onSelect,
  indent,
}: {
  touch: boolean
  file: MemoryFile
  active: boolean
  onSelect: () => void
  indent: number
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={active ? 'true' : undefined}
      title={touch ? undefined : file.path}
      style={{ paddingLeft: 6 + indent }}
      className={treeRowClass(touch, active)}
    >
      <FileText
        size={14}
        strokeWidth={1.75}
        className={`shrink-0 ${active ? 'text-[var(--color-brand)]' : 'text-[var(--color-text-tertiary)]'}`}
        aria-hidden="true"
      />
      <span className={treeLabelClass(touch)}>{file.title}</span>
    </button>
  )
}

function MemoryTreeRow({
  touch,
  node,
  depth,
  activePath,
  collapsedFolders,
  forceExpanded,
  onToggleFolder,
  onFileSelect,
}: {
  touch: boolean
  node: MemoryTreeNode
  depth: number
  activePath: string | null
  collapsedFolders: Set<string>
  forceExpanded: boolean
  onToggleFolder: (path: string) => void
  onFileSelect: (file: MemoryFile) => void
}) {
  const t = useTranslation()
  const indent = Math.min(depth - 1, 4) * 12
  if (node.kind === 'file') {
    return (
      <FileRow
        touch={touch}
        file={node.file}
        active={node.file.path === activePath}
        indent={indent}
        onSelect={() => onFileSelect(node.file)}
      />
    )
  }

  const isCollapsed = !forceExpanded && collapsedFolders.has(node.path)
  return (
    <div>
      <button
        type="button"
        onClick={() => onToggleFolder(node.path)}
        aria-expanded={!isCollapsed}
        aria-label={t('settings.memory.toggleFolder', { name: node.name })}
        title={touch ? undefined : node.path}
        className={treeRowClass(touch)}
        style={{ paddingLeft: 2 + indent }}
      >
        {isCollapsed
          ? <ChevronRight size={12} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
          : <ChevronDown size={12} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />}
        <Folder size={14} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" aria-hidden="true" />
        <span className={treeLabelClass(touch)}>{node.name}</span>
      </button>
      {!isCollapsed ? (
        <div className={cx('flex min-w-0 flex-col gap-px', touch ? 'my-0.5' : 'mt-px')}>
          {node.children.map((child) => (
            <MemoryTreeRow
              key={child.id}
              touch={touch}
              node={child}
              depth={depth + 1}
              activePath={activePath}
              collapsedFolders={collapsedFolders}
              forceExpanded={forceExpanded}
              onToggleFolder={onToggleFolder}
              onFileSelect={onFileSelect}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function normalizeSearch(value: string): string {
  return value.toLowerCase().replace(/\\/g, '/').replace(/\/+/g, '/').trim()
}

function filterProjects(
  projects: MemoryProject[],
  query: string,
  selectedProjectId: string | null,
  selectedProjectFiles: MemoryFile[],
): MemoryProject[] {
  const normalized = normalizeSearch(query)
  if (!normalized) return projects
  return projects.filter((project) =>
    normalizeSearch(`${project.label} ${project.memoryDir} ${project.id}`).includes(normalized) ||
    (project.id === selectedProjectId && selectedProjectFiles.some((file) =>
      normalizeSearch(`${file.title} ${file.path} ${file.description ?? ''} ${file.type ?? ''}`).includes(normalized),
    )),
  )
}

function filterFiles(files: MemoryFile[], query: string): MemoryFile[] {
  const normalized = normalizeSearch(query)
  if (!normalized) return files
  return files.filter((file) =>
    normalizeSearch(`${file.title} ${file.path} ${file.description ?? ''} ${file.type ?? ''}`).includes(normalized),
  )
}

function projectDisplayName(label: string): string {
  const normalized = label.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
  return parts[0] ?? label
}

function stripMarkdownFrontmatter(content: string): string {
  if (!content.startsWith('---')) return content
  const end = content.indexOf('\n---', 3)
  if (end < 0) return content
  const after = content.indexOf('\n', end + 4)
  return after < 0 ? '' : content.slice(after + 1).trimStart()
}

function normalizeFsPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '')
}

function resolveMemoryFileTarget(projects: MemoryProject[], absolutePath: string): { projectId: string; path: string } | null {
  const target = normalizeFsPath(absolutePath)
  for (const project of projects) {
    const memoryDir = normalizeFsPath(project.memoryDir)
    if (!memoryDir) continue
    if (target === memoryDir) {
      return { projectId: project.id, path: DEFAULT_MEMORY_PATH }
    }
    if (target.startsWith(`${memoryDir}/`)) {
      return {
        projectId: project.id,
        path: target.slice(memoryDir.length + 1),
      }
    }
  }
  return null
}

function resolveMarkdownMemoryLink(
  href: PreviewLinkTarget,
  currentPath: string,
  projectMemoryDir: string | undefined,
  files: MemoryFile[],
): string | null {
  const rawHref = typeof href === 'string' ? safeDecodeUriComponent(href.trim()) : href.path
  if (!rawHref || rawHref.startsWith('#')) return null

  let target = rawHref
  try {
    const url = new URL(rawHref)
    if (url.protocol !== 'file:') return null
    target = url.pathname
  } catch {
    if (/^[a-z][a-z\d+.-]*:/i.test(rawHref)) return null
  }

  if (typeof href === 'string') target = stripMarkdownLinkSuffix(target)
  if (!target || !target.endsWith('.md')) return null

  const absoluteTarget = normalizeFsPath(target)
  const memoryDir = projectMemoryDir ? normalizeFsPath(projectMemoryDir) : ''
  if (memoryDir) {
    if (absoluteTarget === memoryDir) return DEFAULT_MEMORY_PATH
    if (absoluteTarget.startsWith(`${memoryDir}/`)) {
      return findMemoryFileByPath(files, absoluteTarget.slice(memoryDir.length + 1))
    }
  }

  if (target.startsWith('/')) return null

  const currentParts = currentPath.split('/').filter(Boolean)
  const baseParts = currentParts.slice(0, -1)
  const resolvedParts: string[] = []
  for (const part of [...baseParts, ...target.split('/')]) {
    if (!part || part === '.') continue
    if (part === '..') {
      resolvedParts.pop()
      continue
    }
    resolvedParts.push(part)
  }

  return findMemoryFileByPath(files, resolvedParts.join('/'))
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function stripMarkdownLinkSuffix(value: string): string {
  return value.split('#')[0]?.split('?')[0]?.trim() ?? ''
}

function findMemoryFileByPath(files: MemoryFile[], path: string): string | null {
  const normalized = normalizeFsPath(path)
  return files.find((file) => normalizeFsPath(file.path) === normalized)?.path ?? null
}

type MemoryTreeNode =
  | {
      kind: 'folder'
      id: string
      name: string
      path: string
      fileCount: number
      children: MemoryTreeNode[]
    }
  | {
      kind: 'file'
      id: string
      name: string
      path: string
      file: MemoryFile
    }

type MutableFolderNode = Extract<MemoryTreeNode, { kind: 'folder' }>

function buildMemoryFileTree(files: MemoryFile[]): MemoryTreeNode[] {
  const root: MutableFolderNode = {
    kind: 'folder',
    id: '__root__',
    name: '__root__',
    path: '',
    fileCount: 0,
    children: [],
  }

  const folders = new Map<string, MutableFolderNode>([['', root]])
  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean)
    let parent = root
    parts.slice(0, -1).forEach((part, index) => {
      const folderPath = parts.slice(0, index + 1).join('/')
      let folder = folders.get(folderPath)
      if (!folder) {
        folder = {
          kind: 'folder',
          id: `folder:${folderPath}`,
          name: part,
          path: folderPath,
          fileCount: 0,
          children: [],
        }
        folders.set(folderPath, folder)
        parent.children.push(folder)
      }
      folder.fileCount += 1
      parent = folder
    })
    parent.children.push({
      kind: 'file',
      id: `file:${file.path}`,
      name: parts[parts.length - 1] ?? file.name,
      path: file.path,
      file,
    })
  }

  sortMemoryTree(root.children)
  return root.children
}

function sortMemoryTree(nodes: MemoryTreeNode[]): void {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
    const aIndex = a.kind === 'file' ? a.file.isIndex : false
    const bIndex = b.kind === 'file' ? b.file.isIndex : false
    if (aIndex !== bIndex) return aIndex ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  })
  for (const node of nodes) {
    if (node.kind === 'folder') sortMemoryTree(node.children)
  }
}

function formatDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

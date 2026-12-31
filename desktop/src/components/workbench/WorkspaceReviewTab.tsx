import { Button } from '@/components/ui/Button'
import { WorkspaceMenuItem } from '@/components/workbench/WorkspaceMenuItem'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Circle,
  Check,
  CircleAlert,
  CircleCheck,
  Copy,
  Eye,
  ExternalLink,
  FolderClosed,
  FolderOpen,
  FolderX,
  Columns2,
  History,
  List,
  ListFilter,
  Plus,
  RefreshCw,
  Undo2,
  WrapText,
} from 'lucide-react'
import { Badge } from '@/components/ui/Badge'
import { IconButton } from '@/components/ui/IconButton'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { CopyButton } from '@/components/ui/CopyButton'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ActionDialog } from '@/components/ui/ActionDialog'
import { Input } from '@/components/ui/Input'
import { TextArea } from '@/components/ui/TextArea'
import { SearchField } from '@/components/ui/SearchField'
import { Spinner } from '@/components/ui/Spinner'
import { useDismissable } from '@/hooks/useDismissable'
import { useTranslation } from '../../i18n'
import { isPhoneWorkspaceFile } from '../../../../src/shared/phoneWorkspace'
import { copyTextToClipboard } from '@/lib/clipboard'
import { phoneFileTarget, reportOpenFailure } from '@/lib/systemFileOpen'
import { cx } from '@/lib/cx'
import { formatBytes } from '../../lib/formatBytes'
import { isImeComposing, pickerInputHandlers } from '../../lib/ime'
import { useUIStore } from '@/stores/uiStore'
import { useWorkspaceChatContextStore } from '@/stores/workspaceChatContextStore'
import type { WorkspaceDiffCommentSelection, WorkspaceDiffDraft } from '@/components/workspace/WorkspaceDiffSurface'
import type { WorkspaceDiffMode } from '@/components/workspace/workspaceDiffLayout'
import { WorkspaceDiffSurface, WORKSPACE_PREVIEW_LINE_LIMIT } from '../workspace/WorkspaceDiffSurface'
import { PanelMessage } from '../workspace/surfaces/PanelMessage'
import { WorkspaceTreeSidebar } from '@/components/workbench/WorkspaceTreeSidebar'
import { GitReviewStatus } from '@/components/workbench/GitReviewStatus'
import { parseWorkspaceDiff } from '@/components/workspace/workspaceDiffModel'
import { splitReviewHunks } from '@/lib/workspace/reviewHunks'
import { workspaceOpen } from '@/lib/workspace/openTarget'
import { needsReview, reviewLocation, type WorkspaceReviewNote } from '@/lib/workspace/reviewNote'
import { useMenuKeyboard } from './menuKeyboard'
import { useRovingTree } from './treeKeyboard'
import { useWorkspaceReviewRefresh } from '@/lib/workspace/useWorkspaceReviewRefresh'
import { isIndexOnlyReviewFile, useWorkspaceReviewStore, type WorkspaceReviewDiff, type WorkspaceReviewRevertConfirmation } from '../../stores/workspaceReviewStore'
import { isWorkspaceVisible, useWorkspaceStore } from '../../stores/workspaceStore'
import {
  DEFAULT_REVIEW_SOURCE,
  reviewSourceKey,
  type WorkspaceFileTab,
  type WorkspaceReviewSource,
  type WorkspaceReviewTab as WorkspaceReviewTabModel,
} from '../../lib/workspace/types'
import type { ReviewFile } from '../../api/review'

const SOURCE_OPTIONS: readonly WorkspaceReviewSource[] = [
  { kind: 'unstaged' },
  { kind: 'staged' },
  { kind: 'uncommitted' },
]

export type WorkspaceReviewTabProps = {
  active?: boolean
  sessionId: string
  /** Branch offered in the comparison picker, when the repo reports one. */
  defaultBranchRef?: string | null
} & (
  | { tab: WorkspaceReviewTabModel; isPhoneCurrent?: never }
  | { tab: WorkspaceFileTab; isPhoneCurrent: () => boolean }
)

/** One row of the change tree: a directory group, or a changed file. */
type ChangeRow = {
  path: string
  name: string
  depth: number
  isDirectory: boolean
  expanded: boolean
  file?: ReviewFile
}

type ChangeGroup = {
  name: string
  path: string
  directories: Map<string, ChangeGroup>
  files: ReviewFile[]
}

function emptyGroup(name: string, path: string): ChangeGroup {
  return { name, path, directories: new Map(), files: [] }
}

/**
 * Group the changed files by directory.
 *
 * A flat list of basenames cannot tell two `index.ts` apart, which is exactly
 * the shape a change set tends to have. The reference groups by directory, and
 * so does this.
 */
function buildChangeRows(files: readonly ReviewFile[], collapsed: ReadonlySet<string>): ChangeRow[] {
  const root = emptyGroup('', '')

  for (const file of files) {
    const segments = file.path.split('/')
    segments.pop()
    let group = root
    let prefix = ''
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment
      const existing = group.directories.get(segment) ?? emptyGroup(segment, prefix)
      group.directories.set(segment, existing)
      group = existing
    }
    group.files.push(file)
  }

  const rows: ChangeRow[] = []
  const walk = (group: ChangeGroup, depth: number) => {
    for (const directory of group.directories.values()) {
      const expanded = !collapsed.has(directory.path)
      rows.push({
        path: directory.path,
        name: directory.name,
        depth,
        isDirectory: true,
        expanded,
      })
      if (expanded) walk(directory, depth + 1)
    }
    for (const file of group.files) {
      rows.push({
        path: file.path,
        name: file.path.split('/').pop() ?? file.path,
        depth,
        isDirectory: false,
        expanded: false,
        file,
      })
    }
  }
  walk(root, 0)
  return rows
}

/**
 * The one-letter Git status shown in the change tree, coloured by what it
 * means for the reader: green adds, amber edits, red removals.
 */
function changeLetter(file: ReviewFile, untracked: boolean): { letter: string; tone: string } {
  if (untracked) return { letter: 'U', tone: 'text-[var(--color-success)]' }
  switch (file.status) {
    case 'added':
    case 'copied':
      return { letter: 'A', tone: 'text-[var(--color-success)]' }
    case 'deleted':
      return { letter: 'D', tone: 'text-[var(--color-error)]' }
    case 'renamed':
      return { letter: 'R', tone: 'text-[var(--color-info)]' }
    default:
      return { letter: file.staged && !file.unstaged ? 'S' : 'M', tone: 'text-[var(--color-warning)]' }
  }
}

/** Split a path so the ellipsis can eat the front and leave the filename whole. */
function splitForStartTruncation(value: string): { head: string; tail: string } {
  const cut = value.lastIndexOf('/')
  if (cut < 0) return { head: '', tail: value }
  return { head: value.slice(0, cut), tail: value.slice(cut + 1) }
}

function useSourceLabel() {
  const t = useTranslation()
  return useCallback((source: WorkspaceReviewSource) => {
    switch (source.kind) {
      case 'unstaged':
        return t('workspace.review.sourceUnstaged')
      case 'staged':
        return t('workspace.review.sourceStaged')
      case 'uncommitted':
        return t('workspace.review.sourceUncommitted')
      case 'branch':
        return t('workspace.review.sourceBranch', { ref: source.baseRef })
      case 'turn':
        return t('workspace.review.sourceTurn')
      case 'commit':
        return t('workspace.review.sourceCommit', { sha: source.commit.slice(0, 8) })
    }
  }, [t])
}

/**
 * Git review: an explicit comparison, its change tree, and real index and
 * working-tree operations.
 *
 * Every write carries the snapshot the user was looking at. A `stale` answer
 * means nothing was applied — the banner asks for a refresh rather than
 * retrying, because a silent retry would apply a hunk to content that has
 * changed since it was read.
 */
export function WorkspaceReviewTab({
  sessionId,
  tab,
  defaultBranchRef,
  active = true,
  isPhoneCurrent,
}: WorkspaceReviewTabProps) {
  const t = useTranslation()
  const sourceLabel = useSourceLabel()
  // Android keeps the file tab active. Its comparison belongs to this opening of the sheet.
  const phone = tab.kind === 'file'
  const [phoneSource, setPhoneSource] = useState<WorkspaceReviewSource>(DEFAULT_REVIEW_SOURCE)
  const [phonePath, setPhonePath] = useState<string | null>(null)
  const phoneRead = useRef<AbortController | null>(null)
  const [diffMode, setDiffMode] = useState<WorkspaceDiffMode>('unified')
  const [wrapLines, setWrapLines] = useState(phone)
  // Expansion is an in-memory reading preference, scoped to the comparison.
  // Viewed files default to closed but can still be reopened without unmarking.
  const [openByScope, setOpenByScope] = useState<Record<string, Record<string, boolean>>>({})
  const [treeOpen, setTreeOpen] = useState(true)
  const [filter, setFilter] = useState('')
  const [sourceMenuOpen, setSourceMenuOpen] = useState(false)
  const [refEditor, setRefEditor] = useState<'branch' | 'commit' | null>(null)
  const [refValue, setRefValue] = useState('')
  const [refError, setRefError] = useState<string | null>(null)
  const [refSubmitting, setRefSubmitting] = useState(false)
  const pendingRefLookup = useRef<WorkspaceReviewSource | null>(null)
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingRevert, setPendingRevert] = useState<{
    scope: string
    paths: string[]
    confirmation: WorkspaceReviewRevertConfirmation
  } | null>(null)
  const [operationError, setOperationError] = useState<string | null>(null)
  const sourceMenuRef = useRef<HTMLDivElement>(null)
  const sourceTriggerRef = useRef<HTMLButtonElement>(null)
  const sectionRefs = useRef(new Map<string, HTMLElement>())
  const locatedRequest = useRef<string | null>(null)
  const fieldIds = useId()

  const source = phone ? phoneSource : tab.source
  const entry = useWorkspaceReviewStore((state) => state.getEntry(sessionId, source))
  const readable = entry.status?.state === 'ok' && !entry.error
  useWorkspaceReviewRefresh(sessionId, source, active && (!phone || readable), isPhoneCurrent)
  const reviewScope = JSON.stringify([sessionId, tab.id, reviewSourceKey(source)])
  const sessionNotes = useWorkspaceChatContextStore(state => phone ? undefined : state.reviewNotesBySession[sessionId])
  const notes = useMemo(() => sessionNotes?.filter(note => reviewSourceKey(note.source) === reviewSourceKey(source)) ?? [], [sessionNotes, source])
  const focus = useWorkspaceChatContextStore(state => !phone && state.reviewFocus?.sessionId === sessionId ? state.reviewFocus : null)
  const [reveal, setReveal] = useState<{ id: string; version: number; scope: string } | null>(null)
  const revealed = reveal?.scope === reviewScope ? notes.find(note => note.id === reveal.id && note.version === reveal.version) : undefined
  // A status refresh can unmount every file. Drafts live only in this comparison.
  const drafts = useMemo(() => new Map<string, WorkspaceDiffDraft>(), [reviewScope])
  useEffect(() => {
    setRefEditor(null)
    setRefSubmitting(false)
    return () => { pendingRefLookup.current = null }
  }, [active, reviewScope])
  const setFileOpen = useCallback((path: string, open: boolean | undefined) => {
    setOpenByScope(current => {
      if (current[reviewScope]?.[path] === open) return current
      const overrides = { ...current[reviewScope] }
      if (open === undefined) delete overrides[path]
      else overrides[path] = open
      return { ...current, [reviewScope]: overrides }
    })
  }, [reviewScope])
  const selectedPath = phone ? null : tab.selectedPath
  const load = useWorkspaceReviewStore((state) => state.load)
  const loadDiff = useWorkspaceReviewStore((state) => state.loadDiff)
  const writing = useWorkspaceReviewStore((state) => state.isWriting(sessionId))
  const writable = !phone && !entry.readOnly
  const canRevert = active && writable && !writing && !entry.stale && !entry.loading &&
    entry.error === null && entry.status?.state === 'ok'
  const discard = canRevert && pendingRevert?.scope === reviewScope ? pendingRevert : null
  const { deletePaths = [], revertPaths = [] } = discard?.confirmation.plan ?? {}

  // Leaving a review or refreshing it ends the decision, even on a return
  // to the same tab. Loading an individual diff does not change the status.
  useLayoutEffect(() => {
    setPendingRevert(null)
  }, [reviewScope, canRevert, entry.status])

  const closeSourceMenu = useCallback(() => setSourceMenuOpen(false), [])
  const changeSource = (next: WorkspaceReviewSource) => {
    if (!phone) return useWorkspaceStore.getState().setReviewSource(sessionId, tab.id, next)
    if (!isPhoneCurrent?.()) return
    setFilter('')
    setPhonePath(null)
    if (reviewSourceKey(next) !== reviewSourceKey(source)) setPhoneSource(next)
  }
  const closeRefEditor = useCallback(() => {
    setRefEditor(null)
    sourceTriggerRef.current?.focus()
  }, [])

  const editRef = (kind: 'branch' | 'commit') => {
    setRefValue(kind === 'branch'
      ? source.kind === 'branch' ? source.baseRef : defaultBranchRef ?? ''
      : source.kind === 'commit' ? source.commit : '')
    setRefError(null)
    setSourceMenuOpen(false)
    setRefEditor(kind)
  }

  const submitRef = async () => {
    if (!refEditor || refSubmitting || (phone && !isPhoneCurrent?.())) return
    const value = refValue.trim()
    if (!value) {
      setRefError(t('workspace.review.refRequired'))
      return
    }
    if (phone && refEditor === 'commit' && !/^[0-9a-f]{4,64}$/i.test(value)) {
      setRefError(t('workspace.review.refUnavailable'))
      return
    }
    const nextSource: WorkspaceReviewSource = refEditor === 'branch'
      ? { kind: 'branch', baseRef: value }
      : { kind: 'commit', commit: value }
    pendingRefLookup.current = nextSource
    setRefSubmitting(true)
    setRefError(null)
    try {
      // The existing status endpoint resolves and validates Git refs. Keep the
      // current comparison visible until the requested one can actually load.
      const store = useWorkspaceReviewStore.getState()
      await store.load(sessionId, nextSource, { force: true, signal: phoneRead.current?.signal })
      if (pendingRefLookup.current !== nextSource || (phone && !isPhoneCurrent?.())) return
      const result = store.getEntry(sessionId, nextSource)
      if (result.error || result.status?.state !== 'ok' || (phone && result.stale)) {
        setRefError(phone ? t('workspace.review.refUnavailable') : result.error ?? t('workspace.review.refUnavailable'))
        return
      }
      changeSource(nextSource)
      closeRefEditor()
    } finally {
      if (pendingRefLookup.current === nextSource) {
        pendingRefLookup.current = null
        setRefSubmitting(false)
      }
    }
  }

  useDismissable({
    open: sourceMenuOpen,
    refs: [sourceMenuRef, sourceTriggerRef],
    onDismiss: closeSourceMenu,
    stopEscapePropagation: phone,
  })

  const handleSourceMenuKeyDown = useMenuKeyboard({
    open: sourceMenuOpen,
    menuRef: sourceMenuRef,
    triggerRef: sourceTriggerRef,
    onClose: closeSourceMenu,
  })

  useEffect(() => {
    if (phone) {
      if (!isPhoneCurrent?.()) return
      const controller = new AbortController()
      phoneRead.current = controller
      void load(sessionId, source, { signal: controller.signal })
      return () => {
        controller.abort()
        phoneRead.current = null
        if (source.kind !== 'turn') useWorkspaceReviewStore.getState().clearGitReview(sessionId, source)
      }
    }
    const saved = useWorkspaceStore.getState().getTab(sessionId, tab.id)
    if (saved?.kind === 'review' && saved.viewedPaths) useWorkspaceReviewStore.getState().restoreViewed(sessionId, source, saved.viewedPaths, saved.viewedSnapshot)
    void load(sessionId, source)
  }, [load, sessionId, source, tab.id, phone, isPhoneCurrent])

  useEffect(() => {
    if (!phone && entry.status && !entry.loading) useWorkspaceStore.getState().setReviewViewedPaths(sessionId, tab.id, entry.viewedPaths, entry.viewedSnapshot ?? undefined)
  }, [entry.status, entry.loading, entry.viewedPaths, entry.viewedSnapshot, sessionId, tab.id, phone])

  const files = useMemo(() => {
    if (!phone) return entry.status?.files ?? []
    if (!readable || !entry.status) return []
    return entry.status.files.filter(file => isPhoneWorkspaceFile(sessionId, file?.path) &&
      (file.oldPath === undefined || isPhoneWorkspaceFile(sessionId, file.oldPath)))
  }, [entry.status, phone, readable, sessionId])
  const writableFiles = writable ? files.filter(file => !file.sessionOnly) : []
  const untracked = useMemo(() => new Set(phone && !readable ? [] : entry.status?.untracked ?? []), [entry.status, phone, readable])
  const canRevertInBulk = (file: ReviewFile) => !untracked.has(file.path) && !isIndexOnlyReviewFile(source, file)

  const phoneActionsDisabled = phone && (!active || entry.loading || entry.stale)
  const isCurrentPhoneReview = () => {
    const current = useWorkspaceReviewStore.getState().getEntry(sessionId, source)
    return active && isPhoneCurrent?.() && current.status === entry.status &&
      !current.error && !current.loading && !current.stale
  }
  const copyPhonePath = async (path: string) => {
    if (!isCurrentPhoneReview()) return
    const copied = await copyTextToClipboard(path)
    if (!isCurrentPhoneReview()) return
    useUIStore.getState().addToast({
      type: copied ? 'success' : 'error',
      message: t(copied ? 'common.copied' : 'common.copyFailed'),
    })
  }
  const toggleViewed = (path: string) => {
    if (phone && !isCurrentPhoneReview()) return
    const store = useWorkspaceReviewStore.getState()
    store.toggleViewed(sessionId, source, path)
    // The phone keeps its one open patch and owns no persistent review tab.
    if (phone) return
    // Use the viewed mark as the default so a new snapshot reopens the file.
    setFileOpen(path, undefined)
    const updated = store.getEntry(sessionId, source)
    useWorkspaceStore.getState().setReviewViewedPaths(sessionId, tab.id, updated.viewedPaths, updated.viewedSnapshot ?? undefined)
  }

  const requestRevert = (path?: string) => {
    const store = useWorkspaceReviewStore.getState()
    if (!canRevert || pendingRevert || store.getEntry(sessionId, source).status !== entry.status) return
    const paths = path === undefined
      ? writableFiles.filter(canRevertInBulk).map(file => file.path)
      : [path]
    const confirmation = store.prepareRevert(sessionId, source, paths)
    if (!confirmation || (path === undefined && confirmation.plan.deletePaths.length)) return
    setOperationError(null)
    setPendingRevert({ scope: reviewScope, paths, confirmation })
  }

  /**
   * The typed query narrows the content; the change-tree selection does not.
   *
   * Selecting a file used to filter every other section out of the panel, which
   * turned "take me to this file" into "hide the rest of the review" — the diff
   * above and below the selection is most of what a review is for. Spec §4.3
   * asks for 单文件定位: locate it, keep it mounted next to its neighbours.
   */
  const visibleFiles = useMemo(() => {
    const query = filter.trim().toLowerCase()
    return query ? files.filter((file) => file.path.toLowerCase().includes(query)) : files
  }, [files, filter])

  // Requested per section as it scrolls into view. Fetching every file on mount
  // meant a 200-file review issued 200 requests at once, each spawning several
  // `git` processes.
  const requestDiff = useCallback((file: ReviewFile) => {
    if (file.binary || file.conflicted || file.statsTruncated) return
    if (phone) {
      if (isPhoneCurrent?.() && phoneRead.current) {
        void loadDiff(sessionId, source, file.path, file.oldPath, phoneRead.current.signal)
      }
      return
    }
    void loadDiff(sessionId, source, file.path, file.oldPath)
  }, [loadDiff, sessionId, source, phone, isPhoneCurrent])

  const locate = useCallback((path: string) => {
    setFileOpen(path, true)
    // jsdom implements no scrolling at all, and a section can be unmounted by
    // an in-flight filter, so both the node and the method are optional.
    const section = sectionRefs.current.get(path)
    section?.scrollIntoView?.({ block: 'start' })
    return !!section
  }, [setFileOpen])

  useEffect(() => {
    if (!selectedPath) {
      locatedRequest.current = null
      return
    }
    const request = JSON.stringify([sessionId, tab.id, reviewSourceKey(source), selectedPath])
    if (locatedRequest.current !== request && locate(selectedPath)) locatedRequest.current = request
  }, [locate, selectedPath, entry.status, visibleFiles, sessionId, source, tab.id])

  const runWrite = useCallback(async (
    operation: 'stage' | 'unstage' | 'revert',
    paths: string[],
    confirmation?: WorkspaceReviewRevertConfirmation,
  ) => {
    setOperationError(null)
    const result = await useWorkspaceReviewStore.getState()[operation](sessionId, source, paths, confirmation)
    if (result.state === 'refused') {
      // A refusal used to be a silent `null`: the button moved and nothing
      // happened, with no way to tell whether it had worked.
      if (result.refusal === 'no_paths') return
      setOperationError(t(result.refusal === 'no_snapshot'
        ? 'workspace.review.refusedNoSnapshot'
        : 'workspace.review.readOnlySource'))
      return
    }
    if (result.state === 'stale') return
    const failed = result.results.filter((item) => !item.ok)
    if (failed.length > 0) {
      setOperationError(t('workspace.review.failed', {
        reason: failed.map((item) => `${item.path}: ${item.error ?? ''}`).join('; '),
      }))
    }
  }, [sessionId, source, t])

  const sourceOptions = useMemo(() => (
    defaultBranchRef
      ? [...SOURCE_OPTIONS, { kind: 'branch', baseRef: defaultBranchRef } as WorkspaceReviewSource]
      : SOURCE_OPTIONS
  ), [defaultBranchRef])

  const changeRows = useMemo(
    () => phone ? [] : buildChangeRows(visibleFiles, collapsedDirs),
    [phone, collapsedDirs, visibleFiles],
  )

  const toggleDirectory = useCallback((path: string) => {
    setCollapsedDirs((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }, [])

  const selectFile = useCallback((path: string) => {
    // Always select rather than toggle: with the content no longer filtered,
    // clicking a row again means "take me back there".
    useWorkspaceStore.getState().setReviewSelectedPath(sessionId, tab.id, path)
    locate(path)
  }, [locate, sessionId, tab.id])

  const locateNote = useCallback((note: WorkspaceReviewNote) => {
    setFilter('')
    setReveal({ id: note.id, version: note.version, scope: reviewScope })
    selectFile(note.path)
  }, [reviewScope, selectFile])

  const handledFocus = useRef<typeof focus>(null)
  useEffect(() => {
    if (!active || !focus || handledFocus.current === focus) return
    const target = notes.find(note => note.id === focus.id && note.version === focus.version)
    if (!target) return
    handledFocus.current = focus
    locateNote(target)
  }, [active, focus, locateNote, notes])

  const {
    activePath,
    handleKeyDown: handleTreeKeyDown,
    registerRow,
    setFocusedPath,
  } = useRovingTree(changeRows, {
    selectedPath,
    onActivate: (row) => {
      if (row.isDirectory) toggleDirectory(row.path)
      else selectFile(row.path)
    },
    onToggleDirectory: (row) => toggleDirectory(row.path),
  })

  if (phone && !isPhoneCurrent?.()) return <PanelMessage tone="error" message={t('workspace.review.refUnavailable')} />

  const totals = phone && !readable ? undefined : entry.status?.totals
  const hiddenPaths = phone && readable && files.length < (entry.status?.files.length ?? 0)
  const refField = (
    <Input
      label={t(refEditor === 'branch' ? 'workspace.review.branchReference' : 'workspace.review.commitReference')}
      value={refValue}
      placeholder={refEditor === 'branch' ? 'feature/base' : phone ? 'a1b2c3d' : 'HEAD~1'}
      error={refError ?? undefined}
      size={phone ? 'xl' : 'lg'}
      disabled={refSubmitting}
      autoComplete="off"
      spellCheck={false}
      onChange={event => { setRefValue(event.target.value); setRefError(null) }}
      {...pickerInputHandlers({
        onKeyDown: event => {
          if (event.key !== 'Enter') return
          event.preventDefault()
          void submitRef()
        },
      })}
    />
  )
  const fileFilter = (
    <SearchField
      value={filter}
      onChange={setFilter}
      size={phone ? 'xl' : 'sm'}
      icon={<ListFilter size={14} strokeWidth={1.75} aria-hidden="true" />}
      label={t('workspace.review.filterFiles')}
      placeholder={t('workspace.review.filterFiles')}
      clearLabel={t('workspace.clearFilter')}
      data-testid="workspace-review-filter"
    />
  )

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        data-testid="workspace-review-toolbar"
        className={cx('flex shrink-0 items-center gap-2 border-b border-[var(--color-border)] pl-3 pr-2',
          phone ? 'flex-wrap py-1' : 'h-10')}
      >
        <span className={phone ? 'relative min-w-0 flex-1' : 'relative shrink-0'}>
          <Button
            ref={sourceTriggerRef}
            variant="secondary" size={phone ? 'base' : 'sm'}
            className={phone ? 'min-h-11 max-w-full' : undefined}
            data-testid="workspace-review-source"
            /*
              `aria-label` used to sit here and overrode the visible text, so
              the control announced "Comparison" and never which comparison.
              Labelling by reference keeps both halves.
            */
            aria-labelledby={`${fieldIds}-source-label ${fieldIds}-source-value`}
            aria-haspopup="menu"
            aria-expanded={sourceMenuOpen}
            onClick={() => setSourceMenuOpen((open) => !open)}
          >
            <span id={`${fieldIds}-source-label`} className="sr-only">
              {t('workspace.review.sourceLabel')}
            </span>
            <span id={`${fieldIds}-source-value`} className={phone ? 'truncate' : undefined}>{sourceLabel(source)}</span>
            <ChevronDown size={12} strokeWidth={2} aria-hidden="true" className="text-[var(--color-text-tertiary)]" />
          </Button>
          {sourceMenuOpen ? (
            <div
              ref={sourceMenuRef}
              role="menu"
              aria-label={t('workspace.review.sourceLabel')}
              onKeyDown={handleSourceMenuKeyDown}
              className={cx(
                'absolute left-0 z-[var(--z-dropdown)] min-w-[200px] rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-1 shadow-[var(--shadow-dropdown)]',
                phone ? 'top-full max-h-[50dvh] max-w-[85vw] overflow-auto [&>button]:min-h-11' : 'top-8 overflow-hidden',
              )}
            >
              {sourceOptions.map((option) => {
                const current = reviewSourceKey(option) === reviewSourceKey(source)
                return (
                  <WorkspaceMenuItem
                    key={`${option.kind}-${'baseRef' in option ? option.baseRef : ''}`}
                    current={current}
                    onSelect={() => {
                      setSourceMenuOpen(false)
                      changeSource(option)
                    }}
                    label={
                      <>
                        <span className="min-w-0 flex-1 truncate">{sourceLabel(option)}</span>
                        {current ? <Check size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-brand)]" /> : null}
                      </>
                    }
                  />
                )
              })}
              <div role="separator" className="-mx-1 my-1 border-t border-[var(--color-border)]" />
              {(['branch', 'commit'] as const).map(kind => (
                <WorkspaceMenuItem
                  key={kind}
                  onSelect={() => editRef(kind)}
                  label={<span className="min-w-0 flex-1 truncate">{t(kind === 'branch' ? 'workspace.review.compareBranch' : 'workspace.review.viewCommit')}</span>}
                />
              ))}
            </div>
          ) : null}
        </span>

        {!phone && <ActionDialog
          open={refEditor !== null}
          onClose={closeRefEditor}
          title={t(refEditor === 'branch' ? 'workspace.review.compareBranch' : 'workspace.review.viewCommit')}
          width={420}
          loading={refSubmitting}
          body={refField}
          actions={[
            { label: t('common.cancel'), onClick: closeRefEditor },
            { label: t('workspace.review.compare'), onClick: submitRef, variant: 'primary', loading: refSubmitting },
          ]}
        />}

        {totals ? (
          <span className={cx('flex shrink-0 items-center gap-2 text-[12px]', phone && 'order-last w-full flex-wrap')}>
            <span className="font-mono tabular-nums">
              <span className="text-[var(--color-diff-added-text)]">+{totals.additions}</span>
              {' '}
              <span className="text-[var(--color-diff-removed-text)]">-{totals.deletions}</span>
            </span>
            <span data-testid="workspace-review-file-count" className="text-[var(--color-text-tertiary)]">
              {t('workspace.review.fileCount', { count: totals.files })}
            </span>
          </span>
        ) : null}
        {entry.status?.source?.resolvedBase && entry.status.git?.headSha !== null && (!phone || readable) ? (
          <span className={cx('min-w-0 truncate font-mono text-[11px] text-[var(--color-text-tertiary)]', phone && 'order-last')}>
            {t('workspace.review.resolvedBase', {
              ref: entry.status.source.resolvedBase.slice(0, 10),
            })}
          </span>
        ) : null}

        <span className="ml-auto flex shrink-0 items-center gap-1">
          {!phone && <SegmentedControl<WorkspaceDiffMode>
            size="sm"
            label={t('workspace.review.diffLayout')}
            value={diffMode}
            onChange={setDiffMode}
            items={[
              { value: 'unified', title: t('workspace.review.unified'), icon: <List size={14} strokeWidth={1.75} aria-hidden="true" />, label: <span className="sr-only">{t('workspace.review.unified')}</span> },
              { value: 'split', title: t('workspace.review.split'), icon: <Columns2 size={14} strokeWidth={1.75} aria-hidden="true" />, label: <span className="sr-only">{t('workspace.review.split')}</span> },
            ]}
          />}
          <IconButton icon={<WrapText size={14} strokeWidth={1.75} />} label={t(wrapLines ? 'workspace.review.disableWrap' : 'workspace.review.enableWrap')} pressed={wrapLines} size={phone ? '2xl' : 'sm'} tone="muted" onClick={() => setWrapLines(wrap => !wrap)} />
          {!phone && <IconButton icon={treeOpen ? <FolderOpen size={14} strokeWidth={1.75} /> : <FolderClosed size={14} strokeWidth={1.75} />} label={t('workspace.files.toggleTree')} size="sm" tone="muted" pressed={treeOpen} onClick={() => setTreeOpen(open => !open)} />}
          <IconButton
            icon={<RefreshCw size={14} strokeWidth={1.75} />}
            label={t('workspace.review.refresh')}
            size={phone ? '2xl' : 'sm'}
            tone="muted"
            data-testid="workspace-review-refresh"
            onClick={() => {
              if (phone && !isPhoneCurrent?.()) return
              void load(sessionId, source, { force: true, signal: phoneRead.current?.signal })
            }}
          />
        </span>
      </div>

      {phone && refEditor && (
        <div className="shrink-0 space-y-2 border-b border-[var(--color-border)] p-3" onKeyDown={event => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            if (!refSubmitting && !isImeComposing(event.nativeEvent)) closeRefEditor()
          }
        }}>
          {refField}
          <div className="flex flex-wrap justify-end gap-2">
            <Button className="min-h-11" variant="secondary" disabled={refSubmitting} onClick={closeRefEditor}>{t('common.cancel')}</Button>
            <Button className="min-h-11" variant="primary" loading={refSubmitting} onClick={submitRef}>{t('workspace.review.compare')}</Button>
          </div>
        </div>
      )}
      {entry.status?.git && (!phone || readable) && (
        <GitReviewStatus
          key={sessionId}
          sessionId={sessionId}
          head={phone ? { ...entry.status.git, repository: null } : entry.status.git}
          active={active && !phone}
        />
      )}
      {phone && !refEditor && (files.length > 1 || filter.length > 0) && <div className="shrink-0 px-2 pt-2">{fileFilter}</div>}
      {hiddenPaths && <PanelMessage compact tone="error" message={t('workspace.document.outsideWorkspace')} />}
      {entry.status?.partial && (!phone || readable) && (
        <p role="status" className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-warning-container)] px-3 py-1.5 text-[12px] text-[var(--color-on-warning-container)]">
          {t('workspace.review.git.partial')}
        </p>
      )}
      <div className="relative flex min-h-0 flex-1">
        <div className="relative flex min-w-0 flex-1 flex-col">
          {notes.length > 0 && (
            <ReviewNotes
              key={reviewScope}
              sessionId={sessionId}
              notes={notes}
              focus={focus}
              onLocate={locateNote}
            />
          )}
          {entry.stale ? (
            <p
              role="alert"
              data-testid="workspace-review-stale"
              className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-warning-container)] px-3 py-1.5 text-[12px] text-[var(--color-on-warning-container)]"
            >
              {entry.refreshFailed
                ? t('workspace.files.refreshFailed', { reason: t('workspace.review.refUnavailable') })
                : t('workspace.review.stale')}
            </p>
          ) : null}
          {operationError ? (
            <p
              role="alert"
              className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-error-container)] px-3 py-1.5 text-[12px] text-[var(--color-on-error-container)]"
            >
              {operationError}
            </p>
          ) : null}
          {entry.lastDeletedPaths.length > 0 ? (
            <p
              role="status"
              className="shrink-0 border-b border-[var(--color-border)] bg-[var(--color-warning-container)] px-3 py-1.5 text-[12px] text-[var(--color-on-warning-container)]"
            >
              {t('workspace.review.revertDeleted', {
                count: entry.lastDeletedPaths.length,
                path: entry.lastBackupDir ?? '',
              })}
            </p>
          ) : null}
          {entry.lastBackupDir ? (
            <p className="shrink-0 border-b border-[var(--color-border)] px-3 py-1.5 text-[12px] text-[var(--color-text-tertiary)]">
              {t('workspace.review.backupSaved', { path: entry.lastBackupDir })}
            </p>
          ) : null}

          {/* The cards scroll vertically here; each card's diff scrolls sideways
              on its own so a long line never pushes the card frames apart. */}
          <div className={cx('flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden', phone ? 'gap-2 p-2' : 'gap-3 p-3 pb-20')}>
            {entry.loading && !entry.status ? (
              <div className="flex items-center justify-center py-8">
                <Spinner size={18} label={t('common.loading')} />
              </div>
            ) : entry.status?.state === 'not_git_repo' ? (
              <PanelMessage icon={FolderX} message={t('workspace.review.notGitRepo')} />
            ) : entry.status?.state === 'missing_workdir' ? (
              <PanelMessage icon={FolderX} tone="error" message={t('workspace.review.missingWorkdir')} />
            ) : entry.status?.state === 'no_head' ? (
              <PanelMessage icon={History} message={t('workspace.review.noHead')} />
            ) : phone && !readable ? (
              <PanelMessage icon={CircleAlert} tone="error" message={t('workspace.review.refUnavailable')} />
            ) : entry.error && !(source.kind === 'turn' && entry.status?.partial && entry.error === entry.status.error) ? (
              <PanelMessage icon={CircleAlert} tone="error" message={source.kind === 'turn' ? t('workspace.review.historyUnavailable') : entry.error} />
            ) : visibleFiles.length === 0 && (entry.status?.partial || hiddenPaths) ? null : visibleFiles.length === 0 ? (
              <PanelMessage icon={CircleCheck} message={t('workspace.review.empty')} />
            ) : (
              visibleFiles.map((file) => (
                <ReviewFileSection
                  key={`${reviewScope}:${file.path}`}
                  file={file}
                  phone={phone}
                  diffMode={diffMode}
                  wrapLines={wrapLines}
                  open={phone ? phonePath === file.path : openByScope[reviewScope]?.[file.path] ?? !entry.viewedPaths.includes(file.path)}
                  onToggleOpen={() => {
                    if (phone) setPhonePath(current => current === file.path ? null : file.path)
                    else setFileOpen(file.path, !(openByScope[reviewScope]?.[file.path] ?? !entry.viewedPaths.includes(file.path)))
                  }}
                  onOpenFile={line => {
                    if (!phone) return workspaceOpen.file(sessionId, file.path, { line, preview: false })
                    if (!active || !isPhoneCurrent?.()) return
                    const target = phoneFileTarget(sessionId, file.path, undefined, { line })
                    if (!target) return reportOpenFailure(file.path)
                    target.openFromTree()
                  }}
                  onAddComment={(selection, note) => useWorkspaceChatContextStore.getState().addReference(sessionId, {
                    kind: 'code-comment', path: file.path, name: file.path.split('/').pop() ?? file.path,
                    source, snapshot: entry.status?.snapshot, oldPath: file.oldPath,
                    diffSide: selection.side, lineStart: selection.lineStart, lineEnd: selection.lineEnd,
                    hunkId: `${reviewSourceKey(source)}:${selection.hunkId}`, quote: selection.quote, note,
                    ...(source.kind === 'turn' ? { messageId: source.turnKey } : {}),
                  })}
                  registerSection={(node) => {
                    if (node) sectionRefs.current.set(file.path, node)
                    else sectionRefs.current.delete(file.path)
                  }}
                  untracked={untracked.has(file.path)}
                  writable={writable && !file.sessionOnly && !entry.stale && !entry.loading}
                  source={source}
                  viewed={entry.viewedPaths.includes(file.path)}
                  snapshot={entry.status?.snapshot}
                  reveal={revealed?.path === file.path && reveal ? { note: revealed, request: reveal } : undefined}
                  drafts={drafts}
                  patch={entry.diffsByPath[file.path]}
                  diffLoading={entry.diffLoadingByPath[file.path] === true}
                  onReachedView={() => requestDiff(file)}
                  onStage={() => { void runWrite('stage', [file.path]) }}
                  onUnstage={() => { void runWrite('unstage', [file.path]) }}
                  onRevert={canRevert ? () => requestRevert(file.path) : undefined}
                  onHunk={async (patch) => {
                    const result = await useWorkspaceReviewStore.getState()[source.kind === 'staged' ? 'unstageHunk' : 'stageHunk'](sessionId, source, patch)
                    if (result.state !== 'stale' && result.state !== 'refused' && result.error) setOperationError(result.error)
                  }}
                  onCopyPath={phone && !phoneActionsDisabled ? copyPhonePath : undefined}
                  onToggleViewed={phoneActionsDisabled ? undefined : () => toggleViewed(file.path)}
                />
              ))
            )}
          </div>

          {/* Keep labelled bulk actions over the preview; scrolling code retains
              the full canvas height and the change tree remains unobstructed. */}
          {writable && writableFiles.length > 0 ? (
            <div
              data-testid="workspace-review-bulk-bar"
              className="absolute bottom-4 left-1/2 z-[var(--z-sticky)] flex w-max max-w-[calc(100%-16px)] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-full border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-[3px] shadow-[var(--shadow-dropdown)]"
            >
              {source.kind !== 'staged' ? (
                <Button
                  variant="ghost" size="sm"
                  className="shrink-0 whitespace-nowrap"
                  data-testid="workspace-review-revert-all"
                  disabled={!canRevert || !writableFiles.some(canRevertInBulk)}
                  onClick={() => requestRevert()}
                  icon={<Undo2 size={14} strokeWidth={1.75} aria-hidden="true" />}
                >
                  {t('workspace.review.revertAll')}
                </Button>
              ) : null}
              <Button
                variant="ghost" size="sm"
                className="shrink-0 whitespace-nowrap"
                data-testid={source.kind === 'staged' ? 'workspace-review-unstage-all' : 'workspace-review-stage-all'}
                disabled={entry.stale || entry.loading}
                onClick={() => { void runWrite(source.kind === 'staged' ? 'unstage' : 'stage', writableFiles.map((file) => file.path)) }}
                icon={<Plus size={14} strokeWidth={1.75} aria-hidden="true" />}
              >
                {t(source.kind === 'staged' ? 'workspace.review.unstageAll' : 'workspace.review.stageAll')}
              </Button>
            </div>
          ) : null}
        </div>

        {!phone && <WorkspaceTreeSidebar open={treeOpen} onOpenChange={setTreeOpen}>
          <div className="flex min-h-0 flex-1 flex-col border-l border-[var(--color-border)]">
          <div className="shrink-0 px-2 pb-2 pt-2.5">
            {fileFilter}
          </div>
          <div
            className="min-h-0 flex-1 overflow-auto px-2 pb-2"
            role="tree"
            aria-label={t('workspace.review.changeTree')}
          >
            {changeRows.map((row) => {
              const selected = !row.isDirectory && selectedPath === row.path
              return (
                <div
                  key={row.path}
                  ref={registerRow(row.path)}
                  role="treeitem"
                  tabIndex={row.path === activePath ? 0 : -1}
                  aria-level={row.depth + 1}
                  aria-expanded={row.isDirectory ? row.expanded : undefined}
                  aria-selected={row.isDirectory ? undefined : selected}
                  // The selection locates a section rather than filtering the
                  // panel, so it is "the one you are looking at", not "the one
                  // shown".
                  aria-current={selected ? 'true' : undefined}
                  data-testid={row.isDirectory
                    ? `workspace-review-dir-${row.path}`
                    : `workspace-review-file-${row.path}`}
                  onFocus={() => setFocusedPath(row.path)}
                  onClick={() => {
                    setFocusedPath(row.path)
                    if (row.isDirectory) toggleDirectory(row.path)
                    else selectFile(row.path)
                  }}
                  onKeyDown={(event) => handleTreeKeyDown(event, row)}
                  style={{ paddingLeft: 2 + row.depth * 16 }}
                  className={[
                    'flex h-[26px] cursor-default items-center gap-1.5 rounded-[var(--radius-xs)] pr-1.5 text-left text-[12px] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]',
                    selected
                      ? 'bg-[var(--color-surface-selected)] font-medium text-[var(--color-text-primary)]'
                      : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)]',
                  ].join(' ')}
                >
                  {row.isDirectory ? (
                    <>
                      <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-[var(--color-text-tertiary)]">
                        {row.expanded
                          ? <ChevronDown size={12} strokeWidth={2} aria-hidden="true" />
                          : <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />}
                      </span>
                      {row.expanded
                        ? <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />
                        : <FolderClosed size={14} strokeWidth={1.75} aria-hidden="true" className="shrink-0 text-[var(--color-text-tertiary)]" />}
                    </>
                  ) : row.file ? (() => {
                    const { letter, tone } = changeLetter(row.file, untracked.has(row.file.path))
                    return (
                      <span data-testid={`workspace-review-status-${row.path}`} className={`flex w-3.5 shrink-0 justify-center font-mono text-[11px] font-medium ${tone}`}>
                        {letter}
                      </span>
                    )
                  })() : null}
                  <span className="min-w-0 flex-1 truncate" title={row.path}>
                    {row.name}
                  </span>
                  {row.file?.conflicted ? (
                    <Circle size={8} aria-hidden="true" className="shrink-0 fill-[var(--color-error)] text-[var(--color-error)]" />
                  ) : null}
                </div>
              )
            })}
          </div>
          </div>
        </WorkspaceTreeSidebar>}
      </div>

      {!phone && <ConfirmDialog
        open={discard !== null}
        onClose={() => setPendingRevert(null)}
        onConfirm={async () => {
          setPendingRevert(null)
          const workspace = useWorkspaceStore.getState()
          const current = workspace.getActiveTab(sessionId, tab.dock)
          if (!discard || !isWorkspaceVisible(workspace.getSession(sessionId)) ||
              current?.kind !== 'review' || current.id !== tab.id || reviewSourceKey(current.source) !== reviewSourceKey(source)) return
          await runWrite('revert', discard.paths, discard.confirmation)
        }}
        title={deletePaths.length > 0
          ? t('workspace.review.revertDeleteTitle')
          : t('workspace.review.revertTitle')}
        body={deletePaths.length > 0
          ? [
              t('workspace.review.revertDeleteBody', { count: deletePaths.length }),
              t('workspace.review.revertDeleteList', { paths: deletePaths.join(', ') }),
              revertPaths.length > 0
                ? t('workspace.review.revertTrackedBody', { count: revertPaths.length })
                : '',
            ].filter(Boolean).join('\n')
          : [
              t('workspace.review.revertBody', { count: revertPaths.length }),
              t('workspace.review.revertUntrackedWarning'),
            ].join('\n')}
        confirmLabel={t('workspace.review.revert')}
        cancelLabel={t('common.cancel')}
        confirmVariant="danger"
      />}
    </div>
  )
}

function ReviewNotes({ sessionId, notes, focus, onLocate }: {
  sessionId: string
  notes: WorkspaceReviewNote[]
  focus: { id: string; version: number } | null
  onLocate: (note: WorkspaceReviewNote) => void
}) {
  const t = useTranslation()
  const panel = useRef<HTMLDetailsElement>(null)
  const target = useRef<HTMLLIElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const restoreRow = useRef<number | null>(null)
  const snapshotLabel = useMemo(() => {
    const counts = new Map<string, number>()
    for (const snapshot of new Set(notes.map(note => note.snapshot))) {
      const prefix = snapshot.slice(0, 12)
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
    }
    return (snapshot: string) => {
      const prefix = snapshot.slice(0, 12)
      return counts.get(prefix) === 1 ? prefix : snapshot
    }
  }, [notes])
  useLayoutEffect(() => {
    // Resolving removes the action buttons. A follow-up replaces the row
    // at the same position with a new version, including a new React key.
    if (restoreRow.current === null) return
    const row = list.current?.children[restoreRow.current]
    restoreRow.current = null
    const control = row?.querySelector<HTMLElement>('button:enabled, summary')
    control?.focus({ preventScroll: true })
    control?.scrollIntoView?.({ block: 'nearest' })
  }, [notes])
  useLayoutEffect(() => {
    if (!focus || !target.current || !panel.current) return
    panel.current.open = true
    target.current.scrollIntoView?.({ block: 'nearest' })
  }, [focus])
  return (
    <details ref={panel} open className="max-h-[35%] shrink-0 scroll-pt-9 overflow-y-auto border-b border-[var(--color-border)] bg-[var(--color-surface)]">
      <summary className="sticky top-0 z-[var(--z-sticky)] cursor-pointer bg-[var(--color-surface-container)] px-3 py-1.5 text-[13px] font-medium text-[var(--color-text-primary)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]">
        {t('workspace.review.notes', { count: notes.length })}
      </summary>
      <ul ref={list} className="divide-y divide-[var(--color-border)]">
        {notes.map((note, index) => (
          <li
            key={`${note.id}-${note.version}`}
            ref={focus?.id === note.id && focus.version === note.version ? target : undefined}
            className="px-3 py-2"
          >
            <ReviewNoteRow
              note={note}
              snapshotLabel={snapshotLabel(note.snapshot)}
              onLocate={onLocate}
              onFinish={question => {
                restoreRow.current = index
                const context = useWorkspaceChatContextStore.getState()
                if (question === undefined) context.resolveReviewNote(sessionId, note)
                else context.followUpReviewNote(sessionId, note, question)
              }}
            />
          </li>
        ))}
      </ul>
    </details>
  )
}

function ReviewNoteRow({ note, snapshotLabel, onLocate, onFinish }: {
  note: WorkspaceReviewNote
  snapshotLabel: string
  onLocate: (note: WorkspaceReviewNote) => void
  onFinish: (question?: string) => void
}) {
  const t = useTranslation()
  const [question, setQuestion] = useState<string | null>(null)
  const followUp = useRef<HTMLButtonElement>(null)
  const form = useRef<HTMLDivElement>(null)
  const editing = question !== null
  const wasEditing = useRef(false)
  useLayoutEffect(() => {
    // Textarea autofocus alone can leave the rest of the form below the fold.
    if (editing) form.current?.scrollIntoView?.({ block: 'nearest' })
    else if (wasEditing.current) followUp.current?.focus()
    wasEditing.current = editing
  }, [editing])
  const location = reviewLocation(note)
  const label = ({ lineStart, lineEnd }: { lineStart: number; lineEnd: number }) =>
    `${note.path} · ${t(`workspace.diffReview.side.${note.diffSide}`)} L${lineStart}${lineEnd === lineStart ? '' : `–L${lineEnd}`}`
  const tone = {
    draft: 'neutral', queued: 'info', sending: 'info', delivered: 'info', unknown: 'warning',
    pending: 'warning', resolved: 'success', stale: 'warning', failed: 'danger',
  } as const
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Badge tone={tone[note.status]} size="sm">
          {t(note.status === 'failed' && note.turnOutcome === 'failed' ? 'chat.retry.interrupted' : `workspace.review.note.${note.status}`)}
        </Badge>
        {!location && note.status !== 'stale' && note.status !== 'resolved' && (
          <Badge tone="warning" size="sm">{t('workspace.review.note.stale')}</Badge>
        )}
        <Button size="sm" variant="link" disabled={!location} onClick={() => onLocate(note)} className="min-w-0 max-w-full">
          <span className="truncate font-mono text-[12px]">{label(location ?? note)}</span>
        </Button>
        {needsReview(note) && (
          <div className="ml-auto flex flex-wrap gap-1">
            <Button ref={followUp} size="sm" variant="ghost" onClick={() => setQuestion('')} disabled={editing}>
              {t('workspace.review.note.followUp')}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => onFinish()}>
              {t('workspace.review.note.resolve')}
            </Button>
          </div>
        )}
      </div>
      <p className="whitespace-pre-wrap text-[13px] text-[var(--color-text-primary)] [overflow-wrap:anywhere]">{note.note}</p>
      <details className="mt-1 text-[12px] text-[var(--color-text-secondary)]">
        <summary className="cursor-pointer [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]">
          {t('workspace.review.note.original', { location: label(note) })}
          {' · '}{t('workspace.review.note.version', { version: note.version, snapshot: snapshotLabel })}
        </summary>
        <pre className="mt-1 overflow-x-auto bg-[var(--color-surface-container)] p-2 font-mono text-[var(--color-code-fg)]">{note.quote}</pre>
      </details>
      {needsReview(note) && question !== null && (
        <div ref={form} className="mt-2 scroll-mb-2 space-y-1">
          <TextArea label={t('workspace.review.note.question')} rows={2} autoFocus value={question} onChange={event => setQuestion(event.target.value)} />
          <div className="flex flex-wrap justify-end gap-1">
            <Button size="sm" variant="ghost" onClick={() => setQuestion(null)}>{t('common.cancel')}</Button>
            <Button size="sm" disabled={!question.trim()} onClick={() => onFinish(question)}>
              {t('workspace.review.note.addDraft')}
            </Button>
          </div>
        </div>
      )}
    </>
  )
}

function ReviewFileSection({
  file,
  phone,
  registerSection,
  untracked,
  writable,
  source,
  viewed,
  snapshot,
  reveal,
  drafts,
  patch,
  diffLoading,
  onReachedView,
  onStage,
  onUnstage,
  onRevert,
  onCopyPath,
  onToggleViewed,
  onHunk,
  diffMode,
  wrapLines,
  open,
  onToggleOpen,
  onOpenFile,
  onAddComment,
}: {
  file: ReviewFile
  phone: boolean
  registerSection: (node: HTMLElement | null) => void
  untracked: boolean
  writable: boolean
  source: WorkspaceReviewSource
  viewed: boolean
  snapshot?: string
  reveal?: { note: WorkspaceReviewNote; request: { id: string; version: number } }
  drafts: Map<string, WorkspaceDiffDraft>
  patch?: WorkspaceReviewDiff
  diffLoading: boolean
  onReachedView: () => void
  onStage: () => void
  onUnstage: () => void
  onRevert?: () => void
  onCopyPath?: (path: string) => void
  onToggleViewed?: () => void
  onHunk: (patch: string) => Promise<void>
  diffMode: WorkspaceDiffMode
  wrapLines: boolean
  open: boolean
  onToggleOpen: () => void
  onOpenFile: (line: number) => void
  onAddComment: (selection: WorkspaceDiffCommentSelection, note: string) => void
}) {
  const t = useTranslation()
  const diff = patch?.diff
  const diffUnavailable = patch && (phone ? patch.state !== 'ok' : patch.state === 'missing' || patch.state === 'error')
  const diffTruncated = patch?.truncated || (phone && file.statsTruncated)
  const binary = file.binary || (phone && patch?.binary)
  const diffPartial = patch?.partial
  const unstage = isIndexOnlyReviewFile(source, file)
  const hunks = useMemo(() => {
    if (!writable || !diff || file.oldPath || file.binary || file.conflicted || diffPartial || diffTruncated) return []
    return source.kind === 'staged' || source.kind === 'unstaged' ? splitReviewHunks(diff) : []
  }, [writable, diff, diffPartial, diffTruncated, file.oldPath, file.binary, file.conflicted, source.kind])
  const [hunkPending, setHunkPending] = useState(false)
  const display = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path
  const { head, tail } = splitForStartTruncation(display)
  const sectionRef = useRef<HTMLElement | null>(null)
  const contentId = useId()
  const errorId = open && !file.conflicted && !binary && !diffTruncated && diffUnavailable
    ? `${contentId}-error` : undefined
  const rows = useMemo(() => parseWorkspaceDiff(diff ?? '').flatMap(item => item.rows), [diff])
  const firstChangeLine = useMemo(() => {
    return rows.find(row => row.kind === 'addition')?.newLine
      ?? rows.find(row => row.kind === 'deletion')?.oldLine
      ?? 1
  }, [rows])

  const location = reveal && reviewLocation(reveal.note)
  const oldSide = reveal?.note.diffSide === 'old'
  const rowIndex = location && location.snapshot === snapshot
    ? rows.findIndex(row => row.hunkId && `${reviewSourceKey(source)}:${row.hunkId}` === location.hunkId &&
      (oldSide ? row.oldLine : row.newLine) === location.lineStart)
    : -1
  const row = rows[rowIndex]
  const revealId = row && diffMode === 'split' && oldSide && row.kind === 'context' ? `${row.id}-old` : row?.id
  useEffect(() => {
    if (open && revealId) {
      sectionRef.current?.querySelector(`[data-diff-row-id="${revealId}"]`)?.scrollIntoView?.({ block: 'center' })
    }
  }, [open, revealId, reveal?.request])

  // Ask for this file's diff when its section reaches the screen. Fetching every
  // file on mount meant a 200-file review issued 200 requests at once, each
  // spawning several `git` processes.
  useEffect(() => {
    const element = sectionRef.current
    if (!element || !open) return
    // jsdom has no IntersectionObserver; requesting immediately there keeps the
    // component testable without pretending the browser path ran.
    if (typeof IntersectionObserver !== 'function') {
      onReachedView()
      return
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      onReachedView()
      observer.disconnect()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [onReachedView, open])

  const status = changeLetter(file, untracked)
  const viewedButton = (
    <IconButton
      icon={<Eye size={phone ? 16 : 14} strokeWidth={1.75} />}
      label={t(viewed ? 'workspace.review.viewed' : 'workspace.review.markViewed')}
      size={phone ? '2xl' : 'xs'}
      tone="muted"
      pressed={viewed}
      disabled={!onToggleViewed}
      onClick={onToggleViewed}
    />
  )
  const stats = (
    <>
      {phone && <span className={cx('font-mono text-xs', status.tone)}>{status.letter}</span>}
      {file.sessionOnly ? (
        <Badge tone="neutral" size="sm">{t('workspace.review.git.ignored')}</Badge>
      ) : untracked ? (
        <Badge tone="success" size="sm" className="shrink-0">{t('workspace.review.untracked')}</Badge>
      ) : file.status === 'added' ? (
        <Badge tone="success" size="sm" className="shrink-0">{t('workspace.review.newFile')}</Badge>
      ) : null}
      {file.statsTruncated ? (
        <span className="shrink-0 text-[11px] text-[var(--color-text-tertiary)]">
          {t('workspace.review.statsTruncated')}
        </span>
      ) : (
        <span className="shrink-0 font-mono text-[12px] tabular-nums">
          <span className="text-[var(--color-diff-added-text)]">+{file.additions}</span>
          {' '}
          <span className="text-[var(--color-diff-removed-text)]">-{file.deletions}</span>
        </span>
      )}
    </>
  )

  return (
    <section
      ref={(node) => {
        sectionRef.current = node
        registerSection(node)
      }}
      data-testid={`workspace-review-section-${file.path}`}
      // `overflow-clip`, not `overflow-hidden`: the rounded frame must clip its
      // corners without becoming the scroll box its sticky header pins against.
      className="shrink-0 overflow-clip rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface)]"
    >
      <header className={cx('sticky top-0 z-[var(--z-sticky)] flex items-center bg-[var(--color-surface-container)]',
        phone ? 'flex-wrap' : 'h-9 gap-2 pl-1.5 pr-1.5', open && 'border-b border-[var(--color-border)]')}>
        {phone ? (
          <>
            <Button
              variant="ghost" size="base" className="min-h-11 min-w-0 grow basis-44" style={{ height: 'auto' }}
              aria-label={t('workspace.diffGridLabel', { path: file.path })}
              aria-expanded={open}
              aria-controls={open ? contentId : undefined}
              aria-describedby={errorId}
              onClick={onToggleOpen}
              icon={open ? <ChevronDown size={16} strokeWidth={1.75} /> : <ChevronRight size={16} strokeWidth={1.75} />}
            >
              <span className="min-w-0 flex-1 text-left leading-4">
                <span className="block truncate font-mono" dir="rtl"><bdi dir="ltr">{file.path}</bdi></span>
                <span className="flex flex-wrap items-center gap-x-2">{stats}</span>
              </span>
            </Button>
            <span className="ml-auto flex shrink-0 items-center">
              <IconButton size="2xl" icon={<Copy size={16} strokeWidth={1.75} />}
                label={t('openWith.copyPath')} disabled={!onCopyPath} onClick={() => onCopyPath?.(file.path)} />
              {file.status !== 'deleted' && (
                <IconButton size="2xl" icon={<ExternalLink size={16} strokeWidth={1.75} />}
                  label={t('chat.workspaceChangesFallbackOpenFile', { path: file.path })}
                  onClick={() => onOpenFile(firstChangeLine)} />
              )}
              {viewedButton}
            </span>
          </>
        ) : (
        <>
        <IconButton
          icon={open ? <ChevronDown size={14} strokeWidth={1.75} /> : <ChevronRight size={14} strokeWidth={1.75} />}
          label={t(open ? 'workspace.review.collapseFile' : 'workspace.review.expandFile')}
          aria-expanded={open}
          aria-controls={contentId}
          aria-describedby={errorId}
          size="xs"
          tone="muted"
          onClick={onToggleOpen}
        />
        <span
          data-testid={`workspace-review-path-${file.path}`}
          className="flex min-w-0 flex-1 items-center font-mono text-[12px] text-[var(--color-text-primary)]"
          title={display}
        >
          {head ? (
            /*
              Ellipsise the *front*. Trailing truncation cut off the filename —
              the one part of a path that identifies what is on screen — so a
              long path read as ".agent-teams/archive/ui-back…". R4 keeps the
              tail: "...w/inbox/captain.jsonl".
            */
            <span
              data-testid={`workspace-review-path-head-${file.path}`}
              dir="rtl"
              className="min-w-0 truncate text-left text-[var(--color-text-tertiary)]"
            >
              {/*
                The RTL box is what moves the ellipsis to the front; the inner
                LTR isolate is what keeps the path itself in order. Without it
                the bidi algorithm hands a leading neutral — the dot of
                `.agent-teams` — to the paragraph direction and renders it at
                the far end.
              */}
              <span dir="ltr">{head}</span>
            </span>
          ) : null}
          <span
            data-testid={`workspace-review-path-tail-${file.path}`}
            dir="rtl"
            className="max-w-full shrink-0 truncate text-left font-medium"
          >
            <span dir="ltr">{head ? `/${tail}` : tail}</span>
          </span>
        </span>
        {stats}
        {/* The actions never shrink: the path gives up its head first. */}
        <span className="ml-auto flex shrink-0 items-center">
          <CopyButton
            text={file.path}
            label={t('openWith.copyPath')}
            copiedLabel={t('common.copied')}
            failedLabel={t('common.copyFailed')}
            displayLabel={<Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
            displayCopiedLabel={<Check size={14} strokeWidth={1.75} aria-hidden="true" />}
            displayFailedLabel={<CircleAlert size={14} strokeWidth={1.75} aria-hidden="true" />}
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-[var(--color-text-tertiary)] transition-colors hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
          />
          <IconButton
            icon={<ExternalLink size={14} strokeWidth={1.75} />}
            label={t('workspace.review.openFile')}
            size="xs"
            tone="muted"
            disabled={file.status === 'deleted'}
            onClick={() => onOpenFile(firstChangeLine)}
          />
          {viewedButton}
          {writable ? (
            <>
              {!unstage ? <IconButton
                icon={<Undo2 size={14} strokeWidth={1.75} />}
                label={t('workspace.review.revert')}
                size="xs"
                tone="muted"
                hoverTone="danger"
                disabled={!onRevert}
                onClick={onRevert}
              /> : null}
              <IconButton
                icon={<Plus size={14} strokeWidth={1.75} />}
                label={t(unstage ? 'workspace.review.unstage' : 'workspace.review.stage')}
                size="xs"
                tone="muted"
                onClick={unstage ? onUnstage : onStage}
              />
            </>
          ) : null}
        </span>
        </>
        )}
      </header>

      {phone && open && (
        <p className="break-all px-3 py-1.5 font-mono text-xs text-[var(--color-text-secondary)]">{display}</p>
      )}
      {open && diffPartial && !diffTruncated && (
        <p role="status" className="bg-[var(--color-warning-container)] px-3 py-1.5 text-[12px] text-[var(--color-on-warning-container)]">
          {t('workspace.review.git.partial')}
        </p>
      )}
      {open ? <div id={contentId}>{file.conflicted ? (
        <p className="px-3 py-2.5 text-[12px] text-[var(--color-text-tertiary)]">
          {t(phone ? 'workspace.review.git.conflicts' : 'workspace.review.conflicted')}
        </p>
      ) : binary ? (
        <p className="px-3 py-2.5 text-[12px] text-[var(--color-text-tertiary)]">
          {t('workspace.review.binary')}
        </p>
      ) : diffTruncated ? (
        <p className="px-3 py-2.5 text-[12px] text-[var(--color-text-tertiary)]">
          {patch?.bytes === undefined ? t('workspace.review.git.partial') : t('workspace.review.diffTruncated', { size: formatBytes(patch.bytes) })}
        </p>
      ) : errorId ? (
        <p id={errorId} role="alert" className="px-3 py-2.5 text-[12px] text-[var(--color-text-tertiary)]">
          {t(source.kind === 'turn' ? 'workspace.review.historyUnavailable' : 'workspace.review.refUnavailable')}
        </p>
      ) : diffLoading ? (
        <div className="flex items-center justify-center py-4">
          <Spinner size={14} label={t('common.loading')} />
        </div>
      ) : phone && patch && !diff?.trim() ? (
        <PanelMessage compact message={t('workspace.review.empty')} />
      ) : diff ? (
        <WorkspaceDiffSurface
          mode={diffMode}
          lineLimit={row ? Math.max(WORKSPACE_PREVIEW_LINE_LIMIT, (rowIndex + 1) * (diffMode === 'split' ? 2 : 1)) : undefined}
          wrapLines={wrapLines}
          readOnly={phone}
          compactHunks
          hunkAction={writable && hunks.length > 0 ? {
            label: t(source.kind === 'staged' ? 'workspace.review.unstageHunk' : 'workspace.review.stageHunk'),
            disabled: hunkPending,
            onApply: index => {
              const hunk = hunks[index]
              if (!hunk || hunkPending) return
              setHunkPending(true)
              void onHunk(hunk.patch).finally(() => setHunkPending(false))
            },
          } : undefined}
          onAddComment={phone ? undefined : onAddComment}
          value={diff}
          snapshot={snapshot}
          drafts={phone ? undefined : drafts}
          path={file.path}
          hideSingleFileHeader
          // Sideways only: the gutter buttons' enlarged hit areas poke a few px
          // below the last row and must not grow a vertical scrollbar.
          className={cx('overflow-x-auto overflow-y-hidden bg-[var(--color-surface)]', phone && '[&_button]:min-h-11')}
        />
      ) : null}</div> : null}
    </section>
  )
}

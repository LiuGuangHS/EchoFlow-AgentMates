import { useLayoutEffect, useRef } from 'react'
import { SessionScheduleMark } from '@/components/tasks/SessionScheduleMark'
import { Check, Folder, GitBranch } from 'lucide-react'
import { SessionRunningMark } from '@/components/layout/SessionRunningMark'
import type { TranslationKey } from '../../i18n'
import type { SessionListItem } from '../../types/session'
import { SessionAttentionMark } from './SessionAttentionMark'
import { isWorktreeSession } from './sidebarTaskGroups'
import { TaskInboxPanel, taskInboxLabel, type TaskInboxActions } from '@/features/taskInbox/TaskInboxPanel'
import { needsDecision, type TaskInboxGroup } from '@/features/taskInbox/taskInboxModel'

/**
 * 显式的 key 表，不用模板字符串拼 —— `desktop/AGENTS.md` 点名过：只扫字面量的
 * i18n 检查看不见 `t(\`a.${id}\`)`，五份文案里漏一个不会有人发现。
 */
const GROUP_TITLE_KEYS: Record<TaskInboxGroup['id'], TranslationKey> = {
  pinned: 'sidebar.pinnedSessions',
  attention: 'mobile.group.attention',
  review: 'inbox.review',
  failed: 'inbox.failed',
  completed: 'inbox.completed',
  later: 'inbox.later',
  running: 'sidebar.taskGroup.running',
  today: 'sidebar.taskGroup.today',
  yesterday: 'sidebar.taskGroup.yesterday',
  last7Days: 'sidebar.taskGroup.last7Days',
  last30Days: 'sidebar.taskGroup.last30Days',
  earlier: 'sidebar.taskGroup.earlier',
}

type Translate = (key: TranslationKey, params?: Record<string, string | number>) => string

export type SidebarTaskListProps = {
  groups: TaskInboxGroup[]
  inbox?: TaskInboxActions
  activeTabId: string | null
  runningSessionIds: ReadonlySet<string>
  /** 停在权限请求上的会话：还没结束，但在等你，不是在干活。 */
  attentionSessionIds: ReadonlySet<string>
  selectedSessionIds: ReadonlySet<string>
  isBatchMode: boolean
  renamingId: string | undefined
  renameField: React.ReactNode
  workspaceLabelFor: (session: SessionListItem) => string
  onSessionClick: (event: React.MouseEvent, session: SessionListItem) => void
  onSessionContextMenu: (event: React.MouseEvent, sessionId: string) => void
  renderActions?: (session: SessionListItem) => React.ReactNode
  t: Translate
}

export function SidebarTaskList({
  groups,
  inbox,
  activeTabId,
  runningSessionIds,
  attentionSessionIds,
  selectedSessionIds,
  isBatchMode,
  renamingId,
  renameField,
  workspaceLabelFor,
  onSessionClick,
  onSessionContextMenu,
  renderActions,
  t,
}: SidebarTaskListProps) {
  const list = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<string>()
  const actions: TaskInboxActions | undefined = inbox?.remind ? {
    ...inbox,
    remind(item, until) {
      const saved = inbox.remind?.(item, until) ?? false
      returnFocus.current = saved ? item.session.id : undefined
      return saved
    },
  } : inbox

  // Moving to a different group replaces the dropdown that just restored focus.
  useLayoutEffect(() => {
    const id = returnFocus.current
    returnFocus.current = undefined
    if (!id || !list.current) return
    const triggers = list.current.querySelectorAll<HTMLButtonElement>('[data-task-inbox-menu]')
    const target = Array.from(triggers).find(button => button.dataset.taskInboxMenu === id)
    target?.focus({ preventScroll: true })
    target?.scrollIntoView?.({ block: 'nearest' })
  })

  function attentionCount(group: TaskInboxGroup) {
    if (!inbox?.complete || group.id !== 'attention') return null
    let requests = 0
    for (const session of group.sessions) {
      const item = inbox.items.get(session.id)
      if (!item || item.uncertain) return null
      requests += item.decisions.length
    }
    return (
      <span className="ml-auto max-w-full text-[11px] font-normal">
        {t('inbox.attentionCount', { sessions: group.sessions.length, requests })}
      </span>
    )
  }

  return (
    <div ref={list} data-testid="sidebar-task-list">
      {groups.map((group) => (
        <section
          key={group.id}
          data-testid={`sidebar-task-group-${group.id}`}
          className="mb-3"
        >
          {/* `--color-text-tertiary` 在四个纸系主题下压到 4.31:1，够不上本项目
              4.5 的线。它在别处标的是相对时间那类装饰，这里却是分段本身。 */}
          <div className="flex min-h-7 flex-wrap items-center gap-x-2 px-2 py-1 text-[12px] font-semibold text-[var(--color-text-secondary)]">
            <span>{t(GROUP_TITLE_KEYS[group.id])}</span>
            {attentionCount(group)}
          </div>
          <div>
            {group.sessions.map((session) => {
              const item = inbox?.items.get(session.id)
              return (
                <div
                  key={session.id}
                  data-sidebar-session-id={session.id}
                  className="relative mb-px flex items-center last:mb-0"
                >
                  <SidebarTaskRow
                    session={session}
                    renameField={renamingId === session.id ? renameField : null}
                    isActive={session.id === activeTabId}
                    isSelected={selectedSessionIds.has(session.id)}
                    isRunning={item ? item.execution === 'running' && !needsDecision(item) : runningSessionIds.has(session.id)}
                    needsAttention={attentionSessionIds.has(session.id)}
                    status={item && inbox ? taskInboxLabel(item, inbox.complete, t) : undefined}
                    isBatchMode={isBatchMode}
                    workspaceLabel={workspaceLabelFor(session)}
                    onClick={onSessionClick}
                    onContextMenu={onSessionContextMenu}
                    t={t}
                  />
                  {renamingId !== session.id && renderActions?.(session)}
                  {item && actions && !isBatchMode && renamingId !== session.id && (
                    <TaskInboxPanel item={item} actions={actions} touch={!!renderActions} />
                  )}
                </div>
              )
            })}
          </div>
        </section>
      ))}
    </div>
  )
}

function SidebarTaskRow({
  session,
  renameField,
  isActive,
  isSelected,
  isRunning,
  needsAttention,
  status,
  isBatchMode,
  workspaceLabel,
  onClick,
  onContextMenu,
  t,
}: {
  session: SessionListItem
  renameField: React.ReactNode
  isActive: boolean
  isSelected: boolean
  isRunning: boolean
  needsAttention: boolean
  status?: string
  isBatchMode: boolean
  workspaceLabel: string
  onClick: (event: React.MouseEvent, session: SessionListItem) => void
  onContextMenu: (event: React.MouseEvent, sessionId: string) => void
  t: Translate
}) {
  const isWorktree = isWorktreeSession(session)
  const title = session.title || 'Untitled'
  const workspace = (
    <span className="mt-0.5 flex min-w-0 items-center gap-1 pl-0.5 text-[11px] text-[var(--color-text-secondary)]">
      {isWorktree ? (
        <GitBranch size={12} strokeWidth={2} className="flex-shrink-0" aria-hidden="true" />
      ) : (
        <Folder size={12} strokeWidth={2} className="flex-shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0 truncate">{workspaceLabel}</span>
      {status && <span className="ml-auto max-w-[65%] truncate" title={status}>{status}</span>}
      {isWorktree && <span className="sr-only">{t('sidebar.worktree')}</span>}
    </span>
  )
  if (renameField) {
    return (
      <div className="min-w-0 flex-1">
        {renameField}
        <div className="px-2">{workspace}</div>
      </div>
    )
  }

  return (
    <button
      type="button"
      onClick={(event) => onClick(event, session)}
      onContextMenu={(event) => onContextMenu(event, session.id)}
      className={`
        group/session min-w-0 flex-1 rounded-[var(--radius-sm)] px-2 py-1.5 text-left transition-[background,color,box-shadow] duration-150
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] focus-visible:ring-offset-1 focus-visible:ring-offset-[var(--color-surface-sidebar)]
        ${isSelected
          ? 'sidebar-session-row--selected bg-[var(--color-sidebar-item-active)] text-[var(--color-text-primary)] shadow-[0_0_0_1px_var(--color-border),var(--shadow-raised)]'
          : isActive
          ? 'sidebar-session-row--active bg-[var(--color-sidebar-item-active)] text-[var(--color-text-primary)] shadow-[0_0_0_1px_var(--color-border),var(--shadow-raised)]'
          : 'sidebar-session-row--idle text-[var(--color-text-secondary)] hover:bg-[var(--color-sidebar-item-hover)] hover:text-[var(--color-text-primary)]'
        }
      `}
      aria-pressed={isBatchMode ? isSelected : undefined}
      title={title}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {isBatchMode ? (
          <span
            className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-[var(--radius-xs)] border transition-colors ${
              isSelected
                ? 'border-[var(--color-brand)] bg-[var(--color-brand)] text-[var(--color-on-primary)]'
                : 'border-[var(--color-border-strong)] bg-[var(--color-surface)]'
            }`}
            aria-hidden="true"
          >
            {isSelected && <Check size={12} strokeWidth={2} aria-hidden="true" />}
          </span>
        ) : null}
        <span className={`min-w-0 flex-1 truncate text-[13px] ${isActive || isSelected ? 'font-medium' : ''}`}>{title}</span>
        <SessionScheduleMark sessionId={session.id} />
        <span className="ml-auto flex h-4 flex-shrink-0 items-center justify-end">
          {needsAttention ? (
            <span className="inline-flex h-4 w-4 items-center justify-center">
              {/* 与 tab 栏、项目视图共用同一个标志；名字与 title 都在它自己身上。 */}
              <SessionAttentionMark label={t('sidebar.sessionNeedsAttention')} />
            </span>
          ) : isRunning ? (
            <SessionRunningMark label={t('sidebar.sessionRunning')} />
          ) : null}
        </span>
      </span>
      {/* 所属目录是这个视图存在的理由（分组视图里恰恰是它被折叠掉了），不是
          装饰文字，所以用能过 4.5 的 secondary，层级交给字号和字重。 */}
      {workspace}
    </button>
  )
}

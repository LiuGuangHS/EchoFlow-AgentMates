import { useEffect, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ChevronDown, RefreshCw } from 'lucide-react'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { sessionsApi, type SessionInspectionResponse } from '@/api/sessions'
import { SettingsGroup } from '@/components/settings/SettingsSection'
import { Badge, StatusDot, type Tone } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { LoadingState } from '@/components/ui/LoadingState'
import { useTranslation, type TranslationKey } from '@/i18n'
import { cx } from '@/lib/cx'
import { getMcpServerIdentityKey } from '@/lib/mcpIdentity'
import { mcpStatusTone } from '@/lib/mcpStatus'
import { getPhoneWorkspace, isPhoneWorkspaceMode } from '@/lib/phoneWorkspace'
import {
  MCP_INSPECTION_SCOPES,
  projectMcpServers,
  type McpInspectionServer,
} from '../../../../src/shared/mcpInspection'

const inspectionOptions = {
  status: { statusOnly: true },
  usage: { includeContext: false },
  context: { includeContext: true, contextOnly: true, timeout: 45_000 },
}

export type SessionInspectorTab = keyof typeof inspectionOptions
type InspectionResult = { data: SessionInspectionResponse; error?: never } | { data?: never; error: string }
type InspectionTabs = Partial<Record<SessionInspectorTab, InspectionResult>>
const emptyTabs: InspectionTabs = {}

// Legacy desktop hosts can return arbitrary status strings.
type SessionServer = Omit<McpInspectionServer, 'status'> & { status: string }
export const MCP_GROUP_ORDER = MCP_INSPECTION_SCOPES
export type McpGroupKey = typeof MCP_GROUP_ORDER[number]

export function useSessionInspection(sessionId: string | undefined, tab: SessionInspectorTab) {
  const t = useTranslation()
  const workspace = getPhoneWorkspace()
  const connection = useSyncExternalStore(subscribeConnection, connectionSignal)
  // A restored chat can have the same id on another host or after reconnecting.
  const owner = useMemo(() => ({ connection, workspace, sessionId }), [connection, workspace, sessionId])
  const [cache, setCache] = useState({ owner, tabs: emptyTabs })
  const unavailable = workspace ? !workspace.connected : isPhoneWorkspaceMode()
  const tabResults = !unavailable && cache.owner === owner ? cache.tabs : emptyTabs
  const result: InspectionResult | undefined = unavailable ? { error: t('workspace.loadError') } : tabResults[tab]

  useEffect(() => {
    if (!sessionId || result || connection.aborted) return
    const controller = new AbortController()
    const { signal } = controller
    const finish = (next: InspectionResult) => {
      if (signal.aborted || connection.aborted || getPhoneWorkspace() !== workspace) return
      setCache({ owner, tabs: { ...tabResults, [tab]: next } })
    }
    sessionsApi.getInspection(sessionId, { ...inspectionOptions[tab], signal })
      .then(response => {
        const status = response?.status
        if (typeof response?.active !== 'boolean' || status?.sessionId !== sessionId ||
            typeof status.workDir !== 'string' || typeof status.permissionMode !== 'string') {
          throw new Error(t('slash.inspector.error.unavailable'))
        }
        // An inactive CLI may still return its startup snapshot.
        const mcpServers = response.active && response.errors?.mcp === undefined
          ? projectMcpServers(status.mcpServers, 'renderer')
          : undefined
        finish({ data: { ...response, status: { ...status, mcpServers } } })
      })
      .catch(error => finish({
        error: workspace && tab === 'status'
          ? t('workspace.loadError')
          : error instanceof Error ? error.message : String(error),
      }))
    return () => controller.abort()
  }, [connection, owner, result, sessionId, t, tab, tabResults, workspace])

  const refresh = () => setCache({ owner, tabs: { ...tabResults, [tab]: undefined } })
  return { result, tabResults, refresh }
}

export function SessionStatusCheck({ sessionId, children }: {
  sessionId: string
  children: (data: SessionInspectionResponse, refresh: () => void) => ReactNode
}) {
  const t = useTranslation()
  const { result, refresh } = useSessionInspection(sessionId, 'status')
  if (!result) return <LoadingState label={t('slash.inspector.loading')} />
  if (!result.data) {
    return <ErrorState title={result.error} retryLabel={t('common.retry')} onRetry={refresh} className="mt-4 [&_button]:min-h-11" />
  }
  return children(result.data, refresh)
}

export function SessionMcpRefresh({ onRefresh }: { onRefresh: () => void }) {
  const t = useTranslation()
  return (
    <Button
      variant="ghost"
      size="sm"
      className={getPhoneWorkspace() ? 'min-h-11 min-w-11' : undefined}
      onClick={onRefresh}
      icon={<RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />}
    >
      {t('slash.inspector.status.refresh')}
    </Button>
  )
}

function statusLabel(status: string): TranslationKey {
  switch (status) {
    case 'connected': return 'slash.inspector.status.connected'
    case 'failed': return 'slash.inspector.status.failed'
    case 'needs-auth': return 'chat.capabilities.connectorNeedsAuth'
    case 'disabled': return 'connectors.status.disabled'
    case 'pending':
    case 'checking': return 'session.activity.status.pending'
    default: return 'slash.inspector.status.unknown'
  }
}

export function transportLabel(transport: string, t: ReturnType<typeof useTranslation>) {
  switch (transport) {
    case 'stdio': return 'STDIO'
    case 'http': return t('settings.mcp.transport.http')
    case 'sse': return 'SSE'
    default: return transport
  }
}

export function McpServerRowContent({
  name, label, tone, checking, statusId, wrap = false, children,
}: {
  name: string
  label: string
  tone: Tone
  checking: boolean
  statusId?: string
  wrap?: boolean
  children?: ReactNode
}) {
  return (
    <>
      <StatusDot tone={checking ? 'info' : tone} size="md" pulse={checking} className="mt-[7px]" />
      <span className="min-w-0 flex-1">
        <span className={cx('flex min-w-0 items-center gap-2', wrap && 'flex-wrap')}>
          <span className={cx('text-sm font-semibold text-[var(--color-text-primary)]', wrap ? 'break-all' : 'truncate')}>
            {name}
          </span>
          <Badge id={statusId} tone={tone} size="xs">{label}</Badge>
        </span>
        {children}
      </span>
    </>
  )
}

function InfoRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex min-h-[52px] items-center gap-3 px-4 py-3 sm:gap-6">
      <div className="w-32 max-w-[45%] shrink-0 break-words text-[13px] font-medium text-[var(--color-text-primary)]">{label}</div>
      <div
        className={cx(
          'min-w-0 flex-1 break-all text-right',
          mono ? 'font-mono text-xs text-[var(--color-text-secondary)]' : 'text-[13px] text-[var(--color-text-secondary)]',
        )}
      >
        {value}
      </div>
    </div>
  )
}

export function McpServerDetails({
  transport, scope, status, toolCount, location,
}: {
  transport?: string
  scope?: McpGroupKey
  status: string
  toolCount?: number
  location?: string
}) {
  const t = useTranslation()
  const unknown = t('slash.inspector.status.unknown')
  return (
    <>
      <InfoRow label={t('settings.mcp.form.transport')} value={transport ? transportLabel(transport, t) : unknown} />
      <InfoRow label={t('settings.mcp.form.scope')} value={scope ? t(`settings.mcp.scope.${scope}`) : unknown} />
      <InfoRow label={t('settings.mcp.form.status')} value={status} />
      {toolCount !== undefined && <InfoRow label={t('slash.inspector.status.registeredTools')} value={String(toolCount)} />}
      {location !== undefined && <InfoRow label={t('settings.mcp.form.location')} value={location} mono />}
    </>
  )
}

function SessionServerRow({ server }: { server: SessionServer }) {
  const t = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const statusId = useId()
  const { name, status } = server
  const label = t(statusLabel(status))
  const tone = status === 'connected' || status === 'failed' || status === 'needs-auth'
    ? mcpStatusTone(status)
    : 'neutral'
  return (
    <div role="listitem">
      <button
        type="button"
        className="flex min-h-11 w-full items-start gap-3 rounded-[var(--radius-md)] px-4 py-3 text-left hover:bg-[var(--color-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-border-focus)]"
        aria-label={t('settings.mcp.openServer', { name })}
        aria-describedby={statusId}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={() => setExpanded(value => !value)}
      >
        <McpServerRowContent
          name={name}
          label={label}
          tone={tone}
          checking={status === 'checking' || status === 'pending'}
          statusId={statusId}
          wrap
        />
        <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" className={cx('shrink-0 self-center', expanded && 'rotate-180')} />
      </button>
      {expanded && (
        <div id={detailsId} className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
          <McpServerDetails
            transport={server.transport}
            scope={server.scope}
            status={label}
            toolCount={server.toolCount}
          />
        </div>
      )}
    </div>
  )
}

export function SessionMcpStatus({ servers }: { servers?: SessionServer[] }) {
  const t = useTranslation()
  if (!servers) return <ErrorState title={t('workspace.loadError')} />
  if (!servers.length) return <EmptyState title={t('slash.mcp.emptyTitle')} />
  return (
    <SettingsGroup role="list" aria-label={t('slash.inspector.status.mcpServers')}>
      {servers.map(server => (
        <SessionServerRow
          key={getMcpServerIdentityKey({ name: server.name, scope: server.scope ?? '' })}
          server={server}
        />
      ))}
    </SettingsGroup>
  )
}

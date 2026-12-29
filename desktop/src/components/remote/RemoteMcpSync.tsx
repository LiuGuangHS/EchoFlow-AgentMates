import { useId, useState } from 'react'
import { SettingsBlock } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useTranslation } from '@/i18n'
import type { RemoteMcpAction, RemoteMcpCheck, RemoteMcpChoice } from '@/lib/desktopHost/remoteHosts'

type Props = {
  choice: RemoteMcpChoice
  busy: boolean
  onAction: (operation: RemoteMcpAction) => Promise<void>
}

const checks = {
  command: 'settings.mcp.form.command', environment: 'settings.mcp.form.environmentVariables',
  dependency: 'remoteHost.mcpDependency', network: 'remoteHost.mcpNetwork', connection: 'remoteHost.mcpConnection',
} as const
const fields = {
  type: 'settings.mcp.form.transport', command: 'settings.mcp.form.command', args: 'settings.mcp.form.arguments',
  env: 'settings.mcp.form.environmentVariables', url: 'settings.mcp.form.url', headers: 'settings.mcp.form.headers',
} as const
const actions = {
  preflight: 'remoteHost.mcpPreflight', apply: 'common.add',
  replace: 'remoteHost.mcpReplace', rollback: 'remoteHost.mcpRollback',
} as const
const statuses = {
  idle: 'remoteHost.mcpHint', ready: 'remoteHost.mcpReady', conflict: 'remoteHost.syncConflict',
  failed: 'remoteHost.syncFailed', unsupported: 'remoteHost.syncUnsupported', changed: 'remoteHost.mcpChanged',
  added: 'remoteHost.mcpDone', restored: 'remoteHost.mcpRestored',
} as const

export function RemoteMcpSync({ choice, busy, onAction }: Props) {
  const t = useTranslation()
  const message = useId()
  const [confirm, setConfirm] = useState<'replace' | 'rollback'>()
  const { operation, status, name, unconfirmed } = choice
  const changes = (Object.keys(fields) as (keyof typeof fields)[])
    .filter(field => choice.changes?.includes(field)).map(field => t(fields[field]))
  return (
    <SettingsBlock>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
          <p>{t('settings.tab.mcp')} · {name}</p>
          <div id={message} className="text-[13px] text-[var(--color-text-secondary)]"
            role={unconfirmed || status === 'failed' ? 'alert' : 'status'}>
            <p>{t(unconfirmed ? 'remoteHost.syncUnknown' : statuses[status])}</p>
            {changes.length > 0 && <p>{t('remoteHost.mcpChanges', { fields: changes.join(', ') })}</p>}
            <ul>
              {(Object.keys(checks) as RemoteMcpCheck[]).map(key => {
                const result = choice.checks?.[key]
                if (!result) return null
                return <li key={key}>{t(checks[key])} · {t(result === 'ok' ? 'remoteHost.mcpPassed' : 'remoteHost.mcpFailed')}</li>
              })}
            </ul>
          </div>
        </div>
        {unconfirmed && operation === 'apply' && (
          <Button variant="secondary" disabled={busy} aria-describedby={message}
            onClick={() => void onAction('preflight')}>{t(actions.preflight)}</Button>
        )}
        {operation && (
          <Button variant="secondary" disabled={busy} aria-describedby={message} onClick={() => {
            if (operation === 'replace' || operation === 'rollback') setConfirm(operation)
            else void onAction(operation)
          }}>{t(actions[operation])}</Button>
        )}
      </div>
      {confirm && (
        <ConfirmDialog open onClose={() => setConfirm(undefined)} title={t(actions[confirm])}
          body={t(confirm === 'replace' ? 'remoteHost.mcpReplaceHint' : 'remoteHost.mcpRollbackHint', { name })}
          confirmLabel={t(actions[confirm])} cancelLabel={t('common.cancel')} onConfirm={() => {
            setConfirm(undefined)
            return onAction(confirm)
          }} />
      )}
    </SettingsBlock>
  )
}

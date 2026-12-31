import { useId } from 'react'
import { Gavel, TriangleAlert } from 'lucide-react'
import { ModelSelector } from '../controls/ModelSelector'
import { PERMISSION_MODE_LABEL_KEYS } from '../controls/permissionModeState'
import { DirectoryPicker } from '@/components/composite/DirectoryPicker'
import { useTranslation } from '../../i18n'
import { cx } from '@/lib/cx'
import { Badge } from '@/components/ui/Badge'
import { SelectField, type SelectOption } from '@/components/ui/SelectField'

type Props = {
  touch: boolean
  value: string
  onChange: (value: string) => void
  label: string
  placeholder?: string

  modelId: string
  modelDescribedBy?: string
  onModelChange: (modelId: string) => void
  providerId?: string | null
  onProviderIdChange: (providerId: string | null) => void

  folderPath: string
  folderDescribedBy?: string
  onFolderPathChange: (path: string) => void
  phoneProjects?: SelectOption[]
  permissionMode?: string
  inheritsPermissions: boolean

  useWorktree: boolean
  onUseWorktreeChange: (checked: boolean) => void
}

export function PromptEditor({
  touch,
  value,
  onChange,
  label,
  placeholder,
  modelId,
  modelDescribedBy,
  onModelChange,
  providerId,
  onProviderIdChange,
  folderPath,
  folderDescribedBy,
  onFolderPathChange,
  phoneProjects,
  permissionMode,
  inheritsPermissions,
  useWorktree: _useWorktree,
  onUseWorktreeChange: _onUseWorktreeChange,
}: Props) {
  const t = useTranslation()
  const promptId = useId()
  const permissionId = useId()
  const warningId = useId()
  const bypass = !inheritsPermissions && permissionMode === 'bypassPermissions'
  function permissionLabel() {
    if (inheritsPermissions) return t('scheduledChat.sourcePermissions')
    if (bypass) return t('newTask.fullPermissions')
    if (!permissionMode) return t('scheduledChat.defaultPermissions')
    if (!Object.prototype.hasOwnProperty.call(PERMISSION_MODE_LABEL_KEYS, permissionMode)) return permissionMode
    return t(PERMISSION_MODE_LABEL_KEYS[permissionMode as keyof typeof PERMISSION_MODE_LABEL_KEYS])
  }
  const permission = !phoneProjects && (
    <Badge
      id={permissionId}
      tone={bypass ? 'warning' : 'neutral'}
      wrap
      size={touch ? 'md' : 'sm'}
      className="max-w-full"
      icon={<Gavel size={13} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />}
    >
      {permissionLabel()}
    </Badge>
  )

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className={touch ? 'sr-only' : 'flex flex-wrap items-center justify-between gap-1.5'}>
        <label htmlFor={promptId} className="text-sm font-medium text-[var(--color-text-primary)]">{label}</label>
        {!touch && permission}
      </div>
      <div className={cx(
        'min-w-0 border border-[var(--color-border)] bg-[var(--color-surface)] transition-colors focus-within:border-[var(--color-border-focus)] focus-within:shadow-[var(--shadow-focus-ring)]',
        touch ? 'rounded-[var(--radius-xl)]' : 'rounded-[var(--radius-md)]',
      )}>
        <textarea
          id={promptId}
          value={value}
          onChange={event => onChange(event.target.value)}
          placeholder={placeholder}
          aria-required="true"
          aria-describedby={phoneProjects ? undefined : bypass ? `${permissionId} ${warningId}` : permissionId}
          rows={touch ? 4 : 3}
          className={cx(
            'block w-full resize-y bg-transparent text-sm text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)]',
            touch ? 'min-h-[120px] px-4 py-3 leading-[1.7]' : 'min-h-20 px-2.5 py-2 leading-5',
          )}
        />
        <div className={cx(
          'flex min-w-0 gap-2 border-t border-[var(--color-border)]',
          touch
            ? 'flex-col rounded-b-[var(--radius-xl)] bg-[var(--color-surface-sidebar)] px-3 py-2.5'
            : 'flex-wrap items-center justify-between rounded-b-[var(--radius-md)] bg-[var(--color-surface-container-low)] px-2 py-1.5',
        )}>
          <div className={touch ? 'flex min-w-0 flex-wrap items-center justify-between gap-2' : 'contents'}>
            {touch && permission}
            <ModelSelector
              fluid={touch}
              describedBy={modelDescribedBy}
              runtimeSelection={modelId ? { providerId: providerId ?? null, modelId } : undefined}
              onRuntimeSelectionChange={selection => {
                onProviderIdChange(selection.providerId)
                onModelChange(selection.modelId)
              }}
            />
          </div>

          {phoneProjects ? (
            <SelectField
              size={touch ? 'xl' : 'md'}
              label={t('mobile.workspace.localProject')}
              aria-describedby={folderDescribedBy}
              options={phoneProjects}
              value={folderPath}
              onChange={onFolderPathChange}
            />
          ) : (
            <div className="flex min-w-0 max-w-full items-center justify-between [&>div]:min-w-0">
              <DirectoryPicker value={folderPath} onChange={onFolderPathChange} describedBy={folderDescribedBy} />
            </div>
          )}
          {!phoneProjects && bypass && (
            <div
              id={warningId}
              role="note"
              className="flex w-full min-w-0 items-start gap-1.5 rounded-[var(--radius-sm)] bg-[var(--color-warning-container)] px-2 py-1 text-[13px] leading-5 text-[var(--color-on-warning-container)]"
            >
              <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" className="mt-0.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {t('promptEditor.bypassWarning')} {folderPath ? `${t('promptEditor.within')} ${folderPath}` : t('promptEditor.selectFolder')}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

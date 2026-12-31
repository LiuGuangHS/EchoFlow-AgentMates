import { useCallback, useLayoutEffect, useState } from 'react'
import { Check, ChevronDown, Folder } from 'lucide-react'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { useTranslation } from '@/i18n'
import { isFormComposing, pickerInputHandlers } from '@/lib/ime'
import { phoneProjectDirectory } from '../../../../src/shared/phoneWorkspace'

export function phoneProjectWorkDir(root: string, path: string) {
  if (!path.startsWith(root + '/')) return root
  return phoneProjectDirectory(root, path.slice(root.length + 1)) ?? root
}

type ProjectActions = {
  root: string
  /** Moves the current draft's send target without opening another draft. */
  onRetarget?: (path: string) => void
}

export type LocalProject = ProjectActions & { draftPaths: readonly string[] }

type ProjectSelection = ProjectActions & {
  workDir: string
  onSelect: (workDir: string) => void
}

type Props = ProjectSelection & { disabled: boolean; draftPaths?: readonly string[] }

export function PhoneProjectPicker({ root, workDir, disabled, onSelect, draftPaths, onRetarget }: Props) {
  const t = useTranslation()
  const selected = phoneProjectWorkDir(root, workDir).slice(root.length + 1)
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  useLayoutEffect(close, [close, root, workDir, disabled])
  useLayoutEffect(() => subscribeConnection(close), [close])

  return (
    <>
      <Button
        size="base"
        variant="ghost"
        className="min-h-11 max-w-full"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <Folder size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{selected || t('mobile.workspace.defaultProject')}</span>
        <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
      </Button>
      <MobileBottomSheet
        open={open && !disabled}
        onClose={close}
        title={t('mobile.workspace.localProject')}
        closeLabel={t('common.close')}
      >
        <PhoneProjectPanel
          root={root}
          workDir={workDir}
          draftPaths={draftPaths}
          onSelect={onSelect}
          onRetarget={onRetarget}
          onClose={close}
        />
      </MobileBottomSheet>
    </>
  )
}

type PanelProps = ProjectSelection & {
  draftPaths?: readonly string[]
  recentPaths?: readonly string[]
  onClose?: () => void
}

export function PhoneProjectPanel({
  root, workDir, draftPaths = [], recentPaths = [], onSelect, onRetarget, onClose,
}: PanelProps) {
  const t = useTranslation()
  const selected = phoneProjectWorkDir(root, workDir)
  const [owner] = useState(connectionSignal)
  const select = (path: string, action = onSelect) => {
    if (owner.aborted) return
    action(path)
    onClose?.()
  }
  // Unsent drafts have no session yet. Only their exact, accessible keys can
  // reopen them, and the old unassigned slot is distinct from the root.
  const paths = [...new Set([...draftPaths, ...recentPaths])]
    .filter(path => path && phoneProjectWorkDir(root, path) === path)

  return (
    <>
      <PhoneProjectForm
        key={selected}
        root={root}
        workDir={selected}
        onSelect={select}
        onRetarget={onRetarget && (path => select(path, onRetarget))}
      />
      {draftPaths.includes('') && (
        <Button variant="ghost" className="mx-2 min-h-11" onClick={() => select('')}>
          {t('mobile.workspace.unassignedDraft')}
        </Button>
      )}
      {paths.length > 0 && (
        <div className="px-2 pb-2">
          <div className="px-2 py-1 text-xs font-semibold text-[var(--color-text-tertiary)]">
            {t('dirPicker.recent')}
          </div>
          <div role="listbox" aria-label={t('dirPicker.selectProject')}>
            {paths.map(path => (
              <Button
                key={path}
                role="option"
                aria-selected={path === selected}
                variant="ghost"
                block
                className="min-h-11"
                onClick={() => select(path)}
              >
                <Folder size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
                <span className="min-w-0 flex-1 truncate text-left">
                  {path === root ? t('mobile.workspace.defaultProject') : path.slice(root.length + 1)}
                </span>
                {path === selected && <Check size={16} aria-hidden="true" className="shrink-0 text-[var(--color-brand)]" />}
              </Button>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

// Keep keystrokes in the form so they don't rerender the entire recent list.
function PhoneProjectForm({ root, workDir, onSelect, onRetarget }: ProjectSelection) {
  const t = useTranslation()
  const [name, setName] = useState(() => workDir.slice(root.length + 1))
  const target = phoneProjectDirectory(root, name)

  return (
    <form
      className="flex flex-col gap-3 p-4"
      onSubmit={event => {
        event.preventDefault()
        event.stopPropagation()
        if (target && !isFormComposing(event.currentTarget)) onSelect(target)
      }}
    >
      <Input
        size="xl"
        label={t('mobile.workspace.projectName')}
        placeholder={t('mobile.workspace.defaultProject')}
        value={name}
        onChange={event => setName(event.target.value)}
        hint={t('mobile.workspace.projectHint')}
        error={target ? undefined : t('mobile.workspace.invalidProject')}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        {...pickerInputHandlers({})}
      />
      <Button type="submit" disabled={!target} className="min-h-11">
        {onRetarget ? t('openProject.openProject') : t('common.select')}
      </Button>
      {onRetarget && target && target !== workDir && (
        <Button variant="secondary" className="min-h-11" onClick={event => {
          if (!isFormComposing(event.currentTarget.form)) onRetarget(target)
        }}>
          {t('mobile.workspace.retargetDraft')}
        </Button>
      )}
    </form>
  )
}

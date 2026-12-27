import { useCallback, useState } from 'react'
import { ChevronDown, Folder } from 'lucide-react'
import { useMobileBackStep } from '@/components/mobile/MobileTopBar'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { MobileBottomSheet } from '@/components/ui/MobileBottomSheet'
import { useTranslation } from '@/i18n'
import { phoneProjectDirectory } from '../../../../src/shared/phoneWorkspace'

export function phoneProjectWorkDir(root: string, path: string) {
  if (!path.startsWith(root + '/')) return root
  return phoneProjectDirectory(root, path.slice(root.length + 1)) ?? root
}

type Props = {
  root: string
  workDir: string
  disabled: boolean
  onSelect: (workDir: string) => void
}

export function PhoneProjectPicker({ root, workDir, disabled, onSelect }: Props) {
  const t = useTranslation()
  const selected = workDir.slice(root.length + 1)
  const [name, setName] = useState<string | null>(null)
  const close = useCallback(() => setName(null), [])
  const open = name !== null
  useMobileBackStep(open, close)
  const target = phoneProjectDirectory(root, name ?? '')

  return (
    <>
      <Button
        size="base"
        variant="ghost"
        className="min-h-11 max-w-full"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setName(selected)}
      >
        <Folder size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
        <span className="truncate">{selected || t('mobile.workspace.defaultProject')}</span>
        <ChevronDown size={16} strokeWidth={1.75} aria-hidden="true" className="shrink-0" />
      </Button>
      <MobileBottomSheet
        open={open}
        onClose={close}
        title={t('mobile.workspace.localProject')}
        closeLabel={t('common.close')}
      >
        <form
          className="flex flex-col gap-4 p-4"
          onSubmit={(event) => {
            event.preventDefault()
            if (!target || disabled) return
            onSelect(target)
            close()
          }}
        >
          <Input
            size="xl"
            label={t('mobile.workspace.projectName')}
            placeholder={t('mobile.workspace.defaultProject')}
            value={name ?? ''}
            onChange={(event) => setName(event.target.value)}
            hint={t('mobile.workspace.projectHint')}
            error={target ? undefined : t('mobile.workspace.invalidProject')}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
          <Button type="submit" disabled={!target || disabled} className="min-h-11">
            {t('common.select')}
          </Button>
        </form>
      </MobileBottomSheet>
    </>
  )
}

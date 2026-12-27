import { useEffect } from 'react'
import { useTranslation } from '@/i18n'
import { ThemeSettings } from '@/pages/settings/ThemeSettings'
import { ThemeHost } from './ThemeHost'

export function ThemeWindow() {
  const t = useTranslation()
  const title = t('settings.themes.title')
  useEffect(() => { document.title = title }, [title])
  return (
    <main className="h-screen min-w-0 overflow-y-auto bg-[var(--color-surface)] text-[var(--color-text-primary)]">
      <ThemeHost standalone />
      <div className="mx-auto max-w-[1120px] px-4 py-5 sm:px-10 sm:py-9">
        <ThemeSettings />
      </div>
    </main>
  )
}

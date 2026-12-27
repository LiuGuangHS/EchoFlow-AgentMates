import { useEffect, useRef, useState } from 'react'
import { connectionSignal } from '@/api/connectionLifetime'
import { Button } from '@/components/ui/Button'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { useDismissable } from '@/hooks/useDismissable'
import { useTranslation } from '@/i18n'
import { useRemoteHosts } from '@/lib/desktopHost/useRemoteHosts'
import { useProviderStore } from '@/stores/providerStore'
import type { QuotaProviderId } from '@/types/provider'
import { OfficialProviderQuota } from './OfficialProviderQuota'
import { useOfficialAccountKey } from './OfficialProviderModelSettings'

export function QuotaPanel({ close }: { close: () => void }) {
  const t = useTranslation()
  const root = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(!document.hidden)
  const [provider, setProvider] = useState<QuotaProviderId>(() =>
    useProviderStore.getState().activeId === 'deepseek-account' ? 'deepseek-account' : 'grok-official')
  const account = useOfficialAccountKey(provider)
  const { bridge, connection } = useRemoteHosts()
  const local = !bridge || connection?.activeId === 'local'
  useDismissable({ open: true, refs: [root], onDismiss: close, stopEscapePropagation: true })
  useEffect(() => {
    const previous = document.activeElement
    root.current?.focus()
    const signal = connectionSignal()
    const update = () => setVisible(!document.hidden)
    signal.addEventListener('abort', close)
    document.addEventListener('visibilitychange', update)
    return () => {
      signal.removeEventListener('abort', close)
      document.removeEventListener('visibilitychange', update)
      if (previous instanceof HTMLElement && previous.isConnected && document.activeElement === document.body) previous.focus()
    }
  }, [close])
  return <div ref={root} role="dialog" tabIndex={-1} aria-label={t('quota.title')}
    className="fixed right-3 top-14 z-[var(--z-dropdown)] max-h-[75vh] w-[min(360px,calc(100vw-24px))] space-y-3 overflow-auto rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 shadow-[var(--shadow-dropdown)]">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">{t('quota.title')}</h2>
      <Button size="sm" variant="ghost" onClick={close}>{t('common.close')}</Button>
    </div>
    <SegmentedControl<QuotaProviderId> label={t('quota.title')} value={provider} onChange={setProvider} items={[
      { value: 'grok-official', label: t('settings.providers.grokOfficialName') },
      { value: 'deepseek-account', label: t('settings.providers.deepseekAccountName') },
    ]} />
    {visible && (local
      ? <OfficialProviderQuota key={provider + account} providerId={provider} floating />
      : <p role="status">{t(connection ? 'settings.providers.quotaUnavailable' : 'common.loading')}</p>)}
  </div>
}

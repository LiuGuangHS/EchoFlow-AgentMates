import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/Button'
import { Card } from '@/components/ui/Card'
import { Checkbox } from '@/components/ui/Checkbox'
import { Input } from '@/components/ui/Input'
import { SettingsPageHeader } from '@/components/settings/SettingsSection'
import { useTranslation } from '@/i18n'
import { useSettingsStore } from '@/stores/settingsStore'
import type { NetworkProxyMode } from '@/types/settings'
import { NetworkTimeoutField } from './NetworkTimeoutField'
import { useNetworkDraft } from './useNetworkDraft'
import { webSearchModeItems } from './shared'

/**
 * The Network settings panel — outbound access for the desktop runtime.
 *
 * Voice settings link here to change the proxy. General settings also
 * exposes this network preference, with the same explicit save action.
 */
export function NetworkSettings() {
  const t = useTranslation()
  const {
    skipWebFetchPreflight,
    setSkipWebFetchPreflight,
    webSearch,
    setWebSearch,
  } = useSettingsStore()
  const [webSearchDraft, setWebSearchDraft] = useState(webSearch)
  const network = useNetworkDraft()

  useEffect(() => {
    setWebSearchDraft(webSearch)
  }, [webSearch])

  const webSearchDirty = JSON.stringify(webSearchDraft) !== JSON.stringify(webSearch)

  const NETWORK_PROXY_MODES: Array<{ value: NetworkProxyMode; label: string; description: string }> = [
    {
      value: 'direct',
      label: t('settings.general.networkProxyModeDirect'),
      description: t('settings.general.networkProxyModeDirectDescription'),
    },
    {
      value: 'system',
      label: t('settings.general.networkProxyModeSystem'),
      description: t('settings.general.networkProxyModeSystemDescription'),
    },
    {
      value: 'manual',
      label: t('settings.general.networkProxyModeManual'),
      description: t('settings.general.networkProxyModeManualDescription'),
    },
  ]

  return (
    <div className="w-full min-w-0">
      <SettingsPageHeader title={t('settings.tab.network')} />

      <div>
        <h2 className="text-[18px] font-semibold leading-tight text-[var(--color-text-primary)] mb-1" style={{ fontFamily: 'var(--font-headline)' }}>{t('settings.general.networkTitle')}</h2>
        <p className="text-sm text-[var(--color-text-tertiary)] mb-3">{t('settings.general.networkDescription')}</p>
        <Card radius="xl" surface="low" padding="none" className="@container px-4 py-4">
          <div className="grid grid-cols-1 gap-2 @xs:grid-cols-2">
            {NETWORK_PROXY_MODES.map((mode) => (
              <button
                key={mode.value}
                type="button"
                disabled={network.pending}
                onClick={() => network.changeProxy({ mode: mode.value })}
                aria-pressed={network.proxy.mode === mode.value}
                className={`rounded-[var(--radius-lg)] border px-3 py-2 text-left transition-colors ${
                  network.proxy.mode === mode.value
                    ? 'border-[var(--color-brand)] bg-[var(--color-surface-selected)] text-[var(--color-text-primary)]'
                    : 'border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-hover)]'
                }`}
              >
                <div className="text-xs font-semibold">{mode.label}</div>
                <div className="mt-1 text-[11px] leading-4 text-[var(--color-text-tertiary)]">
                  {mode.description}
                </div>
              </button>
            ))}
          </div>

          {network.proxy.mode === 'manual' && (
            <div className="mt-4">
              <Input
                id="network-proxy-url"
                label={t('settings.general.networkProxyUrl')}
                hint={t('settings.general.networkProxyUrlHint')}
                error={network.proxyError}
                value={network.proxy.url}
                placeholder="http://127.0.0.1:7890"
                autoComplete="off"
                onChange={event => network.changeProxy({ url: event.currentTarget.value })}
              />
            </div>
          )}

          <NetworkTimeoutField layout="block" timeout={network.timeout} disabled={network.pending} />

          <div className="mt-4 flex items-center justify-between gap-3">
            <p className="min-w-0 text-[11px] leading-4 text-[var(--color-text-tertiary)]">
              {t('settings.general.networkScopeHint')}
            </p>
            <Button
              size="sm"
              variant="secondary"
              className="min-w-[72px] px-4 whitespace-nowrap"
              disabled={!network.canSave}
              aria-describedby={network.saveErrorId}
              loading={network.saving}
              onClick={network.save}
            >
              {t('settings.general.networkSave')}
            </Button>
          </div>

          {network.saveError && (
            <p id={network.saveErrorId} role="alert" className="mt-2 text-[11px] leading-4 break-words text-[var(--color-error)]">
              {network.saveError}
            </p>
          )}
        </Card>
      </div>

      <div className="mt-8">
        <h2 className="text-[18px] font-semibold leading-tight text-[var(--color-text-primary)] mb-1" style={{ fontFamily: 'var(--font-headline)' }}>{t('settings.general.webFetchPreflightTitle')}</h2>
        <p className="text-sm text-[var(--color-text-tertiary)] mb-3">{t('settings.general.webFetchPreflightDescription')}</p>
        <Checkbox
          label={t('settings.general.webFetchPreflightEnabled')}
          description={t('settings.general.webFetchPreflightHint')}
          checked={skipWebFetchPreflight}
          onChange={(e) => void setSkipWebFetchPreflight(e.target.checked)}
          containerClassName="rounded-[var(--radius-xl)] border border-[var(--color-border)] bg-[var(--color-surface-container-low)] px-4 py-3 hover:border-[var(--color-border-focus)] transition-colors"
        />
      </div>

      <div className="mt-8">
        <h2 className="text-[18px] font-semibold leading-tight text-[var(--color-text-primary)] mb-1" style={{ fontFamily: 'var(--font-headline)' }}>{t('settings.general.webSearchTitle')}</h2>
        <p className="text-sm text-[var(--color-text-tertiary)] mb-3">{t('settings.general.webSearchDescription')}</p>
        <Card radius="xl" surface="low" padding="none" className="@container px-4 py-4">
          <div role="group" aria-label={t('settings.general.webSearchTitle')} className="grid grid-cols-2 @md:grid-cols-3 @4xl:grid-cols-6 gap-1.5 mb-4">
            {webSearchModeItems(t).map(({ value, label, title }) => {
              const selected = (webSearchDraft.mode ?? 'auto') === value
              return (
                <Button
                  key={value}
                  variant={selected ? 'tonal' : 'secondary'}
                  size="md"
                  className="min-w-0"
                  aria-pressed={selected}
                  onClick={() => setWebSearchDraft({ ...webSearchDraft, mode: value })}
                  title={title}
                >
                  <span className="truncate">{label}</span>
                </Button>
              )
            })}
          </div>
          <div className="grid grid-cols-1 gap-3">
            <Input
              id="web-search-tavily-key"
              type="password"
              label={t('settings.general.webSearchTavilyKey')}
              value={webSearchDraft.tavilyApiKey ?? ''}
              placeholder="tvly-..."
              autoComplete="off"
              onChange={(event) =>
                setWebSearchDraft({
                  ...webSearchDraft,
                  tavilyApiKey: event.target.value,
                })
              }
            />
            <div className="-mt-1 flex items-center justify-between gap-3 text-xs text-[var(--color-text-tertiary)]">
              <span>{t('settings.general.webSearchTavilyFreeHint')}</span>
              <a
                href="https://app.tavily.com/home"
                target="_blank"
                rel="noreferrer"
                aria-label={t('settings.general.webSearchTavilyApiKeyLink')}
                className="font-medium text-[var(--color-brand)] hover:underline whitespace-nowrap"
              >
                {t('settings.general.webSearchGetApiKey')}
              </a>
            </div>
            <Input
              id="web-search-brave-key"
              type="password"
              label={t('settings.general.webSearchBraveKey')}
              value={webSearchDraft.braveApiKey ?? ''}
              placeholder={t('settings.general.webSearchBravePlaceholder')}
              autoComplete="off"
              onChange={(event) =>
                setWebSearchDraft({
                  ...webSearchDraft,
                  braveApiKey: event.target.value,
                })
              }
            />
            <div className="-mt-1 flex items-center justify-between gap-3 text-xs text-[var(--color-text-tertiary)]">
              <span>{t('settings.general.webSearchBraveFreeHint')}</span>
              <a
                href="https://api-dashboard.search.brave.com/app/keys"
                target="_blank"
                rel="noreferrer"
                aria-label={t('settings.general.webSearchBraveApiKeyLink')}
                className="font-medium text-[var(--color-brand)] hover:underline whitespace-nowrap"
              >
                {t('settings.general.webSearchGetApiKey')}
              </a>
            </div>
            <Input
              id="web-search-deepseek-key"
              type="password"
              label={t('settings.general.webSearchDeepSeekKey')}
              value={webSearchDraft.deepseekApiKey ?? ''}
              placeholder={t('settings.general.webSearchDeepSeekPlaceholder')}
              autoComplete="off"
              onChange={(event) =>
                setWebSearchDraft({
                  ...webSearchDraft,
                  deepseekApiKey: event.target.value,
                })
              }
            />
            <div className="-mt-1 flex items-center justify-between gap-3 text-xs text-[var(--color-text-tertiary)]">
              <span>{t('settings.general.webSearchDeepSeekHint')}</span>
              <a
                href="https://platform.deepseek.com/api_keys"
                target="_blank"
                rel="noreferrer"
                aria-label={t('settings.general.webSearchDeepSeekApiKeyLink')}
                className="font-medium text-[var(--color-brand)] hover:underline whitespace-nowrap"
              >
                {t('settings.general.webSearchGetApiKey')}
              </a>
            </div>
          </div>
          <div className="mt-4 flex flex-col gap-3">
            <p className="text-xs text-[var(--color-text-tertiary)] leading-5">
              {t('settings.general.webSearchHint')}
            </p>
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="secondary"
                className="min-w-[72px] px-4 whitespace-nowrap"
                disabled={!webSearchDirty}
                onClick={() => void setWebSearch(webSearchDraft)}
              >
                {t('settings.general.webSearchSave')}
              </Button>
            </div>
          </div>
        </Card>
      </div>
    </div>
  )
}

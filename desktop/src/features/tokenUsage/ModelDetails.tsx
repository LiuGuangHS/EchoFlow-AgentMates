import { SettingsSection } from '@/components/settings/SettingsSection'
import { useTranslation, type Locale } from '../../i18n'
import { TokenAmount } from './TokenAmount'
import { formatModelCost, formatShare, seriesColor, type RankedModel } from './usageModel'

function ModelCost({ model, locale, showSource }: { model: RankedModel; locale: Locale; showSource: boolean }) {
  const t = useTranslation()
  const price = formatModelCost(model, locale)
  if (!price) return <span className="text-[var(--color-text-tertiary)]">—</span>

  const label = price.kind === 'mixed'
    ? t('slash.inspector.usage.mixedCost')
    : price.kind === 'reported'
      ? t('slash.inspector.usage.reportedCost')
      : t('settings.activity.estimatedCost')
  return (
    <>
      {showSource && <span className="block text-[11px] text-[var(--color-text-secondary)]">{label}</span>}
      <span className="font-mono">{price.value}</span>
      {model.unpriced && (
        <span className="block text-[11px] text-[var(--color-text-secondary)]">{t('settings.activity.partialCost')}</span>
      )}
    </>
  )
}

const ROW = 'grid grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_72px_minmax(84px,1fr)] items-center gap-5'

/** One line per ranked model, with a dash where no price exists. */
export function ModelDetails({ models, locale }: { models: RankedModel[]; locale: Locale }) {
  const t = useTranslation()
  if (models.length === 0) return null

  const grandTotal = models.reduce((sum, model) => sum + model.total, 0)
  const largest = models[0]?.total ?? 0
  const unpricedCount = models.reduce((sum, model) => sum + (model.unpricedCount ?? Number(model.unpriced)), 0)
  const showSource = models.some((model) => model.reportedCosts)

  return (
    <SettingsSection title={t('settings.activity.modelDetails')}>
      <div role="table" aria-label={t('settings.activity.modelUsage')}>
        <div role="row" className={`${ROW} pb-2 text-[11px] text-[var(--color-text-tertiary)]`}>
          <span role="columnheader">{t('settings.agents.model')}</span>
          <span aria-hidden="true" />
          <span role="columnheader" className="text-right">{t('settings.activity.tokens')}</span>
          <span role="columnheader" className="text-right">{t(showSource ? 'settings.activity.cost' : 'settings.activity.estimatedCost')}</span>
        </div>
        {models.map((model) => (
          <div
            key={model.id}
            role="row"
            className={`${ROW} border-t border-[var(--color-border)] py-3.5 tabular-nums`}
          >
            <span role="cell" className="flex min-w-0 items-center gap-3" title={model.id}>
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ background: seriesColor(model.series) }}
              />
              <span className="min-w-0 truncate text-[15px] font-medium text-[var(--color-text-primary)]">{model.label}</span>
            </span>
            <span role="cell" className="flex items-center gap-2">
              <span aria-hidden="true" className="h-[3px] min-w-0 flex-1 bg-[var(--color-border)]">
                <span
                  className="block h-full"
                  style={{ width: `${largest > 0 ? (model.total / largest) * 100 : 0}%`, background: seriesColor(model.series) }}
                />
              </span>
              <span className="w-10 shrink-0 text-right text-[11px] text-[var(--color-text-tertiary)]">{formatShare(model.total, grandTotal, locale)}</span>
            </span>
            <span role="cell" className="text-right text-[18px] font-medium tracking-[-0.02em] text-[var(--color-text-primary)]">
              <TokenAmount amount={model.total} locale={locale} />
            </span>
            <span role="cell" className="min-w-0 text-right text-xs [overflow-wrap:anywhere]">
              <ModelCost model={model} locale={locale} showSource={showSource} />
            </span>
          </div>
        ))}
      </div>
      {/* A partial total presented as a complete one would understate spend for anyone running
          third-party models, so say what it leaves out. */}
      {unpricedCount > 0 ? (
        <p className="mt-2 text-xs text-[var(--color-text-tertiary)]">{t('settings.activity.costExcludesModels', { count: unpricedCount })}</p>
      ) : null}
    </SettingsSection>
  )
}

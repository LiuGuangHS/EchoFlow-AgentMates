import { useId, useRef, useState } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import { buildProviderModelRow, ModelSelector } from '@/components/controls/ModelSelector'
import { Button } from '@/components/ui/Button'
import { useTranslation } from '@/i18n'
import type { SavedProvider } from '@/types/provider'
import { inheritProviderIntent } from '@/lib/runtimeSelection'
import { channelSelectionIssue, siHubSelection } from '@/lib/echoFlowChannels'
import { useSettingsStore } from '@/stores/settingsStore'
import type { RuntimeSelection } from '@/types/runtime'

type Props = {
  provider: SavedProvider
  models: readonly string[]
  billing: 'echoflowsihub.billing' | 'echoflowsihub.freeBilling' | 'echoflowsihub.paidBilling'
  modelId?: string
  busy: boolean
  adjustment?: { value?: RuntimeSelection; onChange: (draft?: RuntimeSelection) => void }
  onStart: (selection: RuntimeSelection) => void
  onDefault: (modelId: string) => void
  isDefault: boolean
}

/** Reselection also has to work when the saved channel was deleted. */
export function SiHubModelReplacement({ models, busy, onSave }: {
  models: string[]
  busy: boolean
  onSave: (modelId: string) => void
}) {
  const t = useTranslation()
  const [choice, setChoice] = useState('')
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <div className="min-w-0 flex-1 basis-56">
        <ModelSelector appearance="field" ariaLabel={t('echoflowsihub.replacementModel')} value={choice} disabled={busy}
          models={models.map(id => ({ id, name: id, description: '', context: '' }))}
          onChange={setChoice} />
      </div>
      <Button size="md" disabled={busy || !models.includes(choice)} onClick={() => onSave(choice)}>
        {t('common.save')}
      </Button>
    </div>
  )
}

/** A local preview of the next chat. Only an explicit default action writes settings. */
export function SiHubModelActions({ provider, models, billing, modelId, busy, adjustment, onStart, onDefault, isDefault }: Props) {
  const t = useTranslation()
  const controlsId = useId()
  const adjustButton = useRef<HTMLButtonElement>(null)
  const [localDraft, setLocalDraft] = useState<RuntimeSelection>()
  const draft = adjustment ? adjustment.value : localDraft
  const setDraft = adjustment?.onChange ?? setLocalDraft
  const label = t('echoflowsihub.sessionModel')
  const effort = useSettingsStore(state => state.effortLevel)
  // Keep a user's adjustment mounted while the default is being confirmed.
  if (!modelId) return null
  const selection = draft ?? siHubSelection(provider, modelId, effort)
  const issue = channelSelectionIssue(provider, models, selection)
  const cancel = () => {
    setDraft(undefined)
    adjustButton.current?.focus({ preventScroll: true })
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-3 border-t border-[var(--color-border-separator)] pt-3"
      onKeyDown={event => {
        if (draft && !busy && event.key === 'Escape' && !event.defaultPrevented) cancel()
      }}>
      <div id={controlsId} className="min-w-0 flex-1 basis-56">
        {issue === 'echoflowsihub.providerConflict' ? (
          <ModelSelector key="reselect" appearance="field" ariaLabel={label} value="" disabled={busy}
            models={models.map(id => buildProviderModelRow(provider, id, id, ''))}
            onChange={id => setDraft(siHubSelection(provider, id))} />
        ) : draft ? (
          <ModelSelector appearance="field" ariaLabel={label} disabled={busy} effortEditable
            runtimeSelection={draft} onRuntimeSelectionChange={next => setDraft(inheritProviderIntent(draft, next))}
            runtimeChoices={[{
              providerId: provider.id, providerName: provider.name, isDefault: false,
              models: models.map(id => buildProviderModelRow(provider, id, id, '')),
            }]} />
        ) : (
          <div className="text-sm font-medium [overflow-wrap:anywhere]">{modelId}</div>
        )}
        {issue && <p role="alert" className="mt-1 text-sm text-[var(--color-error)]">{t(issue)}</p>}
        <p className="mt-1 text-xs leading-5 text-[var(--color-text-secondary)]">{t(billing)}</p>
      </div>
      <div className="flex max-w-full flex-wrap items-center gap-2">
        <Button size="md" disabled={busy || !!issue} onClick={() => onStart(selection)}>
          {t('echoflowsihub.start')}
        </Button>
        {draft && (!isDefault || draft.modelId !== modelId) && <Button variant="secondary" size="md" disabled={busy || !!issue}
          onClick={() => onDefault(draft.modelId)}>
          {t('echoflowsihub.setDefault')}
        </Button>}
        <Button ref={adjustButton} size="md" variant={draft ? 'ghost' : 'secondary'} disabled={busy}
          aria-expanded={!!draft} aria-controls={controlsId}
          icon={draft ? undefined : <SlidersHorizontal size={14} strokeWidth={1.75} />}
          onClick={() => draft ? cancel() : setDraft(selection)}>
          {draft ? t('common.cancel') : t('echoflowsihub.adjust')}
        </Button>
      </div>
    </div>
  )
}

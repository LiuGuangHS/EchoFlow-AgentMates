import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Bookmark, Check, ChevronLeft, ChevronRight, Layers, Pencil, SlidersHorizontal } from 'lucide-react'

import {
  EXPERTISE_IDS,
  MAX_EXPERTISE_PRESET_NAME_LENGTH,
  PAPER_REPRODUCTION_IDS,
  type ExpertiseId,
  type ExpertisePreferences,
  type ExpertisePreset,
  type ExpertiseUpdate,
} from '../../../../src/shared/expertise'
import {
  COMPOSER_MENU_ITEM_ACTIVE,
  COMPOSER_MENU_SECTION,
  COMPOSER_MENU_SEPARATOR,
  COMPOSER_POPOVER,
} from '@/components/chat/composerMenuStyles'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { IconButton } from '@/components/ui/IconButton'
import { Input } from '@/components/ui/Input'
import { useTranslation } from '@/i18n'
import { cx } from '@/lib/cx'
import { isFormComposing, isImeComposing, pickerInputHandlers } from '@/lib/ime'

type Props = {
  value: ExpertiseId[]
  onChange: (ids: ExpertiseId[]) => void
  preferences?: ExpertisePreferences
  onUpdate: (change: ExpertiseUpdate) => Promise<void>
  projectKey?: string
  disabled?: boolean
  compact?: boolean
  thisMessageOnly?: boolean
}

type Page = 'selection' | 'presets' | 'create' | 'edit' | 'delete' | 'defaults'

const backPage: Record<Exclude<Page, 'selection'>, Page> = {
  presets: 'selection',
  defaults: 'selection',
  create: 'presets',
  edit: 'presets',
  delete: 'edit',
}

function sameSelection(a: ExpertiseId[], b: ExpertiseId[]) {
  return a.length === b.length && a.every(id => b.includes(id))
}

function ExpertiseChoices({ value, onChange, disabled, detailed }: Pick<Props, 'value' | 'onChange' | 'disabled'> & { detailed?: boolean }) {
  const t = useTranslation()
  return EXPERTISE_IDS.map(id => {
    const checked = value.includes(id)
    return (
      <Checkbox
        key={id}
        label={t(`expertise.${id}`)}
        description={detailed ? t(`expertise.${id}.description`) : undefined}
        checked={checked}
        disabled={disabled}
        onChange={() => onChange(checked ? value.filter(item => item !== id) : [...value, id])}
        containerClassName={cx(
          'rounded-[var(--radius-sm)] px-2 py-1.5 hover:bg-[var(--color-surface-hover)] [[data-touch-h5]_&]:min-h-11',
          checked && COMPOSER_MENU_ITEM_ACTIVE,
        )}
      />
    )
  })
}

function PresetRow({ name, description, selected, onApply, onEdit }: {
  name: string
  description: string
  selected: boolean
  onApply: () => void
  onEdit?: () => void
}) {
  const t = useTranslation()
  const descriptionId = useId()
  return (
    <div className="flex items-center gap-1">
      <Button
        size="sm"
        variant="ghost"
        className="min-h-12 min-w-0 flex-1 text-left"
        aria-label={name}
        aria-describedby={descriptionId}
        aria-pressed={selected}
        onClick={onApply}
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] text-[var(--color-text-primary)]" title={name}>{name}</span>
          <span id={descriptionId} className="block truncate font-normal" title={description}>{description}</span>
        </span>
        {selected && <Check aria-hidden="true" size={15} strokeWidth={1.75} className="shrink-0 text-[var(--color-brand)]" />}
      </Button>
      {onEdit && (
        <IconButton
          size="sm"
          tone="muted"
          icon={<Pencil aria-hidden="true" size={14} strokeWidth={1.75} />}
          label={t('expertise.editPreset', { name })}
          onClick={onEdit}
        />
      )}
    </div>
  )
}

export function ExpertiseSelector({ value, onChange, preferences, onUpdate, projectKey, disabled, compact, thisMessageOnly }: Props) {
  const t = useTranslation()
  const containerRef = useRef<HTMLElement | null>(null)
  const popupRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const [view, setView] = useState<Page>('selection')
  const [draft, setDraft] = useState<ExpertisePreset>({ name: '', ids: [] })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<'expertise.saveFailed' | 'expertise.conflict'>()
  const errorId = useId()

  const page = preferences || view === 'presets' ? view : 'selection'
  const paper: ExpertisePreset = { name: t('expertise.reproducePaper'), ids: [...PAPER_REPRODUCTION_IDS] }
  const presets = preferences?.presets ?? []
  const describe = (ids: ExpertiseId[]) => ids.length
    ? ids.map(id => t(`expertise.${id}`)).join(t('toolGroup.separator'))
    : t('expertise.general')
  const description = describe(value)
  const first = value[0]
  const selectedName = first && [...presets, paper].find(preset => sameSelection(preset.ids, value))?.name
  const summary = first && value.length > 1
    ? t('expertise.summary', { first: t(`expertise.${first}`), count: value.length - 1 })
    : description
  const project = projectKey?.trim() ? projectKey : undefined
  const override = project && preferences && Array.isArray(preferences.projects[project])
    ? preferences.projects[project]
    : undefined
  const name = draft.name.trim()
  // The service counts Unicode code points after trimming, unlike HTML maxLength.
  const nameError = [...name].length > MAX_EXPERTISE_PRESET_NAME_LENGTH
    ? t('expertise.nameTooLong', { max: MAX_EXPERTISE_PRESET_NAME_LENGTH })
    : page === 'create' && (paper.name === name || presets.some(preset => preset.name === name))
      ? t('expertise.duplicateName')
      : undefined
  const canSave = !!name && !nameError && draft.ids.length > 0
  const titles = {
    selection: t(thisMessageOnly ? 'expertise.thisMessage' : 'expertise.label'),
    presets: t('expertise.presets'),
    create: t('expertise.savePreset'),
    edit: t('expertise.editPreset', { name }),
    delete: t('expertise.confirmDelete', { name }),
    defaults: t('expertise.defaults'),
  }

  useLayoutEffect(() => {
    // Base UI handles opening and dismissal. Only move focus when replacing a page.
    if (page !== 'create') titleRef.current?.focus()
  }, [page])

  function navigate(next: Page) {
    setError(undefined)
    setView(next)
  }

  function apply(preset: ExpertisePreset) {
    onChange([...preset.ids])
    navigate('selection')
  }

  async function update(change: ExpertiseUpdate) {
    if (saving || disabled || !preferences) return
    setSaving(true)
    setError(undefined)
    try {
      await onUpdate(change)
      if (change.type === 'savePreset' || change.type === 'deletePreset') navigate('presets')
    } catch (reason) {
      const conflict = typeof reason === 'object' && reason !== null && 'status' in reason && reason.status === 409
      setError(conflict ? 'expertise.conflict' : 'expertise.saveFailed')
    } finally {
      setSaving(false)
    }
  }

  const triggerKey = thisMessageOnly ? 'expertise.messageTrigger' : 'expertise.trigger'
  const selection = selectedName || summary
  const label = first ? selection : t('expertise.label')
  const displayLabel = thisMessageOnly ? t('expertise.messageTrigger', { selection }) : label
  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      disabled={disabled}
      icon={<Layers aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0" />}
      className="min-h-7 min-w-0 max-w-[11rem] whitespace-nowrap [[data-touch-h5]_&]:min-h-11 [[data-touch-h5]_&]:min-w-11"
      aria-label={t(triggerKey, { selection: selectedName || description })}
      title={t(triggerKey, { selection: description })}
    >
      {(!compact || first) && <span className="truncate">{compact ? value.length : displayLabel}</span>}
    </Button>
  )
  if (disabled) return trigger

  return (
    <Popover.Root
      modal="trap-focus"
      onOpenChange={(open, details) => {
        if (details.reason === 'escape-key' && isImeComposing(details.event)) return details.cancel()
        if (open && !saving && !error) navigate('selection')
      }}
    >
      <Popover.Trigger
        render={trigger}
        ref={(element: HTMLElement | null) => {
          containerRef.current = element?.closest<HTMLElement>('[aria-modal="true"]') ?? document.body
        }}
      />
      <Popover.Portal container={containerRef}>
        <Popover.Positioner
          positionMethod="fixed"
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          className="z-[var(--z-popover)]"
        >
          <Popover.Popup
            ref={popupRef}
            initialFocus={interaction => {
              if (interaction === 'touch' || page !== 'selection') return true
              return popupRef.current?.querySelector<HTMLInputElement>('input:checked') ?? true
            }}
            className={cx(
              COMPOSER_POPOVER,
              'overflow-y-auto overscroll-contain text-[var(--color-text-primary)]',
              '[[data-touch-h5]_&_button]:min-h-11 [[data-touch-h5]_&_button]:min-w-11',
            )}
            style={{ width: 320, maxWidth: 'var(--available-width)', maxHeight: 'var(--available-height)' }}
            aria-busy={saving || undefined}
          >
            <div className="flex min-h-8 items-center gap-1 px-1">
              {page !== 'selection' && (
                <IconButton
                  size="sm"
                  tone="secondary"
                  label={t('chat.capabilities.back')}
                  icon={<ChevronLeft aria-hidden="true" size={16} strokeWidth={1.75} />}
                  disabled={saving}
                  onClick={() => navigate(backPage[page])}
                />
              )}
              <Popover.Title
                ref={titleRef}
                tabIndex={-1}
                className="min-w-0 flex-1 break-words px-1 text-[13px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
              >
                {titles[page]}
              </Popover.Title>
              {page === 'selection' && (
                <Button variant="ghost" size="sm" disabled={!value.length} onClick={() => onChange([])}>
                  {t('expertise.clear')}
                </Button>
              )}
            </div>

            {page === 'selection' && (
              <>
                <ExpertiseChoices value={value} onChange={onChange} detailed />
                <div className={COMPOSER_MENU_SEPARATOR} />
                <Button variant="ghost" size="base" block onClick={() => navigate('presets')}>
                  <Bookmark aria-hidden="true" size={14} strokeWidth={1.75} />
                  <span className="flex-1 text-left">{t('expertise.presets')}</span>
                  <ChevronRight aria-hidden="true" size={14} strokeWidth={1.75} />
                </Button>
                {preferences && (
                  <Button variant="ghost" size="base" block onClick={() => navigate('defaults')}>
                    <SlidersHorizontal aria-hidden="true" size={14} strokeWidth={1.75} />
                    <span className="flex-1 text-left">{t('expertise.defaults')}</span>
                    <ChevronRight aria-hidden="true" size={14} strokeWidth={1.75} />
                  </Button>
                )}
              </>
            )}

            {page === 'presets' && (
              <>
                <PresetRow
                  name={paper.name}
                  description={describe(paper.ids)}
                  selected={sameSelection(value, paper.ids)}
                  onApply={() => apply(paper)}
                />
                {preferences && (
                  <>
                    <div className={COMPOSER_MENU_SEPARATOR} />
                    <div className="flex items-center justify-between">
                      <h3 className={COMPOSER_MENU_SECTION}>{t('expertise.personal')}</h3>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setDraft({ name: '', ids: value })
                          navigate('create')
                        }}
                      >
                        {t('expertise.savePreset')}
                      </Button>
                    </div>
                    {presets.map(preset => (
                      <PresetRow
                        key={preset.name}
                        name={preset.name}
                        description={describe(preset.ids)}
                        selected={sameSelection(value, preset.ids)}
                        onApply={() => apply(preset)}
                        onEdit={() => {
                          setDraft(preset)
                          navigate('edit')
                        }}
                      />
                    ))}
                  </>
                )}
              </>
            )}

            {(page === 'create' || page === 'edit') && (
              <form
                className="space-y-2 py-1"
                onSubmit={event => {
                  event.preventDefault()
                  event.stopPropagation()
                  if (isFormComposing(event.currentTarget)) return
                  if (canSave) void update({ type: 'savePreset', preset: { name, ids: draft.ids } })
                }}
              >
                {page === 'create' && (
                  <Input
                    autoFocus
                    label={t('expertise.presetName')}
                    size="md"
                    containerClassName="px-2"
                    value={draft.name}
                    disabled={saving}
                    error={nameError}
                    aria-describedby={error ? errorId : undefined}
                    {...pickerInputHandlers({})}
                    onChange={event => setDraft({ ...draft, name: event.target.value })}
                  />
                )}
                <ExpertiseChoices value={draft.ids} onChange={ids => setDraft({ ...draft, ids })} disabled={saving} />
                {!draft.ids.length && <p className="px-2 text-xs text-[var(--color-text-secondary)]">{t('expertise.chooseOne')}</p>}
                <div className="flex flex-wrap justify-end gap-2 px-2">
                  {page === 'edit' && (
                    <Button variant="danger-ghost" size="base" className="mr-auto" disabled={saving} onClick={() => navigate('delete')}>
                      {t('expertise.deletePreset')}
                    </Button>
                  )}
                  <Button type="submit" size="base" disabled={!canSave} loading={saving}>
                    {t('common.save')}
                  </Button>
                </div>
              </form>
            )}

            {page === 'delete' && (
              <div className="flex justify-end gap-2 p-2">
                <Button variant="secondary" size="base" disabled={saving} onClick={() => navigate('edit')}>{t('common.cancel')}</Button>
                <Button variant="danger" size="base" loading={saving} onClick={() => void update({ type: 'deletePreset', name })}>
                  {t('common.delete')}
                </Button>
              </div>
            )}

            {page === 'defaults' && preferences && (
              <div className="space-y-2 p-2 text-[13px]">
                <p>{t('expertise.current', { selection: description })}</p>
                {project && (
                  <>
                    <div className={COMPOSER_MENU_SEPARATOR} />
                    <h3 className="font-medium">{t('expertise.projectDefault')}</h3>
                    <p aria-live="polite" className="text-xs text-[var(--color-text-secondary)]">
                      {override ? describe(override) : t('expertise.inherit')}
                    </p>
                    <div className="flex flex-wrap gap-1">
                      <Button
                        size="base"
                        variant="secondary"
                        disabled={saving || (!!override && sameSelection(override, value))}
                        onClick={() => void update({ type: 'project', projectKey: project, ids: value })}
                      >
                        {t('expertise.setProject')}
                      </Button>
                      {override && (
                        <Button
                          size="base"
                          variant="ghost"
                          disabled={saving}
                          onClick={() => void update({ type: 'project', projectKey: project, ids: null })}
                        >
                          {t('expertise.resetProject')}
                        </Button>
                      )}
                    </div>
                  </>
                )}
                <div className={COMPOSER_MENU_SEPARATOR} />
                <h3 className="font-medium">{t('expertise.globalDefault')}</h3>
                <p aria-live="polite" className="text-xs text-[var(--color-text-secondary)]">{describe(preferences.defaults)}</p>
                <Button
                  size="base"
                  variant="secondary"
                  disabled={saving || sameSelection(preferences.defaults, value)}
                  onClick={() => void update({ type: 'defaults', ids: value })}
                >
                  {t('expertise.setGlobal')}
                </Button>
              </div>
            )}

            {error && <Popover.Description id={errorId} role="alert" className="p-2 text-xs text-[var(--color-error)]">{t(error)}</Popover.Description>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

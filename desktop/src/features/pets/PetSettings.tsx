import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createStore, useStore } from 'zustand'
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  FolderOpen,
  Grid3X3,
  ImageIcon,
  Palette,
  Plus,
  RefreshCw,
} from 'lucide-react'
import { ApiError } from '@/api/client'
import { connectionSignal, subscribeConnection } from '@/api/connectionLifetime'
import {
  desktopUiPreferencesApi,
  type DesktopPetPreferences,
} from '../../api/desktopUiPreferences'
import actionSheetGuideEn from '../../assets/pets/action-sheet-guide.en.png'
import actionSheetGuideZh from '../../assets/pets/action-sheet-guide.zh.png'
import { useSettingsStore } from '../../stores/settingsStore'
import { Badge } from '@/components/ui/Badge'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { Input } from '@/components/ui/Input'
import { LoadingState } from '@/components/ui/LoadingState'
import { Modal } from '@/components/ui/Modal'
import { TextArea } from '@/components/ui/TextArea'
import { SettingsRange } from '@/components/settings/SettingsRange'
import {
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
  SettingsSwitchRow,
} from '@/components/settings/SettingsSection'
import { useTranslation, type TranslationKey } from '../../i18n'
import { getDesktopHost } from '../../lib/desktopHost'
import { BUILTIN_PETS } from './builtinPets'
import { PetRenderer } from './PetRenderer'
import { importPetFromActionSheet } from './petSheetImport'
import type { CustomPet, PetDescriptor } from './types'

const PET_SIZE_MIN = 96
const PET_SIZE_MAX = 192
const PET_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * `guided` and `atlas` share the same import pipeline; they differ only in whether
 * the walkthrough is shown first.
 */
type PetCreationMethod = 'image' | 'guided' | 'atlas'

const PET_CREATE_ERROR_KEYS: Record<string, TranslationKey> = {
  'invalid-id': 'settings.pets.createError.invalidId',
  'duplicate-id': 'settings.pets.createError.duplicateId',
  'unsupported-image-format': 'settings.pets.createError.unsupportedFormat',
  'image-too-large': 'settings.pets.createError.imageTooLarge',
  'total-image-bytes-exceeded': 'settings.pets.createError.imageTooLarge',
  'decode-budget-exceeded': 'settings.pets.createError.imageTooLarge',
  'invalid-image': 'settings.pets.createError.invalidImage',
  'opaque-background': 'settings.pets.createError.opaqueBackground',
  'missing-image': 'settings.pets.createError.invalidImage',
  'symlink-image': 'settings.pets.createError.invalidImage',
  'invalid-renderer': 'settings.pets.createError.invalidImage',
  'invalid-sprite-version': 'settings.pets.createError.invalidImage',
  'invalid-manifest-version': 'settings.pets.createError.invalidImage',
  'root-invalid': 'settings.pets.createError.storage',
  'directory-changed': 'settings.pets.createError.storage',
  'io-error': 'settings.pets.createError.storage',
}

function petCreateErrorKey(method: PetCreationMethod, code: string): TranslationKey {
  if (code === 'invalid-image-dimensions') {
    return method === 'image'
      ? 'settings.pets.createError.imageDimensions'
      : 'settings.pets.createError.atlasDimensions'
  }
  return PET_CREATE_ERROR_KEYS[code] ?? 'settings.pets.createError'
}

type PetKey = keyof DesktopPetPreferences
type PetEdit = {
  value: DesktopPetPreferences[PetKey]
  revision: number
  pending?: Promise<void>
  error?: 'failed' | 'unknown'
}

// Switching settings pages can unmount this editor before a write settles.
const pendingEditors = new WeakMap<AbortSignal, ReturnType<typeof createPetEditor>>()

async function persistPetField<K extends PetKey>(owner: AbortSignal, key: K, value: DesktopPetPreferences[K]) {
  try {
    const result = await desktopUiPreferencesApi.updatePetPreferences({ [key]: value })
    const pet = 'preferences' in result ? result.preferences.pet : result.pet
    if (result.ok && pet?.[key] !== undefined) return pet[key]
  } catch (error) {
    if (error instanceof ApiError && [400, 401, 403, 404, 405, 409, 422].includes(error.status)) return
  }

  // A lost receipt can follow a committed PUT. Reconcile it with a read only.
  if (owner.aborted) return
  const { pet } = await desktopUiPreferencesApi.getPetPreferences()
  if (pet[key] === undefined) throw new Error('Missing pet preference in confirmation')
  return pet[key]
}

function createPetEditor(owner: AbortSignal) {
  const view = createStore<{ pet: DesktopPetPreferences | null; error?: PetEdit['error'] }>(() => ({ pet: null }))
  const edits = new Map<PetKey, PetEdit>()
  let confirmed: DesktopPetPreferences
  let revision = 0
  let lastRead = 0
  let selectionRevision = 0

  function publish() {
    if (owner.aborted) return
    const pet = { ...confirmed }
    let error: PetEdit['error']
    for (const [key, edit] of edits) {
      if (edit.pending) Object.assign(pet, { [key]: edit.value })
      else if (edit.error === 'unknown' || !error) error = edit.error
    }
    // Returning to the original pet is also a newer choice.
    if (view.getState().pet?.selectedPetId !== pet.selectedPetId) selectionRevision++
    view.setState({ pet, error })
  }

  async function read(manual = false) {
    if (owner.aborted) return
    const started = ++revision
    const { preferences } = await desktopUiPreferencesApi.getPreferences()
    if (owner.aborted || started < lastRead) return
    lastRead = started
    const pet = { ...preferences.pet }
    for (const [key, edit] of edits) {
      // A focus refresh can start while the field is being written and
      // finish after its receipt. Accept unrelated fields from that read.
      if (edit.pending || edit.revision > started) {
        Object.assign(pet, { [key]: confirmed[key] })
      } else if (edit.error === 'unknown') {
        edit.error = pet[key] === edit.value ? undefined : 'failed'
      } else if (manual) {
        edit.error = undefined
      }
    }
    confirmed = pet
    publish()
  }

  async function save<K extends PetKey>(key: K, value: DesktopPetPreferences[K]) {
    if (!confirmed || owner.aborted) return
    const previous = edits.get(key)?.pending
    const enabledAtStart = edits.get('enabled')
    const edit: PetEdit = { value, revision: ++revision }
    edits.set(key, edit)
    pendingEditors.set(owner, editor)

    function ownsWindow() {
      if (owner.aborted || edits.get(key) !== edit) return false
      if (key === 'enabled') return true
      return key === 'selectedPetId' && confirmed.enabled && !enabledAtStart?.pending && edits.get('enabled') === enabledAtStart
    }

    async function write(requested: DesktopPetPreferences[K]) {
      try {
        const saved = await persistPetField(owner, key, requested)
        if (owner.aborted) return false
        if (saved !== undefined) confirmed[key] = saved
        if (saved === requested) return true
        edit.error = 'failed'
      } catch {
        edit.error = 'unknown'
      }
      return false
    }

    async function persist() {
      if (owner.aborted) return
      const before = confirmed[key]
      if (!await write(value) || !ownsWindow()) return
      const host = getDesktopHost()
      if (!host.isDesktop) return
      const syncWindow = () => confirmed.enabled ? host.pets.show() : host.pets.hide()
      try {
        await syncWindow()
      } catch {
        if (!ownsWindow()) return
        // Compensate only the field that required the failed window change.
        edit.error = 'failed'
        edit.value = before
        if (before === value || !await write(before) || !ownsWindow()) return
        await syncWindow().catch(() => undefined)
      }
    }

    edit.pending = previous ? previous.then(persist) : persist()
    publish()
    try {
      await edit.pending
    } finally {
      edit.pending = undefined
      edit.revision = ++revision
      if (edits.get(key) === edit) publish()
      if (![...edits.values()].some(item => item.pending)) pendingEditors.delete(owner)
    }
  }

  const editor = {
    view,
    read,
    save,
    get selectionRevision() { return selectionRevision },
  }
  return editor
}

export function PetSettings() {
  const t = useTranslation()
  const sizeId = useId()
  const desktopAvailable = getDesktopHost().isDesktop
  const owner = useSyncExternalStore(subscribeConnection, connectionSignal)
  const editor = useMemo(() => pendingEditors.get(owner) ?? createPetEditor(owner), [owner])
  const { pet: preferences, error } = useStore(editor.view)
  const catalogRevision = useRef(0)
  const [customPets, setCustomPets] = useState<CustomPet[]>([])
  const [invalidPetCount, setInvalidPetCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createMethod, setCreateMethod] = useState<PetCreationMethod | null>(null)
  const [createForm, setCreateForm] = useState({ slug: '', displayName: '', description: '' })
  const [walkthroughVisible, setWalkthroughVisible] = useState(false)
  const [promptCopied, setPromptCopied] = useState(false)
  const [guideExpanded, setGuideExpanded] = useState(false)
  const locale = useSettingsStore((s) => s.locale)
  const actionSheetGuide = locale === 'zh' || locale === 'zh-TW'
    ? actionSheetGuideZh
    : actionSheetGuideEn

  const beginCatalogRequest = useCallback(() => {
    const request = ++catalogRevision.current
    return () => !owner.aborted && request === catalogRevision.current
  }, [owner])

  const load = useCallback(async () => {
    const isCurrent = beginCatalogRequest()
    setLoading(true)
    setLoadError(false)
    setSaveError(null)
    setCreateOpen(false)
    setCreateBusy(false)

    try {
      const host = getDesktopHost()
      const [, petsResult] = await Promise.all([
        editor.read(true),
        host.isDesktop ? host.pets.list() : Promise.resolve({ pets: [], errors: [] }),
      ])
      if (!isCurrent()) return
      setCustomPets(petsResult.pets.map((pet) => ({ source: 'custom' as const, ...pet })))
      setInvalidPetCount(petsResult.errors.length)
    } catch {
      if (isCurrent()) setLoadError(true)
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [beginCatalogRequest, editor])

  useEffect(() => {
    void load()
    return () => { catalogRevision.current++ }
  }, [load])

  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | undefined
    const refreshPreferences = () => {
      if (!cancelled) void editor.read().catch(() => {})
    }

    window.addEventListener('focus', refreshPreferences)
    if (getDesktopHost().isDesktop) {
      void getDesktopHost().pets.onVisibilityChanged(refreshPreferences)
        .then((stop) => {
          if (cancelled) stop()
          else unlisten = stop
        })
        .catch(() => {})
    }
    return () => {
      cancelled = true
      window.removeEventListener('focus', refreshPreferences)
      unlisten?.()
    }
  }, [editor])

  function updatePreference<K extends PetKey>(key: K, value: DesktopPetPreferences[K]) {
    setSaveError(null)
    void editor.save(key, value)
  }

  const handleOpenFolder = async () => {
    setSaveError(null)
    try {
      await getDesktopHost().pets.openFolder()
    } catch {
      setSaveError(t('settings.pets.openFolderError'))
    }
  }

  const createFormValid = PET_ID_PATTERN.test(createForm.slug)
    && createForm.slug.length <= 73
    && createForm.displayName.trim().length > 0
    && createForm.description.trim().length > 0

  const resetCreateDialog = () => {
    setCreateOpen(false)
    setCreateMethod(null)
    setCreateError(null)
    setCreateForm({ slug: '', displayName: '', description: '' })
    setWalkthroughVisible(false)
    setPromptCopied(false)
    setGuideExpanded(false)
  }

  const selectCreateMethod = (method: PetCreationMethod) => {
    setCreateMethod(method)
    setCreateError(null)
    setWalkthroughVisible(method === 'guided')
  }

  const handleCopyPrompt = async () => {
    try {
      await getDesktopHost().clipboard.writeText(t('settings.pets.guide.prompt'))
      setPromptCopied(true)
      window.setTimeout(() => setPromptCopied(false), 2000)
    } catch {
      setCreateError(t('settings.pets.guide.copyFailed'))
    }
  }

  const handleSaveGuide = async () => {
    try {
      const response = await fetch(actionSheetGuide)
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'pet-action-sheet-guide.png'
      link.click()
      URL.revokeObjectURL(url)
    } catch {
      setCreateError(t('settings.pets.guide.saveFailed'))
    }
  }

  const handleCreate = async () => {
    if (!createMethod || !createFormValid || createBusy || !preferences) return
    const isCurrent = beginCatalogRequest()
    const selectionAtStart = editor.selectionRevision
    setCreateBusy(true)
    setCreateError(null)
    setSaveError(null)

    const host = getDesktopHost()
    let created: { id: string } | { errorCode: string } | null
    try {
      const input = {
        slug: createForm.slug,
        displayName: createForm.displayName.trim(),
        description: createForm.description.trim(),
        dialogTitle: createMethod === 'image'
          ? t('settings.pets.dialog.imageTitle')
          : t('settings.pets.dialog.atlasTitle'),
        dialogFilterName: createMethod === 'image'
          ? t('settings.pets.dialog.imageFilter')
          : t('settings.pets.dialog.atlasFilter'),
      }
      if (createMethod === 'image') {
        created = await host.pets.createFromImage(input)
      } else {
        // Normalizes an action sheet of any size into the v2 grid before install.
        const outcome = await importPetFromActionSheet(host, input)
        created = outcome.status === 'cancelled'
          ? null
          : outcome.status === 'created'
            ? { id: outcome.id }
            : { errorCode: outcome.errorCode }
      }
    } catch {
      if (!isCurrent()) return
      setCreateError(t('settings.pets.createError'))
      setCreateBusy(false)
      return
    }

    if (!isCurrent()) return
    if (!created) {
      setCreateBusy(false)
      return
    }

    if ('errorCode' in created) {
      setCreateError(t(petCreateErrorKey(createMethod, created.errorCode)))
      setCreateBusy(false)
      return
    }

    resetCreateDialog()

    try {
      const petsResult = await host.pets.list()
      if (!isCurrent()) return
      setCustomPets(petsResult.pets.map((pet) => ({ source: 'custom' as const, ...pet })))
      setInvalidPetCount(petsResult.errors.length)
    } catch {
      if (!isCurrent()) return
      setSaveError(t('settings.pets.loadError'))
    }

    if (editor.selectionRevision === selectionAtStart) {
      await editor.save('selectedPetId', created.id)
    }
    if (isCurrent()) setCreateBusy(false)
  }

  const pets: readonly PetDescriptor[] = [...BUILTIN_PETS, ...customPets]
  const sizeText = preferences ? t('common.pixelSize', { size: preferences.size }) : ''
  const message = error ? t(error === 'unknown' ? 'remoteHost.syncUnknown' : 'settings.pets.saveError') : saveError

  return (
    <div className="w-full min-w-0">
      <SettingsPageHeader title={t('settings.pets.title')} description={t('settings.pets.subtitle')} />

      {loading ? (
        <div className="mt-7">
          <LoadingState label={t('settings.pets.loading')} variant="dashed" size="md" />
        </div>
      ) : loadError || !preferences ? (
        <div className="mt-7">
          <ErrorState
            title={t('settings.pets.loadError')}
            onRetry={() => void load()}
            retryLabel={t('settings.pets.retry')}
            size="md"
          />
        </div>
      ) : (
        <>
          <SettingsGroup className="mt-7">
            <SettingsSwitchRow
              title={t('settings.pets.enableTitle')}
              description={t('settings.pets.enableDescription')}
              checked={preferences.enabled}
              disabled={!desktopAvailable}
              onChange={checked => updatePreference('enabled', checked)}
            />
          </SettingsGroup>

          <PetCatalog
            title={t('settings.pets.builtInTitle')}
            pets={pets.filter((pet) => pet.source === 'builtin')}
            selectedPetId={preferences.selectedPetId}
            selectedLabel={t('settings.pets.selected')}
            selectLabel={t('settings.pets.select')}
            onSelect={id => updatePreference('selectedPetId', id)}
          />

          <SettingsSection
            title={t('settings.pets.customTitle')}
            action={(
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus size={14} strokeWidth={1.75} aria-hidden="true" />}
                  disabled={!desktopAvailable}
                  onClick={() => {
                    setCreateError(null)
                    setCreateMethod(null)
                    setCreateForm({ slug: '', displayName: '', description: '' })
                    setCreateOpen(true)
                  }}
                >
                  {t('settings.pets.create')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />}
                  onClick={() => void load()}
                >
                  {t('settings.pets.refresh')}
                </Button>
              </>
            )}
          >
            {customPets.length > 0 ? (
              <PetCatalog
                pets={customPets}
                selectedPetId={preferences.selectedPetId}
                selectedLabel={t('settings.pets.selected')}
                selectLabel={t('settings.pets.select')}
                onSelect={id => updatePreference('selectedPetId', id)}
              />
            ) : (
              <EmptyState description={t('settings.pets.customEmpty')} variant="dashed" size="md" />
            )}
            {invalidPetCount > 0 && (
              <p role="status" className="mt-2 text-xs text-[var(--color-on-warning-container)]">
                {t('settings.pets.invalidCustom', { count: invalidPetCount })}
              </p>
            )}
          </SettingsSection>

          <SettingsSection title={t('settings.pets.appearanceTitle')}>
            <SettingsGroup>
              <SettingsRow
                title={t('settings.pets.size')}
                description={t('settings.pets.sizeDescription')}
                htmlFor={sizeId}
                layout="inline"
                footer={(
                  <SettingsRange
                    id={sizeId}
                    min={PET_SIZE_MIN}
                    max={PET_SIZE_MAX}
                    step={8}
                    value={preferences.size}
                    valueText={sizeText}
                    onChange={size => updatePreference('size', size)}
                  />
                )}
              >
                <output htmlFor={sizeId} className="font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
                  {sizeText}
                </output>
              </SettingsRow>
              <SettingsSwitchRow
                title={t('settings.pets.motion')}
                description={t('settings.pets.motionDescription')}
                checked={preferences.motionEnabled}
                onChange={checked => updatePreference('motionEnabled', checked)}
              />
              <SettingsSwitchRow
                title={t('settings.pets.showTaskPanel')}
                description={t('settings.pets.showTaskPanelDescription')}
                checked={preferences.showTaskPanel}
                onChange={checked => updatePreference('showTaskPanel', checked)}
              />
            </SettingsGroup>
          </SettingsSection>

          <SettingsGroup className="mt-7">
            <SettingsRow
              title={t('settings.pets.folderTitle')}
              description={<span className="break-all">{t('settings.pets.folderDescription')}</span>}
            >
              <Button
                variant="secondary"
                size="sm"
                icon={<FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />}
                disabled={!desktopAvailable}
                onClick={() => void handleOpenFolder()}
              >
                {t('settings.pets.openFolder')}
              </Button>
            </SettingsRow>
          </SettingsGroup>
        </>
      )}

      {message && <p role="alert" className="mt-4 text-[13px] text-[var(--color-error)]">{message}</p>}

      <Modal
        open={createOpen}
        width={640}
        title={t('settings.pets.createTitle')}
        onClose={() => {
          if (!createBusy) resetCreateDialog()
        }}
        footer={(
          <>
            <Button variant="secondary" disabled={createBusy} onClick={resetCreateDialog}>
              {t('settings.pets.createCancel')}
            </Button>
            {walkthroughVisible ? (
              <Button onClick={() => setWalkthroughVisible(false)}>
                {t('settings.pets.guide.continue')}
              </Button>
            ) : createMethod && (
              <Button
                loading={createBusy}
                disabled={!createFormValid}
                onClick={() => void handleCreate()}
              >
                {createMethod === 'image'
                  ? t('settings.pets.createImageSubmit')
                  : t('settings.pets.createAtlasSubmit')}
              </Button>
            )}
          </>
        )}
      >
        {createMethod === null ? (
          <div className="space-y-3">
            <p className="text-[13px] leading-5 text-[var(--color-text-secondary)]">
              {t('settings.pets.createMethodIntro')}
            </p>
            <CreationMethodCard
              icon={<ImageIcon size={18} strokeWidth={1.75} aria-hidden="true" />}
              title={t('settings.pets.createImageTitle')}
              description={t('settings.pets.createImageDescription')}
              detail={t('settings.pets.createImageDetail')}
              badge={t('settings.pets.createImageBadge')}
              onClick={() => selectCreateMethod('image')}
            />
            <CreationMethodCard
              icon={<Palette size={18} strokeWidth={1.75} aria-hidden="true" />}
              title={t('settings.pets.createAiTitle')}
              description={t('settings.pets.createAiDescription')}
              detail={t('settings.pets.createAiDetail')}
              badge={t('settings.pets.createRecommended')}
              onClick={() => selectCreateMethod('guided')}
            />
            <CreationMethodCard
              icon={<Grid3X3 size={18} strokeWidth={1.75} aria-hidden="true" />}
              title={t('settings.pets.createAtlasTitle')}
              description={t('settings.pets.createAtlasDescription')}
              detail={t('settings.pets.createAtlasDetail')}
              onClick={() => selectCreateMethod('atlas')}
            />
          </div>
        ) : walkthroughVisible ? (
          <div className="space-y-4">
            <Button
              variant="link"
              size="sm"
              icon={<ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />}
              onClick={() => {
                setCreateMethod(null)
                setCreateError(null)
                setWalkthroughVisible(false)
              }}
            >
              {t('settings.pets.createBack')}
            </Button>

            <p className="text-[13px] leading-5 text-[var(--color-text-secondary)]">
              {t('settings.pets.guide.intro')}
            </p>

            <GuideStep index={1} title={t('settings.pets.guide.step1Title')}>
              <p className="text-xs leading-5 text-[var(--color-text-secondary)]">
                {t('settings.pets.guide.step1Body')}
              </p>
              <div className="mt-2 rounded-[var(--radius-md)] bg-[var(--color-surface-container)]">
                {/* Body face, not mono: the prompt is prose (Chinese in zh), and
                    CJK set in a monospace face picks up typewriter gaps. */}
                <pre className="max-h-56 overflow-y-auto whitespace-pre-wrap px-3 py-2.5 text-xs leading-5 text-[var(--color-text-primary)]" style={{ fontFamily: 'var(--font-body)' }}>
                  {t('settings.pets.guide.prompt')}
                </pre>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={promptCopied
                    ? <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                    : <Copy size={14} strokeWidth={1.75} aria-hidden="true" />}
                  onClick={() => void handleCopyPrompt()}
                >
                  {promptCopied
                    ? t('settings.pets.guide.promptCopied')
                    : t('settings.pets.guide.promptCopy')}
                </Button>
              </div>
              <p className="mt-2 text-xs leading-4 text-[var(--color-text-tertiary)]">
                {t('settings.pets.guide.step1Tools')}
              </p>
            </GuideStep>

            <GuideStep index={2} title={t('settings.pets.guide.step2Title')}>
              <p className="text-xs leading-5 text-[var(--color-text-secondary)]">
                {t('settings.pets.guide.step2Body')}
              </p>
              <ul className="mt-2 space-y-1">
                {([
                  'settings.pets.guide.check1',
                  'settings.pets.guide.check2',
                  'settings.pets.guide.check3',
                ] as const).map((key) => (
                  <li key={key} className="flex items-start gap-1.5 text-xs leading-5 text-[var(--color-text-secondary)]">
                    <Check size={14} strokeWidth={1.75} className="mt-0.5 flex-none text-[var(--color-success)]" aria-hidden="true" />
                    <span>{t(key)}</span>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="mt-2.5 block w-full overflow-hidden rounded-[var(--radius-md)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)]"
                onClick={() => setGuideExpanded((current) => !current)}
                aria-label={t('settings.pets.guide.templateAlt')}
              >
                <img
                  src={actionSheetGuide}
                  alt={t('settings.pets.guide.templateAlt')}
                  className={guideExpanded ? 'w-full' : 'h-40 w-full object-cover object-top'}
                />
              </button>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Download size={14} strokeWidth={1.75} aria-hidden="true" />}
                  onClick={() => void handleSaveGuide()}
                >
                  {t('settings.pets.guide.saveTemplate')}
                </Button>
                <span className="text-xs leading-4 text-[var(--color-text-tertiary)]">
                  {guideExpanded
                    ? t('settings.pets.guide.templateCollapse')
                    : t('settings.pets.guide.templateExpand')}
                </span>
              </div>
            </GuideStep>

            <GuideStep index={3} title={t('settings.pets.guide.step3Title')}>
              <p className="text-xs leading-5 text-[var(--color-text-secondary)]">
                {t('settings.pets.guide.step3Body')}
              </p>
            </GuideStep>
          </div>
        ) : (
          <div className="space-y-4">
            <Button
              variant="link"
              size="sm"
              icon={<ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />}
              disabled={createBusy}
              onClick={() => {
                if (createMethod === 'guided') {
                  setWalkthroughVisible(true)
                  setCreateError(null)
                  return
                }
                setCreateMethod(null)
                setCreateError(null)
              }}
            >
              {createMethod === 'guided'
                ? t('settings.pets.guide.backToSteps')
                : t('settings.pets.createBack')}
            </Button>
            <div className="rounded-[var(--radius-md)] bg-[var(--color-surface-container)] px-3.5 py-3">
              <h3 className="text-[13px] font-semibold text-[var(--color-text-primary)]">
                {createMethod === 'image' ? t('settings.pets.createImageTitle')
                  : createMethod === 'guided' ? t('settings.pets.createAiTitle')
                    : t('settings.pets.createAtlasTitle')}
              </h3>
              <p className="mt-1 text-xs leading-5 text-[var(--color-text-tertiary)]">
                {createMethod === 'image'
                  ? t('settings.pets.createImageHint')
                  : t('settings.pets.createAtlasHint')}
              </p>
            </div>
            <Input
              label={t('settings.pets.createId')}
              hint={t('settings.pets.createIdHint')}
              value={createForm.slug}
              maxLength={73}
              placeholder="moon-cat"
              onChange={(event) => setCreateForm((current) => ({ ...current, slug: event.target.value }))}
            />
            <Input
              label={t('settings.pets.createName')}
              value={createForm.displayName}
              maxLength={80}
              onChange={(event) => setCreateForm((current) => ({ ...current, displayName: event.target.value }))}
            />
            <TextArea
              label={t('settings.pets.createDescription')}
              className="min-h-24 resize-y"
              rows={3}
              value={createForm.description}
              maxLength={500}
              onChange={(event) => setCreateForm((current) => ({ ...current, description: event.target.value }))}
            />
            {createError && <p role="alert" className="text-[13px] text-[var(--color-error)]">{createError}</p>}
          </div>
        )}
      </Modal>
    </div>
  )
}

function GuideStep({
  index,
  title,
  children,
}: {
  index: number
  title: string
  children: ReactNode
}) {
  return (
    <section className="rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-3.5">
      <div className="flex items-center gap-2">
        <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full bg-[var(--color-surface-container)] text-[11px] font-medium tabular-nums text-[var(--color-text-secondary)]">
          {index}
        </span>
        <h4 className="text-[13px] font-semibold text-[var(--color-text-primary)]">
          {title}
        </h4>
      </div>
      <div className="mt-2">{children}</div>
    </section>
  )
}

function CreationMethodCard({
  icon,
  title,
  description,
  detail,
  badge,
  disabled = false,
  onClick,
}: {
  icon: ReactNode
  title: string
  description: string
  detail: string
  badge?: string
  disabled?: boolean
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      className="group flex w-full items-start gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)] p-4 text-left transition-[border-color,background-color] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-border-focus)] enabled:hover:border-[var(--color-outline)] enabled:hover:bg-[var(--color-surface-hover)] motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-55"
      disabled={disabled}
      onClick={onClick}
    >
      <span className="flex h-8 w-8 flex-none items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container)] text-[var(--color-text-secondary)]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium text-[var(--color-text-primary)]">{title}</span>
          {badge && <Badge tone="neutral" size="sm">{badge}</Badge>}
        </span>
        <span className="mt-1 block text-xs leading-5 text-[var(--color-text-secondary)]">{description}</span>
        <span className="mt-0.5 block text-xs leading-4 text-[var(--color-text-tertiary)]">{detail}</span>
      </span>
    </button>
  )
}

function PetCatalog({
  title,
  pets,
  selectedPetId,
  selectedLabel,
  selectLabel,
  onSelect,
}: {
  title?: string
  pets: readonly PetDescriptor[]
  selectedPetId: string
  selectedLabel: string
  selectLabel: string
  onSelect: (id: string) => void
}) {
  const t = useTranslation()
  const grid = (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {pets.map((pet) => {
        const selected = pet.id === selectedPetId
        return (
          <article
            key={pet.id}
            className={`flex items-center gap-3 rounded-[var(--radius-lg)] p-3 transition-[background-color,border-color] duration-150 ease-out ${
              selected
                ? 'border-[1.5px] border-[var(--color-primary-fixed-dim)] bg-[var(--color-surface-hover)]'
                : 'border border-[var(--color-border)] bg-[var(--color-surface-container-lowest)]'
            }`}
          >
            <PetPreview pet={pet} />
            <div className="min-w-0 flex-1">
              <h3 className="text-[13px] font-medium text-[var(--color-text-primary)]">{pet.displayName}</h3>
              <p className="mt-0.5 text-xs leading-[1.5] text-[var(--color-text-tertiary)]">
                {pet.source === 'builtin' ? t(pet.descriptionKey) : pet.description}
              </p>
            </div>
            <Button
              variant={selected ? 'ghost' : 'secondary'}
              size="sm"
              disabled={selected}
              aria-pressed={selected}
              onClick={() => onSelect(pet.id)}
            >
              {selected ? selectedLabel : selectLabel}
            </Button>
          </article>
        )
      })}
    </div>
  )
  return title ? <SettingsSection title={title}>{grid}</SettingsSection> : grid
}

function PetPreview({ pet }: { pet: PetDescriptor }) {
  return (
    <div
      className="flex h-16 w-16 flex-none items-center justify-center rounded-[var(--radius-md)] bg-[var(--color-surface-container)]"
      // A built-in pet keeps its own faint tint: the accent is part of the
      // pet's identity data, not a chrome color.
      style={{ backgroundColor: pet.source === 'builtin' ? `${pet.accent}18` : undefined }}
    >
      <PetRenderer pet={pet} state="idle" size={54} motionEnabled={false} />
    </div>
  )
}

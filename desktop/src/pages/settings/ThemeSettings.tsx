import { useEffect, useId, useRef, useState } from 'react'
import { Check, Palette } from 'lucide-react'
import { resolveThemeColors, themePalettes, type SavedTheme, type ThemeManifest } from '@/api/themes'
import {
  SettingsBlock, SettingsGroup, SettingsPageHeader, SettingsRow, SettingsSection, SettingsSwitchRow,
} from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { FilePickerButton } from '@/components/ui/FilePickerButton'
import { Input } from '@/components/ui/Input'
import { Modal } from '@/components/ui/Modal'
import { SelectField } from '@/components/ui/SelectField'
import { SideChatSurface } from '@/components/sideChat/SideChatSurface'
import { downloadTheme } from '@/features/theme/themePack'
import { useTranslation, type TranslationKey } from '@/i18n'
import { getDesktopHost } from '@/lib/desktopHost'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { subscribeConnection } from '@/api/connectionLifetime'
import { useSideChatStore } from '@/stores/sideChatStore'
import { draftFailure, useThemeStore } from '@/stores/themeStore'
import { useUIStore } from '@/stores/uiStore'
import { paletteOptions } from '@/theme/paletteOptions'

const fields = [
  ['--cc-bg', 'background'], ['--cc-s0', 'sidebar'], ['--cc-t1', 'foreground'],
  ['--cc-t2', 'secondary'], ['--cc-ac', 'accent'],
] as const

type ThemeLabel = typeof fields[number][1] | 'title' | 'new' | 'base' | 'saveApply' | 'copy' | 'restore'
  | 'export' | 'wallpaper' | 'mascot' | 'prompt' | 'hint' | 'invalid' | 'contrast' | 'conflict' | 'redo'
  | 'deleteConfirm' | 'unavailable'
  | 'studio' | 'studioPrompt' | 'studioError'

function themeKey(label: ThemeLabel) {
  return ('settings.themes.' + label) as TranslationKey
}

function FilePicker({ kind, disabled }: { kind?: 'wallpaper' | 'mascot'; disabled: boolean }) {
  const t = useTranslation()
  const label = kind ? t(themeKey(kind)) : t('configImport.import')
  const importFile = useThemeStore(state => state.importFile)
  return (
    <FilePickerButton
      label={label}
      size="sm"
      disabled={disabled}
      accept={kind ? 'image/png,image/jpeg,image/webp' : '.json,.zip'}
      onPick={file => void importFile(file, kind)}
    />
  )
}

function ThemeEditor({ draft }: { draft: ThemeManifest }) {
  const t = useTranslation()
  const paletteId = useId()
  const [prompt, setPrompt] = useState('')
  const store = useThemeStore()
  const { saving, patch, save, targetId, preview, setPreview, history, future } = store
  const invalid = draftFailure(draft)
  const colors = invalid ? { ...themePalettes[draft.base], ...draft.tokens } : resolveThemeColors(draft)
  const expired = !!targetId && store.editRevision !== store.snapshot?.revision
  const issue = invalid ?? store.error ?? (expired ? 'conflict' : null)
  const canSave = !saving && !invalid && !expired

  return (
    <SettingsGroup className="@container/theme-editor">
      <SettingsSwitchRow title={t('workspace.preview')} checked={preview} onChange={setPreview} disabled={!!invalid} />
      <SettingsBlock className="grid gap-3 @md/theme-editor:grid-cols-2">
        <Input
          label={t('settings.mcp.form.name')}
          value={draft.name}
          maxLength={100}
          onChange={event => patch({ name: event.currentTarget.value })}
        />
        <SelectField
          label={t(themeKey('base'))}
          options={paletteOptions(t)}
          value={draft.base}
          onChange={base => patch({ base })}
        />
      </SettingsBlock>
      <SettingsBlock className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-3">
        {fields.map(([token, label]) => {
          const id = `${paletteId}-${label}`
          return (
            <div key={token} className="flex min-w-0 items-center gap-2.5">
              <Input
                id={id}
                type="color"
                size="xl"
                aria-describedby={`${id}-value`}
                containerClassName="w-11 shrink-0"
                value={colors[token]}
                className="cursor-pointer"
                onChange={event => patch({ tokens: { [token]: event.currentTarget.value } })}
              />
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <label htmlFor={id} className="block cursor-pointer text-[13px] font-medium text-[var(--color-text-primary)]">{t(themeKey(label))}</label>
                <span id={`${id}-value`} className="block font-mono text-xs text-[var(--color-text-secondary)]">{colors[token]}</span>
              </div>
            </div>
          )
        })}
      </SettingsBlock>
      <SettingsBlock>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={event => {
            event.preventDefault()
            if (store.prompt(prompt)) setPrompt('')
          }}
        >
          <Input
            label={t(themeKey('prompt'))}
            containerClassName="min-w-0 grow basis-48"
            value={prompt}
            placeholder={t(themeKey('hint'))}
            maxLength={512}
            onChange={event => setPrompt(event.currentTarget.value)}
          />
          <Button type="submit" size="md" variant="secondary" disabled={!prompt.trim()}>
            {t('settings.plugins.apply')}
          </Button>
        </form>
      </SettingsBlock>
      <SettingsBlock className="flex flex-wrap gap-4">
        {(['wallpaper', 'mascot'] as const).map(kind => {
          const source = kind === 'wallpaper' ? draft.visuals?.wallpaper?.source : draft.visuals?.mascot?.assetId
          return (
            <div key={kind} className="flex flex-wrap items-center gap-2">
              {source && <img src={source} alt="" className="h-9 w-12 rounded-[var(--radius-sm)] object-contain" />}
              <FilePicker kind={kind} disabled={saving} />
              {source && (
                <Button
                  variant="danger-ghost"
                  size="sm"
                  aria-label={t('common.delete') + ' ' + t(themeKey(kind))}
                  onClick={() => patch({ visuals: { ...draft.visuals, [kind]: undefined } })}
                >
                  {t('common.delete')}
                </Button>
              )}
            </div>
          )
        })}
      </SettingsBlock>
      <SettingsBlock>
        {issue && <p role="alert" className="mb-3 text-sm text-[var(--color-on-error-container)]">{t(themeKey(issue))}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" disabled={!canSave} onClick={() => void save(true)}>{t(themeKey('saveApply'))}</Button>
          <Button variant="secondary" disabled={!canSave} onClick={() => void save(false)}>{t('common.save')}</Button>
          {targetId && (
            <Button variant="secondary" disabled={saving || !!invalid} onClick={() => void save(false, true)}>
              {t(themeKey('copy'))}
            </Button>
          )}
          <Button variant="ghost" disabled={history.length === 0} onClick={store.undo}>{t('common.undo')}</Button>
          <Button variant="ghost" disabled={future.length === 0} onClick={store.redo}>{t(themeKey('redo'))}</Button>
          <Button variant="ghost" onClick={store.cancel}>{t('common.cancel')}</Button>
        </div>
      </SettingsBlock>
    </SettingsGroup>
  )
}

function ThemeLibrary({ openStudio }: { openStudio: () => void }) {
  const t = useTranslation()
  const workspace = getPhoneWorkspace()
  const canExport = !workspace || workspace.fileExport
  const { snapshot, start, edit, apply, remove, refresh, error, loading, saving } = useThemeStore()
  const base = useUIStore(state => state.theme)
  const [pending, setPending] = useState<{ entry: SavedTheme; revision: number }>()
  const [exportFailed, setExportFailed] = useState(false)
  const issue = exportFailed ? 'unavailable' : error

  async function exportTheme(manifest: ThemeManifest) {
    try {
      if (await downloadTheme(manifest)) {
        useUIStore.getState().addToast({ type: 'success', message: t('common.fileSaved') })
      }
    } catch {
      if (getPhoneWorkspace()) {
        useUIStore.getState().addToast({ type: 'error', message: t('common.fileSaveFailed') })
      } else {
        setExportFailed(true)
      }
    }
  }

  return (
    <SettingsGroup>
      <SettingsBlock className="flex flex-wrap items-center gap-2">
        <Button disabled={!snapshot || saving} onClick={() => start(base, t(themeKey('new')))}>
          {t(themeKey('new'))}
        </Button>
        {!workspace && (
          <Button variant="secondary" disabled={!snapshot || saving} onClick={openStudio}>
            <Palette size={14} aria-hidden="true" />
            {t(themeKey('studio'))}
          </Button>
        )}
        <FilePicker disabled={!snapshot || saving} />
        {snapshot?.activeId && (
          <Button variant="ghost" size="sm" disabled={saving} onClick={() => void apply(null)}>
            {t(themeKey('restore'))}
          </Button>
        )}
        {loading && !snapshot && <span role="status">{t('common.loading')}</span>}
        {issue && (
          <>
            <span role="alert" className="text-sm text-[var(--color-on-error-container)]">{t(themeKey(issue))}</span>
            <Button size="sm" variant="secondary" disabled={loading} onClick={() => {
              setExportFailed(false)
              void refresh()
            }}>
              {t('common.retry')}
            </Button>
          </>
        )}
      </SettingsBlock>
      {snapshot?.themes.map(entry => {
        const { id, manifest } = entry
        const selected = snapshot.activeId === id
        const colors = resolveThemeColors(manifest)
        return (
          <SettingsRow
            key={id}
            layout="stack"
            title={(
              <span className="flex min-w-0 items-center gap-2">
                <span className="flex shrink-0 overflow-hidden rounded-[var(--radius-sm)] border border-[var(--color-border)]" aria-hidden="true">
                  {[colors['--cc-bg'], colors['--cc-s0'], colors['--cc-t1'], colors['--cc-ac']].map((color, index) => (
                    <span key={index} className="h-5 w-4" style={{ backgroundColor: color }} />
                  ))}
                </span>
                <span className="break-all">{manifest.name}</span>
              </span>
            )}
          >
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label={manifest.name}>
              <Button
                size="sm"
                variant={selected ? 'tonal' : 'secondary'}
                aria-pressed={selected}
                disabled={saving || selected}
                onClick={() => void apply(id)}
              >
                {selected && <Check size={14} aria-hidden="true" />}
                {t('settings.plugins.apply')}
              </Button>
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => edit(id)}>{t('settings.memory.edit')}</Button>
              <Button size="sm" variant="ghost" disabled={!canExport} onClick={() => void exportTheme(manifest)}>
                {t(themeKey('export'))}
              </Button>
              <Button size="sm" variant="danger-ghost" disabled={saving} onClick={() => setPending({ entry, revision: snapshot.revision })}>
                {t('common.delete')}
              </Button>
            </div>
          </SettingsRow>
        )
      })}
      {pending && (
        <ConfirmDialog
          open
          title={t('common.delete')}
          body={t(themeKey('deleteConfirm'), { name: pending.entry.manifest.name })}
          confirmLabel={t('common.delete')}
          cancelLabel={t('common.cancel')}
          loading={saving}
          onClose={() => setPending(undefined)}
          onConfirm={async () => {
            await remove(pending.entry.id, pending.revision)
            setPending(undefined)
          }}
        />
      )}
    </SettingsGroup>
  )
}

function ThemePage({ embedded }: { embedded: boolean }) {
  const t = useTranslation()
  const { draft, leaveSettings, snapshot } = useThemeStore()
  const [studioChatId, setStudioChatId] = useState<string>()
  const [studioOpen, setStudioOpen] = useState(false)
  const [studioError, setStudioError] = useState(false)
  const [windowError, setWindowError] = useState(false)
  const studio = useRef<AbortController>()
  const launcher = embedded && getDesktopHost().themeWindow

  useEffect(() => {
    const dispose = () => studio.current?.abort()
    const unsubscribe = subscribeConnection(dispose)
    window.addEventListener('pagehide', dispose)
    return () => {
      window.removeEventListener('pagehide', dispose)
      unsubscribe()
      dispose()
      leaveSettings()
    }
  }, [leaveSettings])

  async function openStudio() {
    if (studio.current) return
    const controller = new AbortController()
    studio.current = controller
    const signal = controller.signal
    setStudioOpen(true)
    setStudioError(false)
    const close = () => {
      studio.current = undefined
      setStudioOpen(false)
      setStudioChatId(undefined)
    }
    signal.addEventListener('abort', close, { once: true })
    try {
      const id = await useSideChatStore.getState().open('theme-studio', { studioSignal: signal })
      const release = () => {
        void useSideChatStore.getState().close(id).catch(() => setStudioError(true))
      }
      if (signal.aborted) release()
      else {
        signal.addEventListener('abort', release, { once: true })
        setStudioChatId(id)
      }
    } catch {
      if (!signal.aborted) {
        controller.abort()
        setStudioError(true)
      }
    }
  }

  const title = t(themeKey('title'))
  const action = launcher && (
    <Button variant="ghost" size="sm" disabled={!snapshot} onClick={async () => {
      setWindowError(false)
      try { await launcher.open() } catch { setWindowError(true) }
    }}>{t('trace.openWindow')}</Button>
  )
  const content = (
    <>
      {windowError && <p role="alert">{t(themeKey('unavailable'))}</p>}
      {studioError && <p role="alert">{t(themeKey('studioError'))}</p>}
      {draft ? <ThemeEditor draft={draft} /> : <ThemeLibrary openStudio={openStudio} />}
      <Modal open={studioOpen} onClose={() => studio.current?.abort()} title={t(themeKey('studio'))} width={860} typography="interface">
        {studioChatId ? (
          <div className="flex h-[70vh] min-h-0 flex-col gap-3">
            <p className="text-sm text-[var(--color-text-secondary)]">{t(themeKey('studioPrompt'))}</p>
            <div className="min-h-0 flex-1 overflow-hidden rounded-[var(--radius-md)] border border-[var(--color-border)]">
              <SideChatSurface parentSessionId="theme-studio" sideChatId={studioChatId} />
            </div>
          </div>
        ) : <p role="status">{t('common.loading')}</p>}
      </Modal>
    </>
  )
  if (embedded) return <SettingsSection title={title} action={action}>{content}</SettingsSection>
  return <><SettingsPageHeader title={title} />{content}</>
}

export function ThemeSettings({ embedded = false }: { embedded?: boolean }) {
  const { hostId, connectionId } = useThemeStore()
  return <ThemePage key={JSON.stringify([hostId, connectionId])} embedded={embedded} />
}

import { useEffect, useId, useRef, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { connectionSignal } from '@/api/connectionLifetime'
import { mcpApi } from '@/api/mcp'
import { DirectoryPicker } from '@/components/composite/DirectoryPicker'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { FilePickerButton } from '@/components/ui/FilePickerButton'
import { Modal } from '@/components/ui/Modal'
import { SelectField } from '@/components/ui/SelectField'
import { useTranslation, type TranslationKey } from '@/i18n'
import { getMcpServerIdentityKey } from '@/lib/mcpIdentity'
import { useMcpStore } from '@/stores/mcpStore'
import { useSessionStore } from '@/stores/sessionStore'
import type { McpImportItem, McpWritableScope } from '@/types/mcp'

const scopes: McpWritableScope[] = ['local', 'project', 'user']
type PreviewItem = Omit<McpImportItem, 'status'> & { status: McpImportItem['status'] | 'unknown' }
const statusKeys: Record<PreviewItem['status'], TranslationKey> = {
  add: 'common.add',
  conflict: 'settings.mcp.import.conflict',
  invalid: 'settings.mcp.import.invalid',
  added: 'configImport.success',
  failed: 'configImport.failed',
  unknown: 'remoteHost.syncUnknown',
}

function canApply(item: PreviewItem) {
  return item.status === 'add' || item.status === 'failed'
}

async function readServers(file: File): Promise<Record<string, unknown>> {
  if (file.size > 1024 * 1024) throw new Error()
  const text = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = reader.onabort = () => reject(new Error())
    reader.readAsText(file)
  })
  const servers: unknown = JSON.parse(text)?.mcpServers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error()
  return servers as Record<string, unknown>
}

type Preview = {
  file: File
  scope: McpWritableScope
  cwd?: string
  servers: Record<string, unknown>
  items: PreviewItem[]
}

export function McpImportDialog({ currentWorkDir, onClose }: { currentWorkDir?: string; onClose: () => void }) {
  const t = useTranslation()
  const [owner] = useState(connectionSignal)
  const [scope, setScope] = useState<McpWritableScope>('local')
  const [path, setPath] = useState(currentWorkDir ?? '')
  const cwd = scope === 'user' ? undefined : path
  const [file, setFile] = useState<File>()
  const fileNameId = useId()
  const receipts = useRef(new Map<string, PreviewItem['status']>())
  const [preview, setPreview] = useState<Preview>()
  const [selected, setSelected] = useState(new Set<string>())
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const operation = useRef<AbortController | null>(null)
  const current = preview?.file === file && preview?.scope === scope && preview.cwd === cwd ? preview : undefined

  useEffect(() => {
    if (owner.aborted) return onClose()
    owner.addEventListener('abort', onClose)
    return () => owner.removeEventListener('abort', onClose)
  }, [owner, onClose])

  useEffect(() => {
    setPreview(undefined)
    setSelected(new Set())
    setError(false)
    setLoading(false)
    if (!file || cwd === '' || owner.aborted) return
    let disposed = false
    setLoading(true)
    void readServers(file).then(async servers => {
      if (disposed || owner.aborted) return
      const { items } = await mcpApi.importServers('preview', scope, servers, cwd)
      if (disposed || owner.aborted) return
      // The preview must account for each file entry exactly once.
      const names = new Set(Object.keys(servers))
      if (!Array.isArray(items) || items.length !== names.size) throw new Error()
      const rows = items.map(item => {
        if (!names.delete(item.name) || !['add', 'invalid', 'conflict'].includes(item.status)) throw new Error()
        if (item.status !== 'add') return item
        // A preview can lag a write if the user switches scopes and returns.
        const key = getMcpServerIdentityKey({ scope, projectPath: cwd, name: item.name })
        return { ...item, status: receipts.current.get(key) ?? item.status }
      })
      setPreview({ file, scope, cwd, servers, items: rows })
      setSelected(new Set(rows.filter(item => item.status === 'add').map(item => item.name)))
    }).catch(() => {
      if (!disposed && !owner.aborted) setError(true)
    }).finally(() => {
      if (!disposed && !owner.aborted) setLoading(false)
    })
    return () => { disposed = true }
  }, [file, scope, cwd, owner])

  useEffect(() => () => {
    operation.current?.abort()
    operation.current = null
  }, [])

  function close() {
    if (operation.current) operation.current.abort()
    else onClose()
  }

  async function apply() {
    if (!current || operation.current || owner.aborted) return
    const controller = new AbortController()
    operation.current = controller
    setSaving(true)
    try {
      for (const item of current.items) {
        if (controller.signal.aborted || owner.aborted) break
        if (!selected.has(item.name) || !canApply(item)) continue
        // Cancellation stops the next registration. An accepted write must
        // settle before the list is read back, even when the dialog unmounts.
        let status: PreviewItem['status'] = 'unknown'
        try {
          const { items } = await mcpApi.importServers('apply', scope, { [item.name]: current.servers[item.name] }, cwd)
          const saved = Array.isArray(items) && items.length === 1 ? items[0] : undefined
          // Only a matching failure confirms that registration did not persist.
          if (saved?.name === item.name && ['added', 'failed', 'conflict', 'invalid'].includes(saved.status)) {
            status = saved.status
          }
        } catch {
          // A lost response is not permission to repeat a write.
        }
        if (operation.current !== controller || owner.aborted) break
        const key = getMcpServerIdentityKey({ scope, projectPath: cwd, name: item.name })
        receipts.current.set(key, status)
        setPreview(previous => previous && ({
          ...previous,
          items: previous.items.map(row => row.name === item.name ? { ...row, status } : row),
        }))
        setSelected(previous => {
          const remaining = new Set(previous)
          remaining.delete(item.name)
          return remaining
        })
      }
    } finally {
      if (!owner.aborted) {
        const { sessions, activeSessionId } = useSessionStore.getState()
        const active = sessions.find(session => session.id === activeSessionId)?.workDir
        await useMcpStore.getState().fetchServersForKnownProjects(active ?? undefined, cwd)
      }
      if (operation.current === controller && !owner.aborted) {
        operation.current = null
        setSaving(false)
        if (controller.signal.aborted) onClose()
      }
    }
  }

  return (
    <Modal open title={t('configImport.title')} onClose={close} typography="interface" footer={(
      <>
        <Button variant="secondary" onClick={close}>{t(saving || selected.size ? 'common.cancel' : 'common.close')}</Button>
        <Button variant="primary" disabled={!current || !selected.size || loading || saving} loading={saving} onClick={apply}>
          {t(saving ? 'configImport.importing' : 'configImport.import')}
        </Button>
      </>
    )}>
      <fieldset disabled={saving} className="space-y-4">
        <SelectField
          label={t('settings.mcp.form.scope')}
          options={scopes.map(value => ({ value, label: t(`settings.mcp.scope.${value}`) }))}
          value={scope}
          onChange={setScope}
          hint={t(`settings.mcp.scopeDesc.${scope}`)}
        />
        {scope !== 'user' && <DirectoryPicker value={path} onChange={setPath} />}
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <FilePickerButton
            label="mcp.json"
            accept=".json,application/json"
            aria-describedby={fileNameId}
            onPick={nextFile => {
              receipts.current.clear()
              setFile(nextFile)
            }}
          >
            <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" />
            {t('common.chooseFile')}
          </FilePickerButton>
          <span id={fileNameId} aria-live="polite" dir="auto" className="min-w-0 flex-1 basis-36 font-mono text-xs text-[var(--color-text-secondary)] [overflow-wrap:anywhere]">
            {file?.name ?? 'mcp.json'}
          </span>
        </div>
      </fieldset>
      {error && <p role="alert" className="mt-3 text-sm text-[var(--color-error)]">{t('configImport.failed')}</p>}
      {loading && <p role="status" className="mt-3 text-sm">{t('common.loading')}</p>}
      {current && <div aria-live="polite" className="mt-4 space-y-3 break-all">
        {current.items.map(item => (
          <Checkbox
            key={item.name}
            label={item.name || t('configImport.unknown')}
            description={[item.transport, t(statusKeys[item.status])].filter(Boolean).join(' · ')}
            checked={selected.has(item.name) || item.status === 'added'}
            disabled={saving || !canApply(item)}
            onChange={event => {
              const next = new Set(selected)
              if (event.target.checked) next.add(item.name)
              else next.delete(item.name)
              setSelected(next)
            }}
          />
        ))}
      </div>}
    </Modal>
  )
}

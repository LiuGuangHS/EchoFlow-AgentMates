import { useEffect, useId, useRef, useState } from 'react'
import { SettingsBlock } from '@/components/settings/SettingsSection'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { useTranslation } from '@/i18n'
import type { RemoteHostsBridge, RemoteSkillAction, RemoteSkillChoice } from '@/lib/desktopHost/remoteHosts'

type Props = {
  bridge: RemoteHostsBridge
  id: string
  generation: number
  initial: RemoteSkillChoice
  busy: boolean
  setBusy: (value: boolean) => void
}

export function RemoteSkillSync({ bridge, id, generation, initial, busy, setBusy }: Props) {
  const t = useTranslation()
  const [choice, setChoice] = useState(initial)
  const [checked, setChecked] = useState(false)
  const [running, setRunning] = useState(false)
  const [confirm, setConfirm] = useState<'replace' | 'rollback'>()
  const active = useRef(false)
  const messageId = useId()
  const candidate = initial.id
  const request = bridge.request
  const target = { action: 'syncSkill', id, generation, candidate } as const

  useEffect(() => () => {
    if (active.current) {
      active.current = false
      setBusy(false)
      void request({ action: 'syncSkill', id, generation, candidate, operation: 'cancel' }).catch(() => {})
    }
  }, [request, id, generation, candidate, setBusy])

  async function run(operation: RemoteSkillAction) {
    if (active.current) return
    setConfirm(undefined)
    active.current = true
    setBusy(true)
    setRunning(true)
    try {
      const reply = await bridge.request({ ...target, operation }).catch(() => undefined)
      if (!active.current) return
      if (reply?.connection.generation === generation && reply.connection.activeId === id && reply.skill?.id === candidate) {
        setChoice(reply.skill)
      } else {
        setChoice({ ...choice, status: 'failed' })
      }
    } finally {
      if (active.current) {
        active.current = false
        setBusy(false)
        setRunning(false)
      }
    }
  }

  const { status, name } = choice
  const replace = status === 'conflict'
  const canUpload = status === 'ready' || (status === 'failed' && !choice.rollback)
  const actionLabel = replace ? t('remoteHost.skillReplace') : t('remoteHost.skillRollback')
  return (
    <SettingsBlock>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
          {canUpload ? (
            <Checkbox label={name} description={t('remoteHost.skillContents')} checked={checked}
              disabled={busy} onChange={event => setChecked(event.target.checked)} />
          ) : <p>{name}</p>}
          <div id={messageId} role={status === 'failed' ? 'alert' : 'status'}>
            {running ? t('remoteHost.skillRunning') : (
              <>
                {replace && t('remoteHost.skillConflict', { local: choice.localVersion!, remote: choice.remoteVersion! })}
                {status === 'failed' && t('remoteHost.skillRetry')}
                {status === 'unsupported' && t('remoteHost.syncUnsupported')}
                {status === 'changed' && t('remoteHost.skillChanged')}
                {status === 'added' && t('remoteHost.skillDone')}
                {status === 'restored' && t('remoteHost.skillRestored')}
              </>
            )}
          </div>
        </div>
        {running ? (
          <Button variant="secondary" onClick={() => {
            setChecked(false)
            void bridge.request({ ...target, operation: 'cancel' }).catch(() => {})
          }}>
            {t('common.cancel')}
          </Button>
        ) : (
          <div className="flex flex-wrap gap-2">
            {(replace || choice.rollback) && (
              <Button variant="secondary" disabled={busy} aria-describedby={messageId}
                onClick={() => setConfirm(replace ? 'replace' : 'rollback')}>{actionLabel}</Button>
            )}
            {canUpload && (
              <Button disabled={busy || !checked} aria-describedby={messageId} onClick={() => void run('upload')}>
                {status === 'failed' ? t('common.retry') : t('remoteHost.skillUpload')}
              </Button>
            )}
          </div>
        )}
      </div>
      {confirm && (
        <ConfirmDialog open title={actionLabel} onClose={() => setConfirm(undefined)}
          body={confirm === 'replace' ? t('remoteHost.skillReplaceHint', { name }) : t('remoteHost.skillRollbackHint', { name })}
          confirmLabel={actionLabel} cancelLabel={t('common.cancel')} onConfirm={() => run(confirm)} />
      )}
    </SettingsBlock>
  )
}

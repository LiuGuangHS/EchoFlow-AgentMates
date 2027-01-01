import { useEffect, useState } from 'react'
import { echoflowApi, type EchoFlowAccountGroup, type EchoFlowTokenOption } from '@/api/echoflow'
import { connectionSignal } from '@/api/connectionLifetime'
import { ActionDialog } from '@/components/ui/ActionDialog'
import { Button } from '@/components/ui/Button'
import { Checkbox } from '@/components/ui/Checkbox'
import { Input } from '@/components/ui/Input'
import { SelectField } from '@/components/ui/SelectField'
import { useTranslation } from '@/i18n'

type Props = {
  userId: string
  token: EchoFlowTokenOption
  busy: boolean
  onClose: () => void
  onSaved: () => void
}

const priorities = ['auto', 'price', 'speed', 'success_rate'] as const

/** Only edit groups supplied by the station. Retain memberships the current login cannot inspect. */
export function MainStationKeyEditor({ userId, token, busy, onClose, onSaved }: Props) {
  const t = useTranslation()
  const [owner] = useState(connectionSignal)
  const [name, setName] = useState(token.name)
  const [priority, setPriority] = useState(token.routingPriority ?? 'auto')
  const [groupIds, setGroupIds] = useState(token.groupIds ?? [])
  const [groups, setGroups] = useState<EchoFlowAccountGroup[]>()
  const [retry, setRetry] = useState(0)
  const [readFailed, setReadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setReadFailed(false)
    void echoflowApi.listGroups('main', userId).then(({ groups }) => {
      if (!cancelled && !owner.aborted) setGroups(groups)
    }).catch(() => {
      if (!cancelled && !owner.aborted) setReadFailed(true)
    })
    return () => { cancelled = true }
  }, [userId, retry, owner])

  const original = token.groupIds ?? []
  const updateFields: string[] = []
  const fields: Parameters<typeof echoflowApi.updateTokens>[0]['fields'] = {}
  if (name.trim() !== token.name) {
    updateFields.push('name')
    fields.name = name.trim()
  }
  if (priority !== (token.routingPriority ?? 'auto')) {
    updateFields.push('routing_priority')
    fields.routingPriority = priority
  }
  if (original.length !== groupIds.length || original.some(id => !groupIds.includes(id))) {
    updateFields.push('group_ids')
    fields.groupIds = groupIds
  }
  const tooLong = !!fields.name && new TextEncoder().encode(fields.name).length > 30
  const submit = async () => {
    if (busy || saving || owner.aborted || !updateFields.length || tooLong || !name.trim()) return
    setSaving(true)
    setFailed(false)
    try {
      await echoflowApi.updateTokens({ userId, ids: [token.id], updateFields, fields })
      if (!owner.aborted) onSaved()
    } catch {
      if (!owner.aborted) setFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <ActionDialog open onClose={onClose} title={t('echoflowsihub.editKey')}
      body={<div className="flex flex-col gap-3 text-sm">
        <Input label={t('echoflowsihub.name')} value={name} maxLength={30} disabled={saving}
          error={tooLong ? t('echoflowsihub.nameTooLong') : undefined}
          onChange={event => setName(event.target.value)} />
        <SelectField label={t('echoflowsihub.routingPriority')} value={priority} disabled={saving} onChange={setPriority}
          options={priorities.map(value => ({ value, label: t(`echoflowsihub.priority_${value}`) }))} />
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm font-medium">{t('echoflowsihub.group')}</legend>
          {!groups && !readFailed && <p role="status">{t('common.loading')}</p>}
          {readFailed && <div className="flex items-center gap-2">
            <p role="alert">{t('echoflowsihub.groupLoadFailed')}</p>
            <Button size="sm" variant="secondary" disabled={saving} onClick={() => setRetry(value => value + 1)}>
              {t('common.retry')}
            </Button>
          </div>}
          {groups?.length === 0 && <p>{t('echoflowsihub.noResults')}</p>}
          {groups?.map(group => {
            const id = Number(group.id)
            const checked = groupIds.includes(id)
            const label = group.label || group.name
            return <Checkbox key={group.name} checked={checked} label={label}
              disabled={saving || !Number.isSafeInteger(id) || id <= 0 || (group.available === false && !checked)}
              description={[group.description, group.ratio !== undefined && '×' + group.ratio].filter(Boolean).join(' · ')}
              onChange={() => setGroupIds(checked ? groupIds.filter(item => item !== id) : [...groupIds, id])} />
          })}
        </fieldset>
        {failed && <p role="alert" className="text-[var(--color-error)]">{t('echoflowsihub.renameFailed')}</p>}
      </div>}
      actions={[
        { label: t('common.cancel'), onClick: onClose },
        { label: t('common.save'), variant: 'primary', onClick: submit, loading: saving,
          disabled: busy || !name.trim() || tooLong || !updateFields.length },
      ]} />
  )
}

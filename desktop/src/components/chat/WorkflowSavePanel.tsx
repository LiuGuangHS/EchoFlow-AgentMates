import { useEffect, useMemo, useState } from 'react'
import { Network } from 'lucide-react'
import { isPhoneWorkflowSave, type PhoneWorkflowSave } from '../../../../src/shared/phoneWorkspace'
import { workflowsApi } from '../../api/workflows'
import { useTranslation } from '../../i18n'
import { getPhoneWorkspace, type PhoneWorkspace } from '../../lib/phoneWorkspace'
import { runsForSession, useWorkflowStore } from '../../stores/workflowStore'
import { Button } from '@/components/ui/Button'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorState } from '@/components/ui/ErrorState'
import { Input } from '@/components/ui/Input'
import { LoadingState } from '@/components/ui/LoadingState'
import { SelectField } from '@/components/ui/SelectField'
import {
  getSlashCommandNameConflict,
  phoneSessionCommandError,
  type SlashCommandOption,
} from './composerUtils'
import { SlashCommandPanelShell } from './SlashCommandPanelShell'

type WorkflowSaveScope = 'project' | 'user'
type SaveSource = { runId: string; script: string } | Pick<PhoneWorkflowSave, 'sessionId' | 'runId' | 'taskId'>

type Props = {
  sessionId?: string
  cwd?: string
  commands?: ReadonlyArray<SlashCommandOption>
  onClose: () => void
}

export function WorkflowSavePanel(props: Props) {
  const workspace = getPhoneWorkspace()
  if (!workspace) return <WorkflowSaveForm {...props} workspace={null} />
  return (
    <div className="contents [&_button]:min-h-11 [&_button]:min-w-11 [&_input]:min-h-11 [&_select]:min-h-11">
      <WorkflowSaveForm key={`${props.sessionId}:${props.cwd}`} {...props} workspace={workspace} />
    </div>
  )
}

function WorkflowSaveForm({
  sessionId,
  cwd,
  commands = [],
  onClose,
  workspace,
}: Props & { workspace: PhoneWorkspace | null }) {
  const t = useTranslation()
  const unavailable = workspace && phoneSessionCommandError('save-workflow', workspace, { sessionId, cwd })
  const runs = useWorkflowStore(state => state.runs)
  const completedRuns = useMemo(
    () =>
      sessionId
        ? runsForSession({ runs }, sessionId).filter(
            run => run.status === 'completed' && Boolean(run.runId),
          )
        : [],
    [runs, sessionId],
  )
  const [selectedTaskId, setSelectedTaskId] = useState('')
  const [detail, setDetail] = useState<SaveSource | null>(null)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<WorkflowSaveScope>('project')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedName, setSavedName] = useState<string | null>(null)
  const [savedNames, setSavedNames] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [loadAttempt, setLoadAttempt] = useState(0)

  const selectedRun =
    completedRuns.find(run => run.taskId === selectedTaskId) ?? completedRuns[0]

  useEffect(() => {
    if (unavailable || !selectedRun || !sessionId || !selectedRun.runId) {
      setDetail(null)
      setName('')
      setLoading(false)
      setError(null)
      return
    }
    if (selectedTaskId !== selectedRun.taskId) {
      setSelectedTaskId(selectedRun.taskId)
    }

    setError(null)
    setSavedName(null)
    if (workspace?.projectRoot) {
      // The phone core resolves the completed run, including its script and project.
      setDetail({ sessionId, runId: selectedRun.runId, taskId: selectedRun.taskId })
      setName(selectedRun.workflowName)
      setLoading(false)
      return
    }

    let cancelled = false
    setLoading(true)
    setDetail(null)
    void workflowsApi
      .getRun(sessionId, selectedRun.runId)
      .then(run => {
        if (cancelled) return
        if (workspace && (
          run?.sessionId !== sessionId ||
          run.runId !== selectedRun.runId ||
          run.status !== 'completed' ||
          typeof run.workflowName !== 'string' ||
          typeof run.script !== 'string' ||
          !run.script.trim()
        )) return
        setDetail({ runId: run.runId, script: run.script })
        setName(run.workflowName)
      })
      .catch(cause => {
        if (!cancelled) setError(errorMessage(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [selectedRun?.runId, selectedRun?.taskId, selectedRun?.workflowName, sessionId, loadAttempt, unavailable, workspace])

  const normalizedName = name.trim()
  const validName = detail && 'taskId' in detail
    ? isPhoneWorkflowSave({ ...detail, scope, name: normalizedName })
    : /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(normalizedName)
  const normalizedNameKey = normalizedName.toLowerCase()
  const isCurrentSuccess =
    savedName?.toLowerCase() === normalizedNameKey
  const nameConflict = validName && !isCurrentSuccess
    ? getSlashCommandNameConflict(normalizedName, commands) ??
      (savedNames.has(normalizedNameKey) ? 'existing' : null)
    : null
  const nameError = name === ''
    ? undefined
    : !validName
      ? t('slash.saveWorkflow.invalidName')
      : nameConflict === 'reserved'
        ? t('slash.saveWorkflow.reservedName', { name: normalizedName })
        : nameConflict === 'existing'
          ? t('slash.saveWorkflow.existingName', { name: normalizedName })
          : undefined

  const canSave = validName && !nameConflict && !saving && !(workspace && isCurrentSuccess)

  async function save() {
    if (!detail || !canSave) return
    if (workspace) {
      const blocked = phoneSessionCommandError('save-workflow', workspace, { sessionId, cwd })
      if (
        blocked ||
        workspace !== getPhoneWorkspace() ||
        !selectedRun ||
        detail.runId !== selectedRun.runId ||
        ('taskId' in detail && detail.taskId !== selectedRun.taskId)
      ) {
        setError(t(blocked ?? 'slash.inspector.error.noActiveSession'))
        return
      }
    }
    setSaving(true)
    setError(null)
    setSavedName(null)
    try {
      const saved = 'taskId' in detail
        ? await workflowsApi.saveRun({ ...detail, scope, name: normalizedName })
        : await workflowsApi.save(detail.script, scope, cwd, normalizedName)
      if (workspace && (saved?.ok !== true || saved.name !== normalizedName)) {
        throw new Error(t('agentTeams.inline.unconfirmed'))
      }
      setSavedNames(current => new Set(current).add(saved.name.toLowerCase()))
      setSavedName(saved.name)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SlashCommandPanelShell
      title={t('slash.saveWorkflow.title')}
      subtitle={t('slash.saveWorkflow.subtitle')}
      onClose={onClose}
    >
      {unavailable ? (
        <ErrorState title={t(unavailable)} />
      ) : completedRuns.length === 0 ? (
        <EmptyState
          icon={<Network size={20} strokeWidth={1.75} aria-hidden="true" />}
          description={t('slash.saveWorkflow.noCompletedRun')}
        />
      ) : (
        <div className="space-y-4">
          <SelectField
            label={t('slash.saveWorkflow.runLabel')}
            value={selectedRun?.taskId ?? ''}
            onChange={setSelectedTaskId}
            disabled={saving}
            options={completedRuns.map(run => ({
              value: run.taskId,
              label: run.workflowName,
            }))}
          />
          {loading ? (
            <LoadingState label={t('slash.saveWorkflow.loading')} />
          ) : !detail ? (
            <ErrorState
              title={t('slash.saveWorkflow.error', {
                detail: error ?? t('agentTeams.inline.unconfirmed'),
              })}
              onRetry={() => setLoadAttempt(attempt => attempt + 1)}
              retryLabel={t('slash.saveWorkflow.retry')}
            />
          ) : (
            <>
              <Input
                label={t('slash.saveWorkflow.nameLabel')}
                value={name}
                placeholder={t('slash.saveWorkflow.namePlaceholder')}
                error={nameError}
                disabled={saving}
                onChange={event => {
                  setName(event.target.value)
                  setSavedName(null)
                }}
              />
              <SelectField
                label={t('slash.saveWorkflow.scopeLabel')}
                value={scope}
                disabled={saving}
                onChange={value => {
                  setScope(value)
                  setSavedName(null)
                }}
                options={[
                  { value: 'project', label: t('slash.saveWorkflow.scopeProject') },
                  { value: 'user', label: t('slash.saveWorkflow.scopeUser') },
                ]}
              />
              {error && (
                <p role="alert" className="text-[13px] text-[var(--color-error)]">
                  {t('slash.saveWorkflow.error', { detail: error })}
                </p>
              )}
              {savedName && (
                <p role="status" className="text-[13px] text-[var(--color-success)]">
                  {t('slash.saveWorkflow.success', { name: savedName })}
                </p>
              )}
              <Button
                type="button"
                variant="primary"
                block
                loading={saving}
                disabled={!canSave}
                onClick={() => void save()}
              >
                {t('slash.saveWorkflow.save')}
              </Button>
            </>
          )}
        </div>
      )}
    </SlashCommandPanelShell>
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

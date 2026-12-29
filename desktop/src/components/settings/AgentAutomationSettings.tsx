import { useId, useState, type ReactNode } from 'react'

import { useTranslation } from '@/i18n'
import { getPhoneWorkspace } from '@/lib/phoneWorkspace'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import type { UserSettings } from '@/types/settings'
import type { AutoQuestionSettings } from '../../../../src/shared/autoQuestionSettings'
import { AUTO_QUESTION_TIMEOUT_OPTIONS } from '../../../../src/shared/autoQuestionSettings'
import { Badge } from '@/components/ui/Badge'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { SelectField } from '@/components/ui/SelectField'
import { Switch, type SwitchProps } from '@/components/ui/Switch'
import { AgentTeamsCostDialog } from '@/components/agentTeams/AgentTeamsCostDialog'
import { SettingsHelpTopic } from '@/pages/settings/SettingsHelpTopic'
import { SettingsBlock, SettingsGroup, SettingsRow, SettingsSection, SettingsSwitchRow } from './SettingsSection'

export type PhoneAutomation = Pick<UserSettings, 'agentTeamsEnabled' | 'autoDreamEnabled'>

type AutomationSectionProps = Pick<SwitchProps, 'label' | 'checked' | 'onChange' | 'disabled' | 'description'> & {
  inline: boolean
  readOnly?: boolean
  title: string
  summary: string
  help: ReactNode
  children?: ReactNode
}

function AutomationSection({ inline, readOnly, title, summary, help, children, label, ...toggle }: AutomationSectionProps) {
  const t = useTranslation()
  if (readOnly) return (
    <SettingsRow title={title} description={summary}>
      <output tabIndex={-1} aria-label={title} className="flex flex-wrap items-center gap-2 text-sm">
        <span>{t(toggle.checked ? 'settings.plugins.status.enabled' : 'settings.plugins.status.disabled')}</span>
        <Badge size="sm">{t('settings.agents.readOnly')}</Badge>
      </output>
    </SettingsRow>
  )
  if (inline) return (
    <>
      <SettingsSwitchRow title={label} help={help} {...toggle} />
      {children}
    </>
  )
  return (
    <SettingsSection title={title} description={summary}>
      <SettingsGroup>
        <SettingsBlock>
          <div data-setting-title={label}>
            <Switch label={label} {...toggle} />
          </div>
        </SettingsBlock>
        {children}
      </SettingsGroup>
    </SettingsSection>
  )
}

export function AgentAutomationSettings({ inline = false, phoneAutomation, children }: {
  inline?: boolean
  phoneAutomation?: PhoneAutomation
  children?: ReactNode
}) {
  const workspace = getPhoneWorkspace()
  const t = useTranslation()
  const timeoutId = useId()
  const addToast = useUIStore((state) => state.addToast)
  const workflowKeywordTriggerEnabled = useSettingsStore((state) => state.workflowKeywordTriggerEnabled)
  const setWorkflowKeywordTriggerEnabled = useSettingsStore((state) => state.setWorkflowKeywordTriggerEnabled)
  const agentTeamsEnabled = useSettingsStore(state => workspace ? phoneAutomation?.agentTeamsEnabled : state.agentTeamsEnabled)
  const setAgentTeamsEnabled = useSettingsStore((state) => state.setAgentTeamsEnabled)
  const autoQuestion = useSettingsStore((state) => state.autoQuestion)
  const setAutoQuestion = useSettingsStore((state) => state.setAutoQuestion)
  const autoDreamEnabled = useSettingsStore(state => workspace ? phoneAutomation?.autoDreamEnabled : state.autoDreamEnabled)
  const setAutoDreamEnabled = useSettingsStore((state) => state.setAutoDreamEnabled)
  const [workflowSaving, setWorkflowSaving] = useState(false)
  const [agentTeamsNoticeOpen, setAgentTeamsNoticeOpen] = useState(false)
  const [agentTeamsSaving, setAgentTeamsSaving] = useState(false)
  const [autoDreamConfirmOpen, setAutoDreamConfirmOpen] = useState(false)
  const [autoDreamActionRunning, setAutoDreamActionRunning] = useState(false)

  async function saveWorkflow(enabled: boolean) {
    setWorkflowSaving(true)
    try {
      await setWorkflowKeywordTriggerEnabled(enabled)
    } catch {
      addToast({ type: 'error', message: t('publicAccess.genericError') })
    } finally {
      setWorkflowSaving(false)
    }
  }

  const handleAgentTeamsChange = async (enabled: boolean) => {
    if (agentTeamsSaving) return
    setAgentTeamsSaving(true)
    try {
      await setAgentTeamsEnabled(enabled)
    } catch {
      addToast({ type: 'error', message: t('settings.general.agentTeamsSaveFailed') })
    } finally {
      setAgentTeamsSaving(false)
    }
  }

  const updateAutoQuestion = (next: AutoQuestionSettings) => {
    void setAutoQuestion(next).catch(() => {
      addToast({ type: 'error', message: t('settings.general.autoQuestionSaveFailed') })
    })
  }

  async function saveAutoDream(enabled: boolean) {
    setAutoDreamActionRunning(true)
    try {
      await setAutoDreamEnabled(enabled)
      setAutoDreamConfirmOpen(false)
    } catch {
      addToast({ type: 'error', message: t('publicAccess.genericError') })
    } finally {
      setAutoDreamActionRunning(false)
    }
  }

  const settings = (
    <>
      <AutomationSection
        inline={inline}
        title={t('settings.general.workflowKeywordTitle')}
        summary={t('settings.general.workflowKeywordDescription')}
        checked={workflowKeywordTriggerEnabled}
        disabled={workflowSaving}
        onChange={enabled => void saveWorkflow(enabled)}
        label={t('settings.general.workflowKeywordEnabled')}
        description={t(inline ? 'settings.general.workflowKeywordDescription' : 'settings.general.workflowKeywordHint')}
        help={<SettingsHelpTopic topic="ultracode" />}
      />
      {agentTeamsEnabled !== undefined && (
        <AutomationSection
          inline={inline}
          readOnly={!!workspace}
          title={t('settings.general.agentTeamsTitle')}
          summary={t('settings.general.agentTeamsDescription')}
          checked={agentTeamsEnabled}
          onChange={enabled => {
            if (enabled) setAgentTeamsNoticeOpen(true)
            else void handleAgentTeamsChange(false)
          }}
          disabled={agentTeamsSaving}
          label={t('settings.general.agentTeamsEnabled')}
          description={inline ? (
            <>
              <span>{t('settings.general.agentTeamsDescription')}</span>{' '}
              <span>{t('settings.general.agentTeamsHint')}</span>
            </>
          ) : t('settings.general.agentTeamsHint')}
          help={<SettingsHelpTopic topic="agentTeams" />}
        />
      )}
      {children}
      <AutomationSection
        inline={inline}
        title={t('settings.general.autoQuestionTitle')}
        summary={t('settings.general.autoQuestionDescription')}
        checked={autoQuestion.enabled}
        onChange={enabled => updateAutoQuestion({ ...autoQuestion, enabled })}
        label={t('settings.general.autoQuestionEnabled')}
        description={t('settings.general.autoQuestionHint')}
        help={<SettingsHelpTopic topic="autoQuestion" />}
      >
        {autoQuestion.enabled && (
          <SettingsRow title={t('settings.general.autoQuestionTimeout')} htmlFor={timeoutId} layout={inline ? 'inline' : 'responsive'}>
            <SelectField
              id={timeoutId}
              labelHidden
              label={t('settings.general.autoQuestionTimeout')}
              size="md"
              className="w-auto min-w-[120px]"
              value={String(autoQuestion.timeoutMinutes)}
              options={AUTO_QUESTION_TIMEOUT_OPTIONS.map((minutes) => ({
                value: String(minutes),
                label: t('settings.general.autoQuestionMinutes', { count: minutes }),
              }))}
              onChange={value => updateAutoQuestion({ ...autoQuestion, timeoutMinutes: Number(value) })}
            />
          </SettingsRow>
        )}
      </AutomationSection>
      {autoDreamEnabled !== undefined && (
        <AutomationSection
          inline={inline}
          readOnly={!!workspace}
          title={t('settings.general.autoDreamTitle')}
          summary={t('settings.general.autoDreamDescription')}
          checked={autoDreamEnabled}
          disabled={autoDreamActionRunning}
          onChange={enabled => {
            if (enabled) setAutoDreamConfirmOpen(true)
            else void saveAutoDream(false)
          }}
          label={t('settings.general.autoDreamEnabled')}
          description={t(autoDreamEnabled ? 'settings.general.autoDreamHintOn' : 'settings.general.autoDreamHintOff')}
          help={<SettingsHelpTopic topic="autoDream" />}
        />
      )}
    </>
  )

  if (workspace) return settings

  return (
    <>
      {inline ? settings : <div className="grid min-w-0 gap-x-6 xl:grid-cols-2">{settings}</div>}
      <AgentTeamsCostDialog
        open={agentTeamsNoticeOpen}
        onClose={() => setAgentTeamsNoticeOpen(false)}
        onConfirm={() => {
          setAgentTeamsNoticeOpen(false)
          void handleAgentTeamsChange(true)
        }}
      />
      <ConfirmDialog
        open={autoDreamConfirmOpen}
        onClose={() => {
          if (!autoDreamActionRunning) setAutoDreamConfirmOpen(false)
        }}
        onConfirm={() => void saveAutoDream(true)}
        title={t('settings.general.autoDreamConfirmTitle')}
        body={(
          <div className="space-y-2">
            <p>{t('settings.general.autoDreamConfirmKeepRunning')}</p>
            <p>{t('settings.general.autoDreamConfirmTokenCost')}</p>
          </div>
        )}
        confirmLabel={t('settings.general.autoDreamConfirmEnable')}
        cancelLabel={t('common.cancel')}
        confirmVariant="primary"
        loading={autoDreamActionRunning}
      />
    </>
  )
}

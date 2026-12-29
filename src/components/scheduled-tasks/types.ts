import type { WizardContextValue } from '../wizard/types.js'

export type ScheduledTaskWizardData = {
  name?: string
  description?: string
  prompt?: string
  model?: string
  permissionMode?: string
  folder?: string
  worktree?: boolean
  frequency?: string
  scheduledTime?: string
  cron?: string
}

export type ScheduledTaskStepProps = WizardContextValue<ScheduledTaskWizardData>

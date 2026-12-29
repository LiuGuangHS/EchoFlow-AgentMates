import React, { type ReactNode } from 'react'
import { WizardDialogLayout } from '../../wizard/index.js'
import { ModelSelector } from '../../agents/ModelSelector.js'
import type { ScheduledTaskStepProps } from '../types.js'

export function TaskModelStep({
  goNext,
  goBack,
  updateWizardData,
  wizardData,
}: ScheduledTaskStepProps): ReactNode {
  return (
    <WizardDialogLayout subtitle="Model">
      <ModelSelector
        initialModel={wizardData.model}
        onComplete={(model) => {
          updateWizardData({ model })
          goNext()
        }}
        onCancel={goBack}
      />
    </WizardDialogLayout>
  )
}

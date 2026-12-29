import type { Dispatch, ReactNode, SetStateAction } from 'react'

export type WizardStepComponent<T extends Record<string, unknown>> = (
  props: WizardContextValue<T>,
) => ReactNode

export type WizardProviderProps<T extends Record<string, unknown>> = {
  steps: WizardStepComponent<T>[]
  onComplete: (data: T) => void | Promise<void>
  onCancel?: () => void
  children?: ReactNode
  title?: string
  showStepCounter?: boolean
} & ({} extends T ? { initialData?: T } : { initialData: T })

// Layouts share navigation. Only the active step receives the typed draft.
export type WizardNavigation = {
  currentStepIndex: number
  totalSteps: number
  goNext: () => void
  goBack: () => void
  goToStep: (index: number) => void
  cancel: () => void
  title?: string
  showStepCounter: boolean
}

export type WizardContextValue<T extends Record<string, unknown>> = WizardNavigation & {
  wizardData: T
  setWizardData: Dispatch<SetStateAction<T>>
  updateWizardData: (updates: Partial<T>) => void
}

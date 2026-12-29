import { useContext } from 'react'
import type { WizardNavigation } from './types.js'
import { WizardContext } from './WizardProvider.js'

export function useWizard(): WizardNavigation {
  const context = useContext(WizardContext)
  if (!context) {
    throw new Error('useWizard must be used within a WizardProvider')
  }
  return context
}

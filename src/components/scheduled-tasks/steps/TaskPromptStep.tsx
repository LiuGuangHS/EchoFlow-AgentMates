import { PRODUCT_NAME } from '../../../utils/productIdentity.generated.js'
import React, { type ReactNode, useState } from 'react'
import { Box, Text } from '../../../ink.js'
import { useTerminalSize } from '../../../hooks/useTerminalSize.js'
import { useKeybinding } from '../../../keybindings/useKeybinding.js'
import TextInput from '../../TextInput.js'
import { WizardDialogLayout } from '../../wizard/index.js'
import { useWizard } from '../../wizard/useWizard.js'
import type { ScheduledTaskWizardData } from '../types.js'

export function TaskPromptStep(): ReactNode {
  const { goNext, goBack, updateWizardData, wizardData } =
    useWizard<ScheduledTaskWizardData>()
  const [value, setValue] = useState(wizardData.prompt ?? '')
  const [cursorOffset, setCursorOffset] = useState<number>(value.length)
  const { columns } = useTerminalSize()
  const [error, setError] = useState<string | null>(null)

  useKeybinding('confirm:no', goBack, { context: 'Settings' })

  const handleSubmit = (input: string) => {
    const trimmed = input.trim()
    if (!trimmed) {
      setError('Prompt is required')
      return
    }
    setError(null)
    updateWizardData({ prompt: trimmed })
    goNext()
  }

  return (
    <WizardDialogLayout subtitle="Prompt">
      <Box flexDirection="column">
        <Box marginBottom={1}>
          <Text dimColor>
            Enter the prompt that will be sent to {PRODUCT_NAME} when this task runs.
          </Text>
        </Box>
        <TextInput
          value={value}
          columns={Math.max(2, columns - 4)}
          cursorOffset={cursorOffset}
          onChangeCursorOffset={setCursorOffset}
          focus
          showCursor
          onChange={setValue}
          onSubmit={handleSubmit}
          placeholder="e.g. Look at the commits from the last 24 hours..."
        />
        {error && (
          <Box marginTop={1}>
            <Text color="red">{error}</Text>
          </Box>
        )}
      </Box>
    </WizardDialogLayout>
  )
}

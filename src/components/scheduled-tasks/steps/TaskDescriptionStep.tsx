import React, { type ReactNode, useState } from 'react'
import { Box, Text } from '../../../ink.js'
import { useTerminalSize } from '../../../hooks/useTerminalSize.js'
import { useKeybinding } from '../../../keybindings/useKeybinding.js'
import TextInput from '../../TextInput.js'
import { WizardDialogLayout } from '../../wizard/index.js'
import { useWizard } from '../../wizard/useWizard.js'
import type { ScheduledTaskWizardData } from '../types.js'

export function TaskDescriptionStep(): ReactNode {
  const { goNext, goBack, updateWizardData, wizardData } =
    useWizard<ScheduledTaskWizardData>()
  const [value, setValue] = useState(wizardData.description ?? '')
  const [cursorOffset, setCursorOffset] = useState<number>(value.length)
  const { columns } = useTerminalSize()
  const [error, setError] = useState<string | null>(null)

  useKeybinding('confirm:no', goBack, { context: 'Settings' })

  const handleSubmit = (input: string) => {
    const trimmed = input.trim()
    if (!trimmed) {
      setError('Description is required')
      return
    }
    setError(null)
    updateWizardData({ description: trimmed })
    goNext()
  }

  return (
    <WizardDialogLayout subtitle="Description">
      <Box flexDirection="column">
        <Box marginBottom={1}>
          <Text dimColor>
            Briefly describe what this scheduled task does.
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
          placeholder="e.g. Review yesterday's commits and flag anything concerning"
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

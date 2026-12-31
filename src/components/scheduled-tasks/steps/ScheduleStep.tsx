import React, { type ReactNode, useState } from 'react'
import { Box, Text } from '../../../ink.js'
import { useTerminalSize } from '../../../hooks/useTerminalSize.js'
import { useKeybinding } from '../../../keybindings/useKeybinding.js'
import { Select } from '../../CustomSelect/select.js'
import TextInput from '../../TextInput.js'
import { WizardDialogLayout } from '../../wizard/index.js'
import {
  FREQUENCY_OPTIONS,
  frequencyToCron,
  type Frequency,
} from '../../../utils/cronFrequency.js'
import type { ScheduledTaskStepProps } from '../types.js'

export function ScheduleStep({
  goNext,
  goBack,
  updateWizardData,
  wizardData,
}: ScheduledTaskStepProps): ReactNode {
  // Older tasks can carry a frequency the picker doesn't offer.
  const savedFrequency = FREQUENCY_OPTIONS.find(option => option.value === wizardData.frequency)?.value
  const [frequency, setFrequency] = useState<Exclude<Frequency, 'manual' | 'hourly'>>()
  const [time, setTime] = useState(wizardData.scheduledTime ?? '09:00')
  const [invalidTime, setInvalidTime] = useState(false)
  const [cursorOffset, setCursorOffset] = useState<number>(time.length)
  const { columns } = useTerminalSize()

  useKeybinding('confirm:no', goBack, { context: 'Settings' })

  const handleFrequencySelect = (freq: Frequency) => {
    if (freq === 'manual' || freq === 'hourly') {
      // No time needed
      const cron = frequencyToCron(freq)
      updateWizardData({
        frequency: freq,
        scheduledTime: undefined,
        cron: cron || undefined,
      })
      goNext()
    } else {
      setFrequency(freq)
    }
  }

  if (frequency) {
    const handleTimeSubmit = (input: string) => {
      const cron = /^\d{1,2}:\d{2}$/.test(input) && frequencyToCron(frequency, input)
      if (!cron) {
        setInvalidTime(true)
        return
      }
      updateWizardData({ frequency, scheduledTime: input, cron })
      goNext()
    }

    return (
      <WizardDialogLayout subtitle="Schedule time">
        <Box flexDirection="column">
          <Box marginBottom={1}>
            <Text dimColor>
              Enter the time for this task (24-hour format, e.g. 09:00):
            </Text>
          </Box>
          <TextInput
            value={time}
            columns={Math.max(2, columns - 4)}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
            focus
            showCursor
            onChange={value => {
              setTime(value)
              setInvalidTime(false)
            }}
            onSubmit={handleTimeSubmit}
            placeholder="09:00"
          />
          {invalidTime && <Text color="error">Enter a valid time from 00:00 to 23:59.</Text>}
          <Box marginTop={1}>
            <Text dimColor>
              Scheduled tasks use a randomized delay of several minutes for
              server performance.
            </Text>
          </Box>
        </Box>
      </WizardDialogLayout>
    )
  }

  return (
    <WizardDialogLayout subtitle="Frequency">
      <Box flexDirection="column">
        <Box marginBottom={1}>
          <Text dimColor>How often should this task run?</Text>
        </Box>
        <Select<Frequency>
          options={FREQUENCY_OPTIONS}
          defaultValue={wizardData.frequency == null ? 'daily' : savedFrequency}
          defaultFocusValue={savedFrequency}
          onChange={handleFrequencySelect}
          onCancel={goBack}
        />
      </Box>
    </WizardDialogLayout>
  )
}

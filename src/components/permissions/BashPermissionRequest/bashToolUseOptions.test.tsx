import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'
import { renderToScreen, scanPositions } from '../../../ink/render-to-screen.js'
import * as classifier from '../../../utils/permissions/bashClassifier.js'
import * as settings from '../../../utils/settings/settings.js'
import { bashToolUseOptions } from './bashToolUseOptions.js'

test('Bash offers only public grants and respects managed-only permission rules', () => {
  using policy = spyOn(settings, 'getSettingsForSource').mockReturnValue(null)
  using check = spyOn(classifier, 'isClassifierPermissionsEnabled')
  const props = {
    onAcceptFeedbackChange: mock(), onRejectFeedbackChange: mock(),
    onClassifierDescriptionChange: mock(), classifierDescription: 'Run the tests',
    initialClassifierDescriptionEmpty: false, existingAllowDescriptions: [],
    onEditablePrefixChange: mock(), editablePrefix: 'npm run:*',
    suggestions: [{
      type: 'addRules', behavior: 'allow', destination: 'localSettings',
      rules: [{ toolName: 'Bash', ruleContent: 'npm run:*' }],
    }],
  } satisfies Parameters<typeof bashToolUseOptions>[0]
  const basic = [
    { label: 'Yes', value: 'yes' },
    { label: 'No', value: 'no' },
  ] satisfies ReturnType<typeof bashToolUseOptions>
  expect(bashToolUseOptions({ ...props, suggestions: [] })).toEqual(basic)
  const editable = bashToolUseOptions(props)
  expect(editable.map(option => option.value)).toEqual(['yes', 'yes-prefix-edited', 'no'])
  const prefix = editable[1]
  if (prefix.type !== 'input') throw new Error('Missing editable prefix')
  expect(prefix.initialValue).toBe('npm run:*')
  prefix.onChange('npm run test:*')
  expect(props.onEditablePrefixChange).toHaveBeenCalledWith('npm run test:*')

  const mixed = bashToolUseOptions({
    ...props,
    suggestions: [
      ...props.suggestions,
      { type: 'addDirectories', directories: ['docs'], destination: 'session' },
    ],
  })
  expect(mixed.map(option => option.value)).toEqual(['yes', 'yes-apply-suggestions', 'no'])
  const { screen } = renderToScreen(<>{mixed[1].label}</>, 100)
  expect(scanPositions(screen, 'allow access to docs')).toHaveLength(1)
  expect(scanPositions(screen, 'and npm run commands')).toHaveLength(1)
  expect(check).not.toHaveBeenCalled()
  expect(props.onClassifierDescriptionChange).not.toHaveBeenCalled()

  policy.mockImplementation(source =>
    source === 'policySettings' ? { allowManagedPermissionRulesOnly: true } : null,
  )
  expect(bashToolUseOptions(props)).toEqual(basic)
})

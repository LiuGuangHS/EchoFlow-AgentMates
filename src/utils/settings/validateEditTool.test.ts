import { expect, mock, test } from 'bun:test'
import { validateInputForSettingsFileEdit } from './validateEditTool.js'

test('editing valid legacy settings still checks the resulting settings schema', () => {
  const original = JSON.stringify({ attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false })
  const path = './.claude/./Settings.local.json'
  const failure = validateInputForSettingsFileEdit(path, original, () => '{"notARealSetting":true}')
  expect(failure?.result).toBe(false)
  expect(failure?.errorCode).toBe(10)
  expect(failure?.message).toContain('notARealSetting')
  expect(failure?.message).toContain('Full schema:')
  expect(validateInputForSettingsFileEdit(path, original, () => '{}')).toBeNull()
})

test('unrelated files and already invalid settings bypass the edit guard lazily', () => {
  const update = mock(() => '{}')
  expect(validateInputForSettingsFileEdit('./app/settings.json', '{}', update)).toBeNull()
  expect(validateInputForSettingsFileEdit('./.claude/settings.json', '{"future":true}', update)).toBeNull()
  expect(update).not.toHaveBeenCalled()
})

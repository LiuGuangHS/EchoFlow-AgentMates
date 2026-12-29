import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import type { ParsedPowerShellCommand } from '../../utils/powershell/parser.js'
import {
  checkPathConstraints,
  dangerousRemovalDeny,
  isDangerousRemovalRawPath,
} from './pathValidation'

// `Remove-Item` runs whatever path it is handed, so the guard that decides a
// target is protected is the only thing between a typo and an emptied system
// directory. Pure and platform-independent, so it runs on any host.
describe('isDangerousRemovalRawPath', () => {
  test('flags the filesystem root and a wildcard', () => {
    expect(isDangerousRemovalRawPath('C:/')).toBe(true)
    expect(isDangerousRemovalRawPath('C:/Windows')).toBe(true)
    expect(isDangerousRemovalRawPath('C:\\')).toBe(true)
    expect(isDangerousRemovalRawPath('*')).toBe(true)
    expect(isDangerousRemovalRawPath('C:/Users/*')).toBe(true)
  })

  test('flags the home directory', () => {
    // The tilde is expanded first, so both spellings must resolve to it.
    expect(isDangerousRemovalRawPath('~')).toBe(true)
    expect(isDangerousRemovalRawPath('~/')).toBe(true)
    expect(isDangerousRemovalRawPath('~\\')).toBe(true)
    expect(isDangerousRemovalRawPath(homedir().replace(/\\/g, '/'))).toBe(true)
  })

  test('does not flag an ordinary project path', () => {
    expect(isDangerousRemovalRawPath('C:/Users/alice/project')).toBe(false)
    expect(isDangerousRemovalRawPath('./dist')).toBe(false)
  })

  test('accepts a quoted path', () => {
    // PowerShell passes paths through quotes; stripping them must not change
    // the verdict, or a quoted dangerous path would be waved through.
    expect(isDangerousRemovalRawPath('"C:/Windows"')).toBe(true)
    expect(isDangerousRemovalRawPath("'C:/Windows'")).toBe(true)
  })

  test('collapses repeated separators so a doubled backslash cannot slip past the drive check', () => {
    expect(isDangerousRemovalRawPath('C:\\\\Windows')).toBe(true)
  })
})

describe('dangerousRemovalDeny', () => {
  test('denies with a reason, and does not merely ask', () => {
    // Remove-Item on a protected path must be refused outright — asking would
    // let an unattended run answer yes.
    const result = dangerousRemovalDeny('C:/Windows')
    expect(result.behavior).toBe('deny')
    expect(result.message).toContain('C:/Windows')
    expect(result.decisionReason).toEqual({
      type: 'other',
      reason: 'Removal targets a protected system path',
    })
  })
})

describe('checkPathConstraints', () => {
  test('carries the safety reason and classifier eligibility through a write request', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'powershell-path-'))
    try {
      const path = '.vscode/settings.json'
      const command = `Out-File ${path}`
      const parsed: ParsedPowerShellCommand = {
        valid: true,
        originalCommand: command,
        errors: [],
        variables: [],
        hasStopParsing: false,
        statements: [
          {
            statementType: 'PipelineAst',
            text: command,
            redirections: [],
            commands: [
              {
                name: 'Out-File',
                nameType: 'cmdlet',
                elementType: 'CommandAst',
                args: [path],
                text: command,
              },
            ],
          },
        ],
      }
      const result = runWithCwdOverride(workspace, () =>
        checkPathConstraints({ command }, parsed, getEmptyToolPermissionContext()),
      )
      if (result.behavior !== 'ask') {
        throw new Error(`Expected approval, got ${result.behavior}`)
      }
      expect(result.message).toContain('sensitive file')
      expect(result.decisionReason).toEqual({
        type: 'safetyCheck',
        reason: result.message,
        classifierApprovable: true,
      })
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })
})

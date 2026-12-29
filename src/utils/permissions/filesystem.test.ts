import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Tool, ToolPermissionContext } from '../../Tool.js'
import { getEmptyToolPermissionContext } from '../../Tool.js'
import { FileWriteTool } from '../../tools/FileWriteTool/FileWriteTool.js'
import {
  resetStateForTests,
  setCwdState,
  setOriginalCwd,
} from '../../bootstrap/state.js'
import {
  checkReadPermissionForTool,
  checkWritePermissionForTool,
  getResolvedWorkingDirPaths,
} from './filesystem.js'
import { isPathAllowed } from './pathValidation.js'

const pathTool = {
  name: 'PathTool',
  getPath(input: { file_path: string }) {
    return input.file_path
  },
} as unknown as Tool

function clearWorkingDirCache(): void {
  ;(getResolvedWorkingDirPaths.cache as { clear?: () => void }).clear?.()
}

function permissionContext(
  mode: ToolPermissionContext['mode'] = 'default',
): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    mode,
  }
}

// Preserve the scope of rules saved under ignore 7.0.5 until their syntax is migrated.
describe('saved file rule compatibility', () => {
  let workspace: string

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'file-rule-'))
    resetStateForTests()
    setOriginalCwd(workspace)
    setCwdState(workspace)
    clearWorkingDirCache()
  })

  afterEach(() => {
    resetStateForTests()
    clearWorkingDirCache()
    rmSync(workspace, { recursive: true, force: true })
  })

  it('keeps an existing Read denial ahead of implicit workspace access', () => {
    const context = {
      ...permissionContext('acceptEdits'),
      alwaysDenyRules: { projectSettings: ['Read(/docs/[!a].md)'] },
    }
    const file = { file_path: join(workspace, 'docs', 'a.md') }
    expect(checkReadPermissionForTool(pathTool, file, context).behavior).toBe('deny')
  })

  it('keeps files outside an existing Edit grant behind approval', () => {
    const context = {
      ...permissionContext(),
      alwaysAllowRules: { projectSettings: ['Edit(/docs/[!a].md)'] },
    }
    const file = { file_path: join(workspace, 'docs', 'b.md') }
    expect(checkWritePermissionForTool(pathTool, file, context).behavior).toBe('ask')
  })

  it('keeps the same safety reason for tool and path checks before accepting workspace edits', () => {
    const context = permissionContext('acceptEdits')
    const path = join(workspace, '.vscode', 'settings.json')
    const input = { file_path: path, content: '{}' }
    const result = checkWritePermissionForTool(FileWriteTool, input, context)
    if (result.behavior !== 'ask') {
      throw new Error(`Expected approval, got ${result.behavior}`)
    }
    expect(result.message).toContain('sensitive file')
    expect(result.decisionReason).toEqual({
      type: 'safetyCheck',
      reason: result.message,
      classifierApprovable: true,
    })
    expect(isPathAllowed(path, context, 'write')).toEqual({
      allowed: false,
      decisionReason: result.decisionReason,
    })
  })
})

describe('filesystem permissions for UNC working directories', () => {
  const uncWorkspace = '\\\\server\\share\\project'
  const insideWorkspace = `${uncWorkspace}\\issue591.txt`
  const outsideWorkspace = '\\\\server\\share\\project-extra\\issue591.txt'

  beforeEach(() => {
    resetStateForTests()
    setOriginalCwd(uncWorkspace)
    setCwdState(uncWorkspace)
    clearWorkingDirCache()
  })

  afterEach(() => {
    resetStateForTests()
    clearWorkingDirCache()
  })

  it('allows reads inside a UNC working directory on Windows', () => {
    if (process.platform !== 'win32') return

    const result = checkReadPermissionForTool(
      pathTool,
      { file_path: insideWorkspace },
      permissionContext(),
    )

    expect(result.behavior).toBe('allow')
  })

  it('does not mark writes inside a UNC working directory as a bypass-immune safety check', () => {
    if (process.platform !== 'win32') return

    const result = checkWritePermissionForTool(
      pathTool,
      { file_path: insideWorkspace },
      permissionContext(),
    )

    expect(result.behavior).toBe('ask')
    expect(result.decisionReason?.type).not.toBe('safetyCheck')
  })

  it('allows acceptEdits writes inside a UNC working directory on Windows', () => {
    if (process.platform !== 'win32') return

    const result = checkWritePermissionForTool(
      pathTool,
      { file_path: insideWorkspace },
      permissionContext('acceptEdits'),
    )

    expect(result.behavior).toBe('allow')
    expect(result.decisionReason).toMatchObject({
      type: 'mode',
      mode: 'acceptEdits',
    })
  })

  it('keeps UNC writes outside the working directory behind a safety check', () => {
    if (process.platform !== 'win32') return

    const result = checkWritePermissionForTool(
      pathTool,
      { file_path: outsideWorkspace },
      permissionContext('acceptEdits'),
    )

    expect(result.behavior).toBe('ask')
    expect(result.decisionReason).toMatchObject({
      type: 'safetyCheck',
    })
  })
})

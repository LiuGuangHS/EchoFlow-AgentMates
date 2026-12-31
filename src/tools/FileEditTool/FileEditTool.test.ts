import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createToolUseContext,
  loadToolCaller,
} from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { hasPermissionsToUseTool } from '../../utils/permissions/permissions.js'
import { FileReadTool } from '../FileReadTool/FileReadTool.js'
import { FileEditTool } from './FileEditTool.js'

const temporaryDirectories: string[] = []
const originalSimple = process.env.CLAUDE_CODE_SIMPLE
const originalDisableCheckpoints =
  process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING

beforeEach(() => {
  process.env.CLAUDE_CODE_SIMPLE = '1'
  process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING = '1'
})

afterEach(async () => {
  if (originalSimple === undefined) delete process.env.CLAUDE_CODE_SIMPLE
  else process.env.CLAUDE_CODE_SIMPLE = originalSimple

  if (originalDisableCheckpoints === undefined) {
    delete process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING
  } else {
    process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING =
      originalDisableCheckpoints
  }

  await Promise.all(
    temporaryDirectories.splice(0).map(path =>
      rm(path, { recursive: true, force: true }),
    ),
  )
})

describe('FileEditTool indentation matching', () => {
  test('edits a unique tab-indented target from a space-indented input', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agentmates-edit-'))
    temporaryDirectories.push(root)
    const directory = join(root, '中文目录')
    const filePath = join(directory, 'Tab 样例.txt')
    await mkdir(directory)
    await writeFile(filePath, '\t\t中文目标：旧值\n\t相邻内容\n', 'utf8')

    const context = createToolUseContext(getDefaultAppState())
    const callTool = await loadToolCaller()
    const input = {
      file_path: filePath,
      old_string: '    中文目标：旧值',
      new_string: '    中文目标：新值',
    }
    await expect(FileEditTool.validateInput(input, context)).resolves.toMatchObject({
      result: false, behavior: 'ask', errorCode: 6,
    })
    await callTool(FileReadTool, { file_path: filePath }, context)
    await expect(FileEditTool.validateInput(input, context)).resolves.toEqual({
      result: true,
      meta: { actualOldString: '\t\t中文目标：旧值' },
    })

    using edit = spyOn(FileEditTool, 'call')
    await callTool(FileEditTool, input, context)

    expect(await readFile(filePath, 'utf8')).toBe(
      '\t\t中文目标：新值\n\t相邻内容\n',
    )
    expect(edit).toHaveBeenCalledTimes(1)
    const [, invocation, canUseTool, parent] = edit.mock.calls[0]
    expect(canUseTool).toBe(hasPermissionsToUseTool)
    if (!invocation.toolUseId) throw new Error('Missing FileEdit tool use ID')
    expect(parent.message.content).toEqual([
      { type: 'tool_use', id: invocation.toolUseId, name: FileEditTool.name, caller: { type: 'direct' }, input },
    ])
  })
})

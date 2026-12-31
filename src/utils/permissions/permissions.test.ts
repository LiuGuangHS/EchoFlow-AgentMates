import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolUseContext, permissionTool as fakeTool } from '../../../tests/fixtures/toolUseContext.js'
import { withJsonFileLease } from '../../server/services/recoverableJsonFile.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { getEmptyToolPermissionContext, type Tool, type ToolPermissionContext, type ToolUseContext } from '../../Tool.js'
import type { PermissionRequestResult } from '../../types/hooks.js'
import * as hooks from '../hooks.js'
import { createAssistantMessage } from '../messages.js'
import * as settings from '../settings/settings.js'
import { getSettingsFilePathForSource, getSettingsForSource } from '../settings/settings.js'
import { resetSettingsCache } from '../settings/settingsCache.js'
import * as loader from './permissionsLoader.js'
import type { PermissionDecision } from './PermissionResult.js'
import {
  checkRuleBasedPermissions,
  deletePermissionRule,
  getDenyRules,
  hasPermissionsToUseTool,
  syncPermissionRulesFromDisk,
} from './permissions.js'

function permissionContext(
  overrides: Partial<ToolPermissionContext>,
): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    ...overrides,
  }
}

function toolUseContext(
  toolPermissionContext: ToolPermissionContext,
): ToolUseContext {
  return createToolUseContext({ ...getDefaultAppState(), toolPermissionContext })
}

async function canUseFakeTool(
  tool: Tool,
  toolPermissionContext: ToolPermissionContext,
): Promise<PermissionDecision> {
  return hasPermissionsToUseTool(
    tool,
    {},
    toolUseContext(toolPermissionContext),
    createAssistantMessage({
      content: [{ type: 'tool_use', id: 'toolu_test', name: tool.name, input: {} }],
    }),
    'toolu_test',
  )
}

it('keeps a headless hook approval for this call and retains denials after a failed save', async () => {
  using write = spyOn(settings, 'updateSettingsForSource')
    .mockReturnValue({ error: new Error('fixture contention') })
  const permissionRequestResult: PermissionRequestResult = {
    behavior: 'allow',
    updatedInput: { path: 'approved' },
    updatedPermissions: [
      { type: 'replaceRules', destination: 'userSettings', behavior: 'deny', rules: [{ toolName: 'NewDeny' }] },
      { type: 'addDirectories', destination: 'userSettings', directories: ['/failed'] },
      { type: 'addDirectories', destination: 'session', directories: ['/session'] },
    ],
  }
  using hook = spyOn(hooks, 'executePermissionRequestHooks').mockImplementation(async function* () {
    yield { permissionRequestResult }
  })
  const context = toolUseContext(permissionContext({
    shouldAvoidPermissionPrompts: true,
    alwaysDenyRules: { userSettings: ['TaskStop'] },
  }))
  const tool = fakeTool({ permissionDecision: { behavior: 'ask', message: 'Confirm' } })
  const owner = createAssistantMessage({ content: 'fixture' })
  const decision = await hasPermissionsToUseTool(tool, {}, context, owner, 'headless')
  expect(decision).toMatchObject({
    behavior: 'allow', updatedInput: { path: 'approved' }, decisionReason: { type: 'hook' },
  })
  expect(hook).toHaveBeenCalledTimes(1)
  expect(write).toHaveBeenCalledTimes(1)
  const current = context.getAppState().toolPermissionContext
  expect(current.alwaysDenyRules.userSettings).toEqual(['TaskStop', 'NewDeny'])
  expect([...current.additionalWorkingDirectories.keys()]).toEqual(['/session'])
})

describe('hasPermissionsToUseTool bypassPermissions mode', () => {
  it('ignores whole-tool ask rules', async () => {
    const result = await canUseFakeTool(
      fakeTool({
        permissionDecision: {
          behavior: 'passthrough',
          message: 'No tool-specific decision',
        },
      }),
      permissionContext({
        mode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
        alwaysAskRules: {
          session: ['FakeTool'],
        },
      }),
    )

    expect(result).toMatchObject({
      behavior: 'allow',
      decisionReason: {
        type: 'mode',
        mode: 'bypassPermissions',
      },
    })
  })

  it('keeps whole-tool ask rules in default mode', async () => {
    const result = await canUseFakeTool(
      fakeTool({
        permissionDecision: {
          behavior: 'passthrough',
          message: 'No tool-specific decision',
        },
      }),
      permissionContext({
        mode: 'default',
        alwaysAskRules: {
          session: ['FakeTool'],
        },
      }),
    )

    expect(result).toMatchObject({
      behavior: 'ask',
      decisionReason: {
        type: 'rule',
      },
    })
  })

  it('ignores content-specific ask rules returned by tools', async () => {
    const result = await canUseFakeTool(
      fakeTool({
        permissionDecision: {
          behavior: 'ask',
          message: 'Ask rule matched',
          decisionReason: {
            type: 'rule',
            rule: {
              source: 'session',
              ruleBehavior: 'ask',
              ruleValue: {
                toolName: 'FakeTool',
                ruleContent: 'sensitive:*',
              },
            },
          },
        },
      }),
      permissionContext({
        mode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      }),
    )

    expect(result).toMatchObject({
      behavior: 'allow',
      decisionReason: {
        type: 'mode',
        mode: 'bypassPermissions',
      },
    })
  })

  it('ignores safety-check ask decisions', async () => {
    const result = await canUseFakeTool(
      fakeTool({
        permissionDecision: {
          behavior: 'ask',
          message: 'Safety check matched',
          decisionReason: {
            type: 'safetyCheck',
            reason: 'Protected path',
            classifierApprovable: false,
          },
        },
      }),
      permissionContext({
        mode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      }),
    )

    expect(result).toMatchObject({
      behavior: 'allow',
      decisionReason: {
        type: 'mode',
        mode: 'bypassPermissions',
      },
    })
  })

  it('preserves explicit deny decisions', async () => {
    const result = await canUseFakeTool(
      fakeTool({
        permissionDecision: {
          behavior: 'deny',
          message: 'Denied by rule',
          decisionReason: {
            type: 'rule',
            rule: {
              source: 'session',
              ruleBehavior: 'deny',
              ruleValue: {
                toolName: 'FakeTool',
              },
            },
          },
        },
      }),
      permissionContext({
        mode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      }),
    )

    expect(result).toMatchObject({
      behavior: 'deny',
      message: 'Denied by rule',
    })
  })

  it('preserves prompts for tools that require user interaction', async () => {
    const result = await canUseFakeTool(
      fakeTool({
        requiresUserInteraction: true,
        permissionDecision: {
          behavior: 'ask',
          message: 'Needs user input',
        },
      }),
      permissionContext({
        mode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      }),
    )

    expect(result).toMatchObject({
      behavior: 'ask',
      message: 'Needs user input',
    })
  })

  it('lets hook rule checks skip ask rules in bypass mode', async () => {
    const result = await checkRuleBasedPermissions(
      fakeTool({
        permissionDecision: {
          behavior: 'ask',
          message: 'Ask rule matched',
          decisionReason: {
            type: 'rule',
            rule: {
              source: 'session',
              ruleBehavior: 'ask',
              ruleValue: {
                toolName: 'FakeTool',
                ruleContent: 'sensitive:*',
              },
            },
          },
        },
      }),
      {},
      toolUseContext(permissionContext({
        mode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      })),
    )

    expect(result).toBeNull()
  })

  it('keeps hook rule-check denies in bypass mode', async () => {
    const result = await checkRuleBasedPermissions(
      fakeTool({
        permissionDecision: {
          behavior: 'deny',
          message: 'Denied by rule',
          decisionReason: {
            type: 'rule',
            rule: {
              source: 'session',
              ruleBehavior: 'deny',
              ruleValue: {
                toolName: 'FakeTool',
              },
            },
          },
        },
      }),
      {},
      toolUseContext(permissionContext({
        mode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      })),
    )

    expect(result).toMatchObject({
      behavior: 'deny',
      message: 'Denied by rule',
    })
  })
})

describe('syncPermissionRulesFromDisk', () => {
  it('revokes stale policy and flag rules on an empty settings snapshot', () => {
    const context = permissionContext({
      alwaysAllowRules: {
        policySettings: ['FakeTool'],
        flagSettings: ['FakeTool'],
        session: ['SessionTool'],
      },
      alwaysDenyRules: {
        policySettings: ['DeniedTool'],
        flagSettings: ['DeniedTool'],
      },
      alwaysAskRules: {
        policySettings: ['AskedTool'],
        flagSettings: ['AskedTool'],
      },
    })

    const synced = syncPermissionRulesFromDisk(context, [])

    expect(synced.alwaysAllowRules.policySettings).toEqual([])
    expect(synced.alwaysAllowRules.flagSettings).toEqual([])
    expect(synced.alwaysDenyRules.policySettings).toEqual([])
    expect(synced.alwaysDenyRules.flagSettings).toEqual([])
    expect(synced.alwaysAskRules.policySettings).toEqual([])
    expect(synced.alwaysAskRules.flagSettings).toEqual([])
    expect(synced.alwaysAllowRules.session).toEqual(['SessionTool'])
  })
})

describe('deletePermissionRule', () => {
  const rule = { source: 'userSettings', ruleBehavior: 'deny', ruleValue: { toolName: 'TaskStop' } } as const
  const initialContext = permissionContext({
    alwaysDenyRules: { userSettings: ['TaskStop', 'Read'], session: ['TaskStop'] },
    alwaysAskRules: { userSettings: ['TaskStop'] },
  })
  const original = { permissions: { deny: ['KillShell', 'Read'], ask: ['TaskStop'] } }
  let previousRoot: string | undefined
  let root: string
  let file: string

  beforeEach(() => {
    previousRoot = process.env.CLAUDE_CONFIG_DIR
    root = mkdtempSync(join(tmpdir(), 'permission-delete-'))
    process.env.CLAUDE_CONFIG_DIR = root
    resetSettingsCache()
    file = join(root, 'settings.json')
    expect(getSettingsFilePathForSource('userSettings')).toBe(file)
    writeFileSync(file, JSON.stringify(original))
  })

  afterEach(() => {
    resetSettingsCache()
    if (previousRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  it('retains a deny rule during lock contention and commits one removal on retry', async () => {
    const setToolPermissionContext = mock()
    const remove = () => deletePermissionRule({ rule, initialContext, setToolPermissionContext })
    await withJsonFileLease(file, async () => {
      await expect(remove()).rejects.toThrow('Failed to delete permission rule')
      expect(setToolPermissionContext).not.toHaveBeenCalled()
      expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(original))
      expect(getSettingsForSource('userSettings')?.permissions?.deny).toEqual(['KillShell', 'Read'])
    })
    await remove()
    expect(setToolPermissionContext).toHaveBeenCalledTimes(1)
    expect(setToolPermissionContext).toHaveBeenCalledWith({
      ...initialContext,
      alwaysDenyRules: { userSettings: ['Read'], session: ['TaskStop'] },
    })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      permissions: { deny: ['Read'], ask: ['TaskStop'] },
    })
    expect(getSettingsForSource('userSettings')?.permissions?.deny).toEqual(['Read'])
  })

  it('preserves concurrent edits and skipped entries when removing a legacy rule', () => {
    expect(getSettingsForSource('userSettings')?.permissions?.deny).toEqual(['KillShell', 'Read'])
    const latest = {
      model: 'updated',
      permissions: {
        deny: ['KillShell', 'Read', 'Write', 'TaskStop', 42, 'TaskStop()'],
        ask: ['Edit'],
        future: { keep: true },
      },
    }
    writeFileSync(file, JSON.stringify(latest))
    expect(loader.deletePermissionRuleFromSettings(rule)).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      ...latest, permissions: { ...latest.permissions, deny: ['Read', 'Write', 42, 'TaskStop()'] },
    })
    expect(getSettingsForSource('userSettings')?.permissions?.deny).toEqual(['Read', 'Write'])
  })

  it('rejects a stale target without restoring a cached settings snapshot', async () => {
    expect(getSettingsForSource('userSettings')?.permissions?.deny).toContain('KillShell')
    const newer = JSON.stringify({ permissions: { deny: ['Write'] } })
    writeFileSync(file, newer)
    const setToolPermissionContext = mock()
    await expect(deletePermissionRule({ rule, initialContext, setToolPermissionContext }))
      .rejects.toThrow('Failed to delete permission rule')
    expect(readFileSync(file, 'utf8')).toBe(newer)
    expect(setToolPermissionContext).not.toHaveBeenCalled()
  })

  it('rejects every read-only source before editing the file or session', async () => {
    using persist = spyOn(loader, 'deletePermissionRuleFromSettings')
    const setToolPermissionContext = mock()
    for (const source of ['policySettings', 'flagSettings', 'command'] as const) {
      await expect(deletePermissionRule({ rule: { ...rule, source }, initialContext, setToolPermissionContext }))
        .rejects.toThrow('Cannot delete permission rules from read-only settings')
    }
    expect(persist).not.toHaveBeenCalled()
    expect(setToolPermissionContext).not.toHaveBeenCalled()
  })

  it('does not delete a rule that is no longer active in the selected source', async () => {
    using persist = spyOn(loader, 'deletePermissionRuleFromSettings')
    const setToolPermissionContext = mock()
    const stale = { ...initialContext, alwaysDenyRules: { session: ['TaskStop'] } }
    await expect(deletePermissionRule({ rule, initialContext: stale, setToolPermissionContext }))
      .rejects.toThrow('Permission rule is no longer active')
    expect(persist).not.toHaveBeenCalled()
    expect(setToolPermissionContext).not.toHaveBeenCalled()
  })

  it('removes only the selected in-memory deny rule including legacy CLI spelling', async () => {
    using persist = spyOn(loader, 'deletePermissionRuleFromSettings')
    for (const source of ['session', 'cliArg'] as const) {
      const context = permissionContext({ alwaysDenyRules: { [source]: ['KillShell', 'Read'] } })
      const [selected] = getDenyRules(context)
      if (!selected) throw new Error('Missing deny rule')
      const update = mock()
      await deletePermissionRule({ rule: selected, initialContext: context, setToolPermissionContext: update })
      expect(update).toHaveBeenCalledTimes(1)
      expect(update).toHaveBeenCalledWith({ ...context, alwaysDenyRules: { [source]: ['Read'] } })
    }
    expect(persist).not.toHaveBeenCalled()
    expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(original))
  })
})

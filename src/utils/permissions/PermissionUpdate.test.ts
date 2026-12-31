import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createToolUseContext, permissionTool } from '../../../tests/fixtures/toolUseContext.js'
import {
  getEmptyToolPermissionContext,
  type ToolPermissionContext,
} from '../../Tool.js'
import * as bootstrap from '../../bootstrap/state.js'
import {
  hasExitedPlanModeInSession,
  needsPlanModeExitAttachment,
  setHasExitedPlanMode,
  setNeedsPlanModeExitAttachment,
} from '../../bootstrap/state.js'
import type { ToolUseConfirm } from '../../components/permissions/PermissionRequest.js'
import { createPermissionContext, createPermissionQueueOps } from '../../hooks/toolPermission/PermissionContext.js'
import { handleInteractivePermission } from '../../hooks/toolPermission/handlers/interactiveHandler.js'
import { withJsonFileLease } from '../../server/services/recoverableJsonFile.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { createAssistantMessage } from '../messages.js'
import * as settings from '../settings/settings.js'
import { resetSettingsCache, setCachedSettingsForSource } from '../settings/settingsCache.js'
import {
  outputSchema,
  permissionPromptToolResultToPermissionDecision,
} from './PermissionPromptToolResultSchema.js'
import {
  applyPermissionUpdate,
  applyPermissionUpdates,
  persistPermissionUpdate,
  persistPermissionUpdates,
} from './PermissionUpdate.js'
import type { PermissionUpdate } from './PermissionUpdateSchema.js'
import { hasPermissionsToUseTool } from './permissions.js'

function permissionContext(
  overrides: Partial<ToolPermissionContext>,
): ToolPermissionContext {
  return {
    ...getEmptyToolPermissionContext(),
    ...overrides,
  }
}

function setMode(mode: PermissionUpdate extends { mode: infer M } ? M : string): PermissionUpdate {
  return { type: 'setMode', mode, destination: 'session' } as PermissionUpdate
}

describe('setMode permission updates', () => {
  beforeEach(() => {
    setHasExitedPlanMode(false)
    setNeedsPlanModeExitAttachment(false)
  })

  it('runs the plan-exit transition when an approval leaves plan mode', () => {
    // The desktop's plan dialog approves ExitPlanMode with
    // `[{ setMode: bypassPermissions }]`. That write used to skip the
    // bookkeeping the CLI does on its own switches (handleSetPermissionMode),
    // so the session kept a half-applied plan exit.
    const next = applyPermissionUpdate(
      permissionContext({
        mode: 'plan',
        prePlanMode: 'bypassPermissions',
        isBypassPermissionsModeAvailable: true,
      }),
      setMode('bypassPermissions'),
    )

    expect(next.mode).toBe('bypassPermissions')
    expect(next.prePlanMode).toBeUndefined()
    expect(hasExitedPlanModeInSession()).toBe(true)
    expect(needsPlanModeExitAttachment()).toBe(true)
  })

  it('applies the same transition through the batch helper hosts call', () => {
    const next = applyPermissionUpdates(
      permissionContext({ mode: 'plan', prePlanMode: 'default' }),
      [
        setMode('acceptEdits'),
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'prompt: run tests' }],
          behavior: 'allow',
          destination: 'session',
        },
      ],
    )

    expect(next.mode).toBe('acceptEdits')
    expect(next.prePlanMode).toBeUndefined()
    expect(hasExitedPlanModeInSession()).toBe(true)
  })

  it('refuses bypassPermissions when the session cannot use it', () => {
    // Same gate the CLI applies to its own switches: an org policy or a
    // session launched without the capability must not be overridden by a
    // permission update.
    const context = permissionContext({
      mode: 'plan',
      prePlanMode: 'default',
      isBypassPermissionsModeAvailable: false,
    })

    const next = applyPermissionUpdate(context, setMode('bypassPermissions'))

    expect(next.mode).toBe('plan')
    expect(next).toBe(context)
  })

  it('leaves the plan-exit flags alone for mode changes outside plan mode', () => {
    const next = applyPermissionUpdate(
      permissionContext({ mode: 'default', prePlanMode: undefined }),
      setMode('acceptEdits'),
    )

    expect(next.mode).toBe('acceptEdits')
    expect(hasExitedPlanModeInSession()).toBe(false)
    expect(needsPlanModeExitAttachment()).toBe(false)
  })
})

describe('permission update persistence', () => {
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = fs
  const { getSettingsFilePathForSource, getSettingsForSource } = settings
  const removeDeny: PermissionUpdate = {
    type: 'removeRules',
    destination: 'userSettings',
    behavior: 'deny',
    rules: [{ toolName: 'TaskStop' }, { toolName: 'Bash' }],
  }
  const addDeny: PermissionUpdate = {
    type: 'addRules',
    destination: 'userSettings',
    behavior: 'deny',
    rules: [{ toolName: 'TaskStop' }, { toolName: 'Edit' }],
  }
  const initial = JSON.stringify({
    model: 'cached',
    permissions: { deny: ['KillShell', 'Read'], additionalDirectories: ['/old'] },
  })
  let previousRoot: string | undefined
  let root: string
  let file: string

  beforeEach(() => {
    previousRoot = process.env.CLAUDE_CONFIG_DIR
    root = mkdtempSync(join(tmpdir(), 'permission-updates-'))
    process.env.CLAUDE_CONFIG_DIR = root
    resetSettingsCache()
    setCachedSettingsForSource('policySettings', null)
    file = join(root, 'settings.json')
    expect(getSettingsFilePathForSource('userSettings')).toBe(file)
    writeFileSync(file, initial)
  })

  afterEach(() => {
    resetSettingsCache()
    if (previousRoot === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousRoot
    rmSync(root, { recursive: true, force: true })
  })

  it('removes only requested valid rules from the latest file through an SDK approval', () => {
    expect(getSettingsForSource('userSettings')?.permissions?.deny).toEqual(['KillShell', 'Read'])
    const latest = {
      model: 'current',
      permissions: {
        deny: ['KillShell', 'Read', 'Bash(*)', 'Bash(git *)', 'TaskStop', 'Write', 42, 'TaskStop()'],
        ask: ['Bash'],
        future: { keep: true },
      },
    }
    writeFileSync(file, JSON.stringify(latest))
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
    const context = createToolUseContext({
      ...getDefaultAppState(),
      toolPermissionContext: permissionContext({
        alwaysDenyRules: {
          userSettings: ['TaskStop', 'Bash', 'Read', 'Bash(git *)', 'Write'],
          session: ['Bash'],
        },
      }),
    })
    const response = outputSchema().parse({
      behavior: 'allow', updatedInput: {}, updatedPermissions: [removeDeny],
    })
    const decision = permissionPromptToolResultToPermissionDecision(
      response, tool, { path: 'fixture' }, context,
    )
    expect(decision).toMatchObject({ behavior: 'allow', updatedInput: { path: 'fixture' } })
    expect(context.getAppState().toolPermissionContext.alwaysDenyRules).toEqual({
      userSettings: ['Read', 'Bash(git *)', 'Write'], session: ['Bash'],
    })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      ...latest,
      permissions: { ...latest.permissions, deny: ['Read', 'Bash(git *)', 'Write', 42, 'TaskStop()'] },
    })
    expect(getSettingsForSource('userSettings')?.permissions?.deny).toEqual(['Read', 'Bash(git *)', 'Write'])
  })

  it('revokes an existing allowance under its previous SDK name without affecting denials', () => {
    writeFileSync(file, JSON.stringify({ permissions: { allow: ['TaskStop', 'Read'], deny: ['KillShell'] } }))
    const context = createToolUseContext({
      ...getDefaultAppState(),
      toolPermissionContext: permissionContext({
        alwaysAllowRules: { userSettings: ['TaskStop', 'Read'] },
        alwaysDenyRules: { userSettings: ['TaskStop'] },
      }),
    })
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
    const response = outputSchema().parse({
      behavior: 'allow', updatedInput: {},
      updatedPermissions: [
        { type: 'removeRules', behavior: 'allow', destination: 'userSettings', rules: [{ toolName: 'KillShell' }] },
      ],
    })
    const decision = permissionPromptToolResultToPermissionDecision(response, tool, {}, context)
    expect(decision.behavior).toBe('allow')
    const current = context.getAppState().toolPermissionContext
    expect(current.alwaysAllowRules.userSettings).toEqual(['Read'])
    expect(current.alwaysDenyRules.userSettings).toEqual(['TaskStop'])
    expect(JSON.parse(readFileSync(file, 'utf8')).permissions).toEqual({ allow: ['Read'], deny: ['KillShell'] })
  })

  it('does not reintroduce a stale deny list or publish a deletion when the target is gone', () => {
    expect(getSettingsForSource('userSettings')?.permissions?.deny).toContain('KillShell')
    const current = '{"permissions":{"deny":["Edit","Write","TaskStop()"]}}'
    writeFileSync(file, current)
    const result = persistPermissionUpdate(removeDeny)
    expect(readFileSync(file, 'utf8')).toBe(current)
    expect(result).toBe('unchanged')
  })

  it('appends to the latest rules without reapplying old settings or losing skipped entries', () => {
    expect(getSettingsForSource('userSettings')?.model).toBe('cached')
    const latest = {
      model: 'updated', hooks: 'unrecognized', extension: true,
      permissions: { deny: ['KillShell', 'Write', 42, 'Edit()'], ask: ['Read'] },
    }
    writeFileSync(file, JSON.stringify(latest))
    const result = persistPermissionUpdate(addDeny)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      ...latest,
      permissions: { ...latest.permissions, deny: [...latest.permissions.deny, 'Edit'] },
    })
    expect(result).toBe('saved')
  })

  it('reports a conflict after editing without replacing a newer deny list or retrying', () => {
    const latest = '{"permissions":{"deny":["KillShell","Read","Write"]}}'
    using stage = spyOn(fs, 'writeFileSync').mockImplementationOnce((target, data, options) => {
      writeFileSync(target, data, options)
      writeFileSync(file, latest)
    })
    const result = persistPermissionUpdates([removeDeny, addDeny])
    expect(stage).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ userSettings: 'failed' })
    expect(readFileSync(file, 'utf8')).toBe(latest)
    expect(fs.readdirSync(root)).toEqual(['settings.json'])
  })

  it('deduplicates repeated additions and does not rewrite an already satisfied batch', () => {
    const result = persistPermissionUpdates([addDeny, addDeny])
    expect(result).toEqual({ userSettings: 'saved' })
    const current = readFileSync(file, 'utf8')
    expect(JSON.parse(current).permissions.deny).toEqual(['KillShell', 'Read', 'Edit'])
    setCachedSettingsForSource('policySettings', null)
    expect(persistPermissionUpdate(addDeny)).toBe('unchanged')
    expect(readFileSync(file, 'utf8')).toBe(current)
  })

  it('edits directories in order without overwriting concurrent entries', () => {
    expect(getSettingsForSource('userSettings')?.permissions?.additionalDirectories).toEqual(['/old'])
    writeFileSync(file, '{"permissions":{"additionalDirectories":["/new","/old","/concurrent"],"deny":["Write"]}}')
    using write = spyOn(settings, 'updateSettingsForSource')
    const result = persistPermissionUpdates([
      { type: 'addDirectories', destination: 'userSettings', directories: ['/next', '/new'] },
      { type: 'removeDirectories', destination: 'userSettings', directories: ['/old'] },
      { type: 'setMode', destination: 'userSettings', mode: 'plan' },
      { type: 'replaceRules', destination: 'userSettings', behavior: 'ask', rules: [{ toolName: 'Read' }] },
    ])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      permissions: {
        additionalDirectories: ['/new', '/concurrent', '/next'],
        deny: ['Write'], defaultMode: 'plan', ask: ['Read'],
      },
    })
    expect(write).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ userSettings: 'saved' })
  })

  it('reports a locked source and still saves the independent project update', async () => {
    using cwd = spyOn(bootstrap, 'getOriginalCwd').mockReturnValue(root)
    const project = join(root, '.claude', 'settings.json')
    expect(getSettingsFilePathForSource('projectSettings')).toBe(project)
    const updates: PermissionUpdate[] = [
      removeDeny,
      { ...addDeny, destination: 'session' },
      { ...addDeny, destination: 'projectSettings' },
      { ...removeDeny, destination: 'cliArg' },
    ]
    const before = structuredClone(updates)
    await withJsonFileLease(file, async () => {
      const result = persistPermissionUpdates(updates)
      expect(readFileSync(file, 'utf8')).toBe(initial)
      expect(JSON.parse(readFileSync(project, 'utf8'))).toEqual({
        permissions: { deny: ['TaskStop', 'Edit'] },
      })
      expect(updates).toEqual(before)
      expect(result).toEqual({ userSettings: 'failed', projectSettings: 'saved' })
    })
  })

  it('preserves the current approval exactly once during a persistence failure', async () => {
    const input = { path: 'fixture' }
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: input } })
    const context = createToolUseContext({
      ...getDefaultAppState(),
      toolPermissionContext: permissionContext({ alwaysDenyRules: { userSettings: ['TaskStop', 'Read'] } }),
    })
    const owner = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'fixture-id', name: tool.name, input }],
    })
    function setContext(next: ToolPermissionContext) {
      context.setAppState(prev => ({ ...prev, toolPermissionContext: next }))
    }
    let queue: ToolUseConfirm[] = []
    const ops = createPermissionQueueOps(update => {
      queue = typeof update === 'function' ? update(queue) : update
    })
    const ctx = createPermissionContext(tool, input, context, owner, 'fixture-id', setContext, ops)
    const decide = mock()
    handleInteractivePermission({
      ctx,
      description: 'Confirm this call',
      result: { behavior: 'ask', message: 'Confirm' },
      awaitAutomatedChecksBeforeDialog: true,
    }, decide)
    const [prompt] = queue
    if (!prompt) throw new Error('Missing approval')
    using write = spyOn(settings, 'updateSettingsForSource')
    await withJsonFileLease(file, async () => {
      await prompt.onAllow(input, [removeDeny])
      await prompt.onAllow(input, [removeDeny])
      expect(decide).toHaveBeenCalledTimes(1)
      expect(decide).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'allow', updatedInput: input }))
      expect(write).toHaveBeenCalledTimes(1)
      expect(context.abortController.signal.aborted).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(initial)
      expect(context.toolDecisions?.get('fixture-id')?.decision).toBe('accept')
      expect(context.getAppState().toolPermissionContext.alwaysDenyRules.userSettings).toContain('Read')
      expect(context.getAppState().toolPermissionContext.alwaysDenyRules.userSettings).toContain('TaskStop')
      expect(context.toolDecisions?.get('fixture-id')?.source).toBe('user_temporary')
      const stop = permissionTool({
        name: 'TaskStop',
        permissionDecision: { behavior: 'allow', updatedInput: {} },
      })
      expect(await hasPermissionsToUseTool(stop, {}, context, owner, 'next-id')).toMatchObject({
        behavior: 'deny', decisionReason: { type: 'rule', rule: { source: 'userSettings' } },
      })
    })
  })

  it('commits independent sources and keeps only restrictions from a failed source', async () => {
    using cwd = spyOn(bootstrap, 'getOriginalCwd').mockReturnValue(root)
    const project = join(root, '.claude', 'settings.json')
    expect(getSettingsFilePathForSource('projectSettings')).toBe(project)
    const context = createToolUseContext({
      ...getDefaultAppState(),
      toolPermissionContext: permissionContext({
        alwaysAllowRules: { userSettings: ['OldTool', 'KeepTool'] },
        alwaysDenyRules: { userSettings: ['TaskStop', 'Read'] },
        alwaysAskRules: { userSettings: ['AskTool'] },
        additionalWorkingDirectories: new Map([
          ['/old', { path: '/old', source: 'userSettings' }],
        ]),
        isBypassPermissionsModeAvailable: true,
      }),
    })
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
    const owner = createAssistantMessage({ content: 'fixture' })
    const ctx = createPermissionContext(tool, {}, context, owner, 'mixed', next => {
      context.setAppState(prev => ({ ...prev, toolPermissionContext: next }))
    })
    const grant = {
      type: 'addRules', behavior: 'allow', destination: 'userSettings',
      rules: [{ toolName: 'NewTool' }],
    } satisfies PermissionUpdate
    const updates: PermissionUpdate[] = [
      removeDeny,
      grant,
      { ...grant, type: 'replaceRules', rules: [...grant.rules, { toolName: 'KeepTool' }] },
      { ...grant, type: 'replaceRules', behavior: 'deny' },
      { ...grant, type: 'removeRules', behavior: 'ask', rules: [{ toolName: 'AskTool' }] },
      { ...grant, behavior: 'ask', rules: [{ toolName: 'MoreChecks' }] },
      { type: 'addDirectories', destination: 'userSettings', directories: ['/new'] },
      { type: 'removeDirectories', destination: 'userSettings', directories: ['/old'] },
      { type: 'setMode', destination: 'userSettings', mode: 'bypassPermissions' },
      { ...grant, destination: 'projectSettings', rules: [{ toolName: 'ProjectTool' }] },
      { ...grant, destination: 'session', rules: [{ toolName: 'SessionTool' }] },
      { ...grant, destination: 'cliArg', rules: [{ toolName: 'CliTool' }] },
    ]
    const before = structuredClone(updates)
    await withJsonFileLease(file, async () => {
      const decision = await ctx.handleUserAllow({ path: 'once' }, updates)
      expect(decision).toMatchObject({ behavior: 'allow', updatedInput: { path: 'once' } })
      expect(readFileSync(file, 'utf8')).toBe(initial)
      expect(JSON.parse(readFileSync(project, 'utf8'))).toEqual({ permissions: { allow: ['ProjectTool'] } })
      expect(updates).toEqual(before)
      const next = context.getAppState().toolPermissionContext
      expect(next.alwaysAllowRules).toEqual({
        userSettings: ['KeepTool'], projectSettings: ['ProjectTool'],
        session: ['SessionTool'], cliArg: ['CliTool'],
      })
      expect(next.alwaysDenyRules.userSettings).toEqual(['TaskStop', 'Read', 'NewTool'])
      expect(next.alwaysAskRules.userSettings).toEqual(['AskTool', 'MoreChecks'])
      expect(next.additionalWorkingDirectories.size).toBe(0)
      expect(next.mode).toBe('default')
      expect(context.toolDecisions?.get('mixed')?.source).toBe('user_temporary')
    })
  })

  it('distinguishes a failed single write from an in-memory update', async () => {
    await withJsonFileLease(file, async () => {
      expect(persistPermissionUpdate(removeDeny)).toBe('failed')
      expect(persistPermissionUpdate({ ...addDeny, destination: 'session' })).toBeUndefined()
      expect(persistPermissionUpdate({ ...removeDeny, destination: 'cliArg' })).toBeUndefined()
      expect(readFileSync(file, 'utf8')).toBe(initial)
    })
  })

  it('does not persist a mode the approval cannot enable, while applying its session sibling', async () => {
    const context = createToolUseContext({
      ...getDefaultAppState(),
      toolPermissionContext: permissionContext({ isBypassPermissionsModeAvailable: false }),
    })
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
    const ctx = createPermissionContext(tool, {}, context, createAssistantMessage({ content: 'fixture' }),
      'mode', next => context.setAppState(prev => ({ ...prev, toolPermissionContext: next })))
    const decision = await ctx.handleUserAllow({}, [
      { type: 'setMode', destination: 'userSettings', mode: 'bypassPermissions' },
      { type: 'addDirectories', destination: 'session', directories: ['/session'] },
    ])
    expect(decision.behavior).toBe('allow')
    expect(context.getAppState().toolPermissionContext.mode).toBe('default')
    expect(context.getAppState().toolPermissionContext.additionalWorkingDirectories.has('/session')).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(initial)
    expect(context.toolDecisions?.get('mode')?.source).toBe('user_temporary')
  })

  it('does not turn a managed-only refusal into an allow grant through a replacement', () => {
    const context = createToolUseContext(getDefaultAppState())
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    const response = outputSchema().parse({
      behavior: 'allow', updatedInput: {},
      updatedPermissions: [{ type: 'replaceRules', behavior: 'allow', destination: 'userSettings',
        rules: [{ toolName: 'Write' }] }],
    })
    const decision = permissionPromptToolResultToPermissionDecision(response, tool, {}, context)
    expect(decision.behavior).toBe('allow')
    expect(context.getAppState().toolPermissionContext.alwaysAllowRules.userSettings ?? []).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(initial)
  })

  it('acknowledges an independent successful save and a later identical durable grant', async () => {
    const context = createToolUseContext(getDefaultAppState())
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
    const ctx = createPermissionContext(tool, {}, context, createAssistantMessage({ content: 'fixture' }),
      'save', next => context.setAppState(prev => ({ ...prev, toolPermissionContext: next })))
    const grant: PermissionUpdate = {
      type: 'addDirectories', destination: 'userSettings', directories: ['/new'],
    }
    for (const path of ['first', 'second']) {
      expect(await ctx.handleUserAllow({ path }, [grant])).toMatchObject({
        behavior: 'allow', updatedInput: { path },
      })
      expect(context.toolDecisions?.get('save')?.source).toBe('user_permanent')
      expect(getSettingsForSource('userSettings')?.permissions?.additionalDirectories).toEqual(['/old', '/new'])
    }
  })

  it('keeps same-source changes private if a later entry would overwrite malformed settings', () => {
    const original = '{"permissions":{"deny":["KillShell","Read"],"additionalDirectories":{"future":1}}}'
    writeFileSync(file, original)
    const result = persistPermissionUpdates([
      removeDeny,
      { type: 'addDirectories', directories: ['/next'], destination: 'userSettings' },
    ])
    expect(readFileSync(file, 'utf8')).toBe(original)
    expect(result).toEqual({ userSettings: 'failed' })
  })

  it('reports blocked managed additions and invalid JSON without touching the original bytes', () => {
    setCachedSettingsForSource('policySettings', { allowManagedPermissionRulesOnly: true })
    expect(persistPermissionUpdate(addDeny)).toBe('failed')
    expect(persistPermissionUpdate({ ...addDeny, behavior: 'allow' })).toBe('failed')
    expect(readFileSync(file, 'utf8')).toBe(initial)
    const corrupt = '{"permissions":'
    writeFileSync(file, corrupt)
    expect(persistPermissionUpdate(removeDeny)).toBe('failed')
    expect(readFileSync(file, 'utf8')).toBe(corrupt)
  })

  it('does not replace existing denials with rules the settings reader would discard', () => {
    const result = persistPermissionUpdate({
      type: 'replaceRules', behavior: 'deny', destination: 'userSettings',
      rules: [{ toolName: 'Read', ruleContent: 'source:*' }],
    })
    expect(readFileSync(file, 'utf8')).toBe(initial)
    expect(result).toBe('failed')
  })

  it('keeps an accepted SDK response when the settings writer throws before returning', () => {
    using write = spyOn(settings, 'updateSettingsForSource').mockImplementation(() => {
      throw new Error('fixture write failed')
    })
    const context = createToolUseContext(getDefaultAppState())
    const tool = permissionTool({ permissionDecision: { behavior: 'allow', updatedInput: {} } })
    const decision = permissionPromptToolResultToPermissionDecision(
      { behavior: 'allow', updatedInput: {}, updatedPermissions: [removeDeny] },
      tool, { path: 'fixture' }, context,
    )
    expect(decision).toMatchObject({ behavior: 'allow', updatedInput: { path: 'fixture' } })
    expect(write).toHaveBeenCalledTimes(1)
    expect(readFileSync(file, 'utf8')).toBe(initial)
  })
})

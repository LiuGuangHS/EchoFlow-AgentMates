import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeUsage } from '../../services/api/emptyUsage.js'
import { getDefaultAppState, type AppState } from '../../state/AppStateStore.js'
import { getEmptyToolPermissionContext, type Tool, type ToolUseContext } from '../../Tool.js'
import { BashTool } from '../../tools/BashTool/BashTool.js'
import { PowerShellTool } from '../../tools/PowerShellTool/PowerShellTool.js'
import { createFileStateCacheWithSizeLimit } from '../fileStateCache.js'
import { createAssistantMessage } from '../messages.js'
import {
  resetSettingsCache,
  setCachedSettingsForSource,
} from '../settings/settingsCache.js'
import { SettingsSchema } from '../settings/types.js'
import {
  _resetForTesting as resetAutoModeState,
  setAutoModeActive,
} from './autoModeState.js'
import { createDenialTrackingState } from './denialTracking.js'

const originalEnv = {
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
}

let classifierMode: 'allow' | 'block' | 'parse-failure' | 'unavailable' =
  'allow'
let configDir = ''

const actualSideQuery = await import('../sideQuery.js')
type ClassifierMessage = Awaited<ReturnType<typeof actualSideQuery.sideQuery>>

beforeEach(() => {
  spyOn(actualSideQuery, 'sideQuery').mockImplementation(async (): Promise<ClassifierMessage> => {
    if (classifierMode === 'unavailable') throw new Error('classifier offline')
    const content: ClassifierMessage['content'] =
      classifierMode === 'parse-failure'
        ? [{ type: 'text', text: 'not structured', citations: null }]
        : [
            {
              type: 'tool_use',
              id: 'toolu_classifier',
              name: 'classify_result',
              input: {
                thinking: 'checked policy',
                shouldBlock: classifierMode === 'block',
                reason: classifierMode === 'block' ? 'unsafe action' : 'safe action',
              },
            },
          ]
    return {
      id: 'msg_classifier',
      type: 'message',
      role: 'assistant',
      model: 'test-model',
      container: null,
      context_management: null,
      diagnostics: null,
      stop_details: null,
      stop_reason: 'tool_use',
      stop_sequence: null,
      content,
      usage: normalizeUsage({ input_tokens: 1, output_tokens: 1 }),
    }
  })
})

const { hasPermissionsToUseTool } = await import('./permissions.js')

beforeAll(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'agentmates-auto-mode-'))
  process.env.ANTHROPIC_API_KEY = 'test-key'
  process.env.CLAUDE_CONFIG_DIR = configDir
})

afterEach(() => {
  mock.restore()
  classifierMode = 'allow'
  resetSettingsCache()
  resetAutoModeState()
})

afterAll(async () => {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  if (configDir) await rm(configDir, { recursive: true, force: true })
})

const riskyTool: Tool = {
  ...BashTool,
  name: 'RiskyTool',
  toAutoClassifierInput: input => input,
  checkPermissions: async () => ({
    behavior: 'ask',
    message: 'manual approval required',
    decisionReason: { type: 'mode', mode: 'default' },
  }),
}

function context(options?: {
  headless?: boolean
  consecutiveDenials?: number
  totalDenials?: number
  tool?: Tool
  allowRules?: Partial<Record<'session' | 'flagSettings' | 'policySettings', string[]>>
  mode?: 'auto' | 'plan'
}): ToolUseContext {
  const headless = options?.headless ?? false
  let state: AppState = {
    ...getDefaultAppState(),
    toolPermissionContext: {
      ...getEmptyToolPermissionContext(),
      mode: options?.mode ?? 'auto',
      shouldAvoidPermissionPrompts: headless,
      alwaysAllowRules: options?.allowRules ?? {},
    },
    denialTracking: {
      ...createDenialTrackingState(),
      consecutiveDenials: options?.consecutiveDenials ?? 0,
      totalDenials: options?.totalDenials ?? 0,
    },
  }
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(),
    messages: [],
    options: {
      tools: [options?.tool ?? riskyTool], mainLoopModel: 'test-model',
      commands: [], agentDefinitions: state.agentDefinitions, mcpClients: [], mcpResources: {},
      thinkingConfig: { type: 'disabled' }, isNonInteractiveSession: headless, debug: false, verbose: false,
    },
    getAppState: () => state,
    setAppState: update => { state = update(state) },
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
  }
}

function decide(ctx = context(), command = 'risky', toolUseId = 'toolu_risky') {
  const [tool] = ctx.options.tools
  if (!tool) throw new Error('Missing tool for permission check')
  const input = { command }
  const parent = createAssistantMessage({
    content: [{ type: 'tool_use', id: toolUseId, name: tool.name, input }],
  })
  return hasPermissionsToUseTool(tool, input, ctx, parent, toolUseId)
}

function classifyAllShell() {
  setCachedSettingsForSource('userSettings', SettingsSchema().parse({
    autoMode: { classifyAllShell: true },
  }))
}

const transcriptClassifierEnabled = feature('TRANSCRIPT_CLASSIFIER')
  ? true
  : false
const autoModeDescribe = transcriptClassifierEnabled ? describe : describe.skip

describe('auto mode permission feature guard', () => {
  const featureOffTest = transcriptClassifierEnabled ? test.skip : test

  featureOffTest('does not enable classifier-only tests without the feature', () => {
    expect(transcriptClassifierEnabled).toBe(false)
  })
})

autoModeDescribe('auto mode classifier decisions', () => {
  test('allows a classifier-approved action', async () => {
    classifierMode = 'allow'
    expect(await decide()).toMatchObject({
      behavior: 'allow',
      decisionReason: { type: 'classifier', classifier: 'auto-mode' },
    })
  })

  test('denies a classifier-blocked action', async () => {
    classifierMode = 'block'
    const ctx = context()
    const previous = ctx.getAppState()
    expect(await decide(ctx)).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'classifier', reason: 'unsafe action' },
    })
    expect(previous.denialTracking).toEqual({ consecutiveDenials: 0, totalDenials: 0 })
    expect(ctx.getAppState().denialTracking).toEqual({ consecutiveDenials: 1, totalDenials: 1 })
  })

  test('fails closed on an unparseable classifier response', async () => {
    classifierMode = 'parse-failure'
    expect(await decide()).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'classifier' },
    })
  })

  test('restores the original ask when the classifier is unavailable interactively', async () => {
    classifierMode = 'unavailable'
    expect(await decide()).toMatchObject({
      behavior: 'ask',
      message: 'manual approval required',
    })
  })

  test('fails closed when the classifier is unavailable headlessly', async () => {
    classifierMode = 'unavailable'
    expect(await decide(context({ headless: true }))).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'classifier', reason: 'Classifier unavailable' },
    })
  })

  test('classifies Bash even when acceptEdits would allow it under classifyAllShell', async () => {
    classifyAllShell()
    classifierMode = 'block'
    const shellTool: Tool = {
      ...BashTool,
      checkPermissions: async (_input, toolContext) =>
        toolContext.getAppState().toolPermissionContext.mode === 'acceptEdits'
          ? { behavior: 'allow' }
          : {
              behavior: 'ask',
              message: 'manual approval required',
              decisionReason: { type: 'mode', mode: 'default' },
            },
    }
    const ctx = context({ tool: shellTool })

    expect(await decide(ctx, 'git status', 'toolu_shell')).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'classifier', reason: 'unsafe action' },
    })
  })

  test.each(['session', 'flagSettings', 'policySettings'] as const)(
    'classifies Bash before returning a %s allow rule under classifyAllShell',
    async source => {
      classifyAllShell()
      classifierMode = 'block'
      const shellTool: Tool = {
        ...BashTool,
        checkPermissions: async () => ({ behavior: 'passthrough', message: 'Check the Bash allow rule' }),
      }
      const ctx = context({
        tool: shellTool,
        allowRules: { [source]: ['Bash'] },
      })

      expect(await decide(ctx, 'git status', `toolu_shell_${source}`)).toMatchObject({
        behavior: 'deny',
        decisionReason: { type: 'classifier', reason: 'unsafe action' },
      })
    },
  )

  test('classifies a dynamic Bash allow result under classifyAllShell', async () => {
    classifyAllShell()
    classifierMode = 'block'
    const shellTool: Tool = {
      ...BashTool,
      checkPermissions: async () => ({ behavior: 'allow' }),
    }
    const ctx = context({ tool: shellTool })

    expect(await decide(ctx, 'git status', 'toolu_dynamic_shell')).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'classifier', reason: 'unsafe action' },
    })
  })

  test('classifies a Plan-mode shell allow while Auto remains active', async () => {
    classifyAllShell()
    setAutoModeActive(true)
    classifierMode = 'block'
    const shellTool: Tool = {
      ...BashTool,
      checkPermissions: async () => ({ behavior: 'allow' }),
    }
    const ctx = context({ tool: shellTool, mode: 'plan' })

    expect(await decide(ctx, 'git status', 'toolu_plan_shell')).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'classifier', reason: 'unsafe action' },
    })
  })

  test('classifies PowerShell instead of returning its interactive guard under classifyAllShell', async () => {
    classifyAllShell()
    classifierMode = 'block'
    const shellTool: Tool = {
      ...PowerShellTool,
      checkPermissions: async () => ({
        behavior: 'ask',
        message: 'PowerShell permission required',
      }),
    }
    const ctx = context({ tool: shellTool })

    expect(await decide(ctx, 'Get-ChildItem', 'toolu_powershell')).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'classifier', reason: 'unsafe action' },
    })
  })
})

autoModeDescribe('auto mode denial limits', () => {
  test('falls back to human review after three consecutive denials', async () => {
    classifierMode = 'block'
    expect(await decide(context({ consecutiveDenials: 2, totalDenials: 2 }))).toMatchObject({
      behavior: 'ask',
      decisionReason: { type: 'classifier' },
    })
  })

  test('falls back to human review after twenty total denials', async () => {
    classifierMode = 'block'
    expect(await decide(context({ consecutiveDenials: 0, totalDenials: 19 }))).toMatchObject({
      behavior: 'ask',
      decisionReason: { type: 'classifier' },
    })
  })
})

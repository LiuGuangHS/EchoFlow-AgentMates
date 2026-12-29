import { describe, expect, spyOn, test } from 'bun:test'
import { createToolUseContext } from '../../../tests/fixtures/toolUseContext.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import { getParserModule } from '../../utils/bash/bashParser.js'
import * as parser from '../../utils/bash/parser.js'
import * as shellQuote from '../../utils/bash/shellQuote.js'
import * as debug from '../../utils/debug.js'
import {
  BINARY_HIJACK_VARS,
  bashToolHasPermission,
  getFirstWordPrefix,
  getSimpleCommandPrefix,
  matchWildcardPattern,
  stripAllLeadingEnvVars,
  stripSafeWrappers,
  stripWrappersFromArgv,
} from './bashPermissions'

describe('bashToolHasPermission early decisions', () => {
  test('preserves an explicit denial before asking for a semantic failure', async () => {
    const command = 'eval echo'
    const root = getParserModule()?.parse(command, Infinity)
    if (!root) throw new Error('Expected a parsed Bash command')
    using parse = spyOn(parser, 'parseCommandRaw').mockResolvedValue(root)
    const state = getDefaultAppState()
    const denyContext = createToolUseContext({
      ...state,
      toolPermissionContext: {
        ...state.toolPermissionContext,
        alwaysDenyRules: { session: ['Bash(eval:*)'] },
      },
    })
    const denied = await bashToolHasPermission({ command }, denyContext)
    expect(denied).toMatchObject({
      behavior: 'deny',
      decisionReason: { type: 'rule' },
    })

    const prompt = await bashToolHasPermission(
      { command },
      createToolUseContext(state),
    )
    expect(prompt).toMatchObject({
      behavior: 'ask',
      decisionReason: {
        type: 'other',
        reason: expect.stringContaining('evaluates arguments as shell code'),
      },
      suggestions: [],
    })
    expect(parse).toHaveBeenCalledTimes(2)
  })

  test('reports a legacy parse failure before command matching', async () => {
    using parse = spyOn(parser, 'parseCommandRaw').mockResolvedValue(null)
    using legacy = spyOn(shellQuote, 'tryParseShellCommand').mockReturnValue({
      success: false,
      error: 'fixture parse error',
    })
    using log = spyOn(debug, 'logForDebugging').mockImplementation(() => {})
    const result = await bashToolHasPermission(
      { command: 'echo fixture' },
      createToolUseContext(getDefaultAppState()),
    )
    const reason =
      'Command contains malformed syntax that cannot be parsed: fixture parse error'
    expect(result).toMatchObject({
      behavior: 'ask',
      message: reason,
      decisionReason: { type: 'other', reason },
    })
    expect(parse).toHaveBeenCalledWith('echo fixture')
    expect(legacy).toHaveBeenCalledWith('echo fixture')
    expect(log).toHaveBeenCalledWith(
      'bashToolHasPermission: tree-sitter unavailable, using legacy shell-quote path',
    )
  })
})

describe('bash permission command normalization', () => {
  test('extracts stable prefixes only through safe env vars', () => {
    expect(getSimpleCommandPrefix('NODE_ENV=production npm run build')).toBe('npm run')
    expect(getSimpleCommandPrefix('MY_VAR=value npm run build')).toBeNull()
    expect(getSimpleCommandPrefix('git commit -m "fix"')).toBe('git commit')
    expect(getSimpleCommandPrefix('chmod 755 file')).toBeNull()
  })

  test('uses first-word fallback without suggesting broad shell wrappers', () => {
    expect(getFirstWordPrefix('python3 script.py 2>&1 | tail -20')).toBe('python3')
    expect(getFirstWordPrefix('bash -c "rm -rf /tmp/x"')).toBeNull()
    expect(getFirstWordPrefix('./script.sh')).toBeNull()
  })

  test('strips only safe wrappers and leading safe env assignments', () => {
    expect(stripSafeWrappers('RUST_LOG=debug timeout -k 5s --signal TERM 10s nohup nice -n 5 -- git status')).toBe('git status')
    expect(stripSafeWrappers('timeout -k$(id) 10s ls')).toBe('timeout -k$(id) 10s ls')
    expect(stripSafeWrappers('timeout 10s FOO=bar npm test')).toBe('FOO=bar npm test')
  })

  test('normalizes wrapper argv with the same safety boundary', () => {
    expect(stripWrappersFromArgv(['timeout', '--signal', 'TERM', '10s', 'nohup', 'git', 'status'])).toEqual(['git', 'status'])
    expect(stripWrappersFromArgv(['timeout', '--signal', '$(id)', '10s', 'ls'])).toEqual(['timeout', '--signal', '$(id)', '10s', 'ls'])
    expect(stripWrappersFromArgv(['nice', '-n', '5', '--', 'git', 'status'])).toEqual(['git', 'status'])
  })

  test('strips arbitrary leading env vars for deny matching but keeps binary hijack vars', () => {
    expect(stripAllLeadingEnvVars('FOO=bar TOKEN="safe value" claude --help')).toBe('claude --help')
    expect(stripAllLeadingEnvVars('PATH=/tmp/bin claude --help', BINARY_HIJACK_VARS)).toBe('PATH=/tmp/bin claude --help')
  })

  test('matches wildcard permission patterns consistently', () => {
    expect(matchWildcardPattern('git *', 'git status --short')).toBe(true)
    expect(matchWildcardPattern('git commit', 'git status')).toBe(false)
  })
})

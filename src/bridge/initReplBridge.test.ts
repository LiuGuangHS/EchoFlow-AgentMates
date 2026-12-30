import { feature } from 'bun:bundle'
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import * as growthbook from '../services/analytics/growthbook.js'
import * as oauth from '../services/oauth/client.js'
import * as policy from '../services/policyLimits/index.js'
import * as auth from '../utils/auth.js'
import * as config from '../utils/config.js'
import * as git from '../utils/git.js'
import { createUserMessage } from '../utils/messages.js'
import * as bridgeConfig from './bridgeConfig.js'
import * as enabled from './bridgeEnabled.js'
import * as sessions from './createSession.js'
import * as debug from './debugUtils.js'
import * as envLess from './envLessBridgeConfig.js'
import { initReplBridge } from './initReplBridge.js'
import * as direct from './remoteBridgeCore.js'
import * as environment from './replBridge.js'
import * as compat from './sessionIdCompat.js'

afterEach(() => mock.restore())

function offlineBridge() {
  spyOn(compat, 'setCseShimGate').mockImplementation(() => {})
  spyOn(debug, 'logBridgeSkip').mockImplementation(() => {})
  spyOn(enabled, 'isBridgeEnabledBlocking').mockResolvedValue(true)
  const accessToken = spyOn(bridgeConfig, 'getBridgeAccessToken').mockReturnValue('fixture')
  const override = spyOn(bridgeConfig, 'getBridgeTokenOverride').mockReturnValue('fixture')
  spyOn(bridgeConfig, 'getBridgeBaseUrl').mockReturnValue('https://bridge.invalid')
  spyOn(policy, 'waitForPolicyLimitsToLoad').mockResolvedValue(undefined)
  spyOn(policy, 'isPolicyAllowed').mockReturnValue(true)
  spyOn(growthbook, 'getFeatureValue_CACHED_WITH_REFRESH').mockReturnValue(20)
  const org = spyOn(oauth, 'getOrganizationUUID').mockResolvedValue('org')
  spyOn(git, 'getBranch').mockResolvedValue('main')
  spyOn(git, 'getRemoteUrl').mockResolvedValue(null)

  const handle = {
    bridgeSessionId: 'session_fixture',
    environmentId: 'env',
    sessionIngressUrl: 'https://bridge.invalid',
    writeMessages: mock(),
    writeSdkMessages: mock(),
    sendControlRequest: mock(),
    sendControlResponse: mock(),
    sendControlCancelRequest: mock(),
    sendResult: mock(),
    teardown: mock(async () => {}),
    getSSESequenceNum: () => 0,
  } satisfies environment.BridgeCoreHandle
  const useV2 = spyOn(enabled, 'isEnvLessBridgeEnabled').mockReturnValue(true)
  const checkV1 = spyOn(enabled, 'checkBridgeMinVersion').mockReturnValue(null)
  const checkV2 = spyOn(envLess, 'checkEnvLessBridgeMinVersion').mockResolvedValue(null)
  const register = spyOn(environment, 'initBridgeCore').mockResolvedValue(handle)
  const directHandle = { ...handle, bridgeSessionId: 'cse_fixture', environmentId: '' }
  const connect = spyOn(direct, 'initEnvLessBridgeCore').mockResolvedValue(directHandle)
  return { accessToken, override, org, handle, directHandle, useV2, checkV1, checkV2, register, connect }
}

test('a perpetual REPL keeps the environment, flush history and cancellation signal even with v2 available', async () => {
  const { handle, register, useV2, checkV1, checkV2, connect } = offlineBridge()
  const create = spyOn(sessions, 'createBridgeSession').mockImplementation(({ signal }) =>
    new Promise(resolve => signal.addEventListener('abort', () => resolve(null), { once: true })),
  )
  const previouslyFlushedUUIDs = new Set(['previous'])
  const result = await initReplBridge({
    initialName: 'REPL', kairosEnabled: true, perpetual: true, previouslyFlushedUUIDs,
  })
  expect(result).toBe(handle)
  expect(useV2).not.toHaveBeenCalled()
  expect(checkV1).toHaveBeenCalledTimes(1)
  expect(checkV2).not.toHaveBeenCalled()
  expect(connect).not.toHaveBeenCalled()
  const [params] = register.mock.calls[0]!
  expect(params).toMatchObject({
    title: 'REPL', perpetual: true,
    workerType: feature('KAIROS') ? 'claude_code_assistant' : 'claude_code',
  })
  expect(params.previouslyFlushedUUIDs).toBe(previouslyFlushedUUIDs)

  const controller = new AbortController()
  const pending = params.createSession({
    environmentId: 'env', title: params.title, branch: 'main', gitRepoUrl: null,
    signal: controller.signal,
  })
  controller.abort()
  expect(create.mock.calls[0]![0].signal).toBe(controller.signal)
  expect(await pending).toBeNull()
})

test('the SDK assistant label follows the verified option independently of persistent session reuse', async () => {
  const { register, useV2 } = offlineBridge()
  useV2.mockReturnValue(false)
  await initReplBridge({ initialName: 'SDK', kairosEnabled: true })
  await initReplBridge({ initialName: 'REPL', kairosEnabled: false, perpetual: false })
  await initReplBridge({ initialName: 'legacy' })
  expect(register.mock.calls.map(([params]) => [params.workerType, params.perpetual])).toEqual([
    [feature('KAIROS') ? 'claude_code_assistant' : 'claude_code', undefined],
    ['claude_code', false],
    ['claude_code', undefined],
  ])
})

test('a fresh v2 session receives history without reusing the previous UUID filter', async () => {
  const { checkV1, checkV2, connect, register, directHandle } = offlineBridge()
  const message = createUserMessage({ content: 'resume', uuid: 'previous' })
  const result = await initReplBridge({
    initialName: 'mirror', kairosEnabled: true, outboundOnly: true, tags: ['ccr-mirror'],
    initialMessages: [message], previouslyFlushedUUIDs: new Set([message.uuid]),
  })
  expect(result).toBe(directHandle)
  expect(checkV2).toHaveBeenCalledTimes(1)
  expect(checkV1).not.toHaveBeenCalled()
  expect(register).not.toHaveBeenCalled()
  const [params] = connect.mock.calls[0]!
  expect(params).toMatchObject({
    title: 'mirror', orgUUID: 'org', initialHistoryCap: 20,
    initialMessages: [message], outboundOnly: true, tags: ['ccr-mirror'],
  })
  expect(params).not.toHaveProperty('previouslyFlushedUUIDs')
})

test.each(['v1', 'v2'])('an outdated client fails at the %s version floor without switching transports', async version => {
  const { checkV1, checkV2, register, connect } = offlineBridge()
  const perpetual = version === 'v1'
  if (perpetual) checkV1.mockReturnValue('v1 too old')
  else checkV2.mockResolvedValue('v2 too old')
  const onStateChange = mock()
  expect(await initReplBridge({ initialName: 'REPL', perpetual, onStateChange })).toBeNull()
  expect(onStateChange.mock.calls).toEqual([['failed', 'run `claude update` to upgrade']])
  expect(register).not.toHaveBeenCalled()
  expect(connect).not.toHaveBeenCalled()
})

test('a failed OAuth refresh stops before transport selection and backs off only for that expired grant', async () => {
  const { accessToken, override, org, connect, register } = offlineBridge()
  override.mockReturnValue(undefined)
  const expired = {
    accessToken: 'fixture', refreshToken: 'fixture', expiresAt: 1,
    scopes: [], subscriptionType: null, rateLimitTier: null,
  }
  const tokens = spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue(expired)
  accessToken.mockImplementation(() => tokens()?.accessToken)
  const refresh = spyOn(auth, 'checkAndRefreshOAuthTokenIfNeeded').mockResolvedValue(false)
  let saved: config.GlobalConfig = {
    ...config.DEFAULT_GLOBAL_CONFIG, bridgeOauthDeadExpiresAt: 1, bridgeOauthDeadFailCount: 2,
  }
  spyOn(config, 'getGlobalConfig').mockImplementation(() => saved)
  spyOn(config, 'saveGlobalConfig').mockImplementation(update => {
    saved = update(saved)
  })
  const onStateChange = mock()
  const options = { initialName: 'REPL', onStateChange }
  expect(await initReplBridge(options)).toBeNull()
  expect(saved.bridgeOauthDeadFailCount).toBe(3)
  expect(await initReplBridge(options)).toBeNull()
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(onStateChange.mock.calls).toEqual([['failed', '/login']])
  expect(org).not.toHaveBeenCalled()
  expect(register).not.toHaveBeenCalled()
  expect(connect).not.toHaveBeenCalled()

  tokens.mockReturnValue({ ...expired, accessToken: 'renewed', expiresAt: null })
  await initReplBridge(options)
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(connect).toHaveBeenCalledTimes(1)
  expect(connect.mock.calls[0]![0].getAccessToken()).toBe('renewed')
})

import { DefaultIdentityProviderConfig, NoAuthSigner } from '@smithy/core'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSandboxedTestEnvironment } from '../../../scripts/pr/test-environment.js'
import { getAnthropicClient } from '../../services/api/client.js'
import * as auth from '../auth.js'
import * as log from '../log.js'
import * as proxy from '../proxy.js'
import {
  applyBedrockRegionPrefix,
  createBedrockRuntimeClient,
  getBedrockInferenceProfiles,
  getInferenceProfileBackingModel,
  isFoundationModel,
} from './bedrock.js'

const anthropic = mock(function (options: unknown) {
  return { options }
})
mock.module('@anthropic-ai/bedrock-sdk', () => ({ AnthropicBedrock: anthropic }))

class ListInferenceProfilesCommand {
  constructor(readonly input: unknown) {}
}
class GetInferenceProfileCommand {
  constructor(readonly input: unknown) {}
}
type ProfileCommand = ListInferenceProfilesCommand | GetInferenceProfileCommand
const send = mock<(command: ProfileCommand) => Promise<unknown>>()
const destroy = mock<() => void>()
const control = mock(function (options: unknown) {
  return { options, send, destroy }
})
const loadControl = mock(() => ({
  BedrockClient: control,
  ListInferenceProfilesCommand,
  GetInferenceProfileCommand,
}))
mock.module('@aws-sdk/client-bedrock', loadControl)

beforeEach(() => {
  control.mockClear()
  send.mockReset()
  destroy.mockClear()
})

afterEach(() => {
  getBedrockInferenceProfiles.cache.clear?.()
  getInferenceProfileBackingModel.cache.clear?.()
})

const cached = { accessKeyId: 'exported', secretAccessKey: 'secret', sessionToken: 'session' }
const defaults = { accessKeyId: 'proxy', secretAccessKey: 'default' }
const endpoint = 'http://127.0.0.1:4099'
const proxyUrl = 'http://127.0.0.1:4088'

describe('Bedrock control plane', () => {
  const profile = 'us.anthropic.fixture'
  const failure = new Error('control plane unavailable')

  test.each(['success', 'empty', 'failure'])('releases the list client after %s', async outcome => {
    using refresh = spyOn(auth, 'refreshAndGetAwsCredentials').mockResolvedValue(null)
    using awsProxy = spyOn(proxy, 'getAWSClientProxyConfig').mockResolvedValue({})
    using errors = spyOn(log, 'logError').mockImplementation(() => {})
    if (outcome === 'empty') {
      send.mockResolvedValueOnce({})
    } else {
      send.mockResolvedValueOnce({
        inferenceProfileSummaries: [{ inferenceProfileId: 'other.model' }],
        nextToken: 'page-two',
      })
      send.mockImplementationOnce(async () => {
        await Promise.resolve()
        expect(destroy).not.toHaveBeenCalled()
        if (outcome === 'failure') throw failure
        return { inferenceProfileSummaries: [{ inferenceProfileId: profile }] }
      })
    }

    if (outcome === 'failure') {
      await expect(getBedrockInferenceProfiles()).rejects.toBe(failure)
      expect(errors).toHaveBeenCalledWith(failure)
    } else {
      expect(await getBedrockInferenceProfiles()).toEqual(outcome === 'empty' ? [] : [profile])
    }
    expect(control).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(outcome === 'empty' ? 1 : 2)
    expect(send).toHaveBeenNthCalledWith(1, new ListInferenceProfilesCommand({
      typeEquals: 'SYSTEM_DEFINED',
    }))
    if (outcome !== 'empty') {
      expect(send).toHaveBeenNthCalledWith(2, new ListInferenceProfilesCommand({
        typeEquals: 'SYSTEM_DEFINED', nextToken: 'page-two',
      }))
    }
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  test.each([
    {
      name: 'success',
      response: { models: [{ modelArn: 'arn:aws:bedrock:us-west-2::foundation-model/anthropic.fixture' }] },
      expected: 'anthropic.fixture',
    },
    { name: 'no models', response: { models: [] }, expected: null },
    { name: 'missing ARN', response: { models: [{}] }, expected: null },
    { name: 'failure', response: failure, expected: null },
  ])('releases the profile client after $name', async ({ response, expected }) => {
    using refresh = spyOn(auth, 'refreshAndGetAwsCredentials').mockResolvedValue(null)
    using awsProxy = spyOn(proxy, 'getAWSClientProxyConfig').mockResolvedValue({})
    using errors = spyOn(log, 'logError').mockImplementation(() => {})
    send.mockImplementationOnce(async () => {
      await Promise.resolve()
      expect(destroy).not.toHaveBeenCalled()
      if (response instanceof Error) throw response
      return response
    })

    expect(await getInferenceProfileBackingModel(profile)).toBe(expected)
    expect(control).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetInferenceProfileCommand)
    expect(send.mock.calls[0]?.[0].input).toEqual({ inferenceProfileIdentifier: profile })
    if (response instanceof Error) expect(errors).toHaveBeenCalledWith(response)
    else expect(errors).not.toHaveBeenCalled()
    expect(destroy).toHaveBeenCalledTimes(1)
    expect(loadControl).toHaveBeenCalledTimes(1)
  })
})

test('Bedrock distinguishes foundation resources from profiles without rewriting foundation ARNs', () => {
  const id = 'anthropic.claude-sonnet-4-5-20250929-v1:0'
  expect(isFoundationModel(id)).toBe(true)
  expect(applyBedrockRegionPrefix(id, 'eu')).toBe(`eu.${id}`)
  for (const arn of [
    `arn:aws:bedrock:us-east-1::foundation-model/${id}`,
    `arn:aws-us-gov:bedrock:us-gov-west-1::foundation-model/${id}`,
  ]) {
    expect(isFoundationModel(arn)).toBe(true)
    expect(applyBedrockRegionPrefix(arn, 'eu')).toBe(arn)
  }
  for (const profile of [
    `us.${id}`,
    `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${id}`,
    `arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/${id}`,
    `arn:aws:other:us-east-1::foundation-model/${id}`,
    'arn:aws:bedrock:us-east-1::foundation-model/',
  ]) {
    expect(isFoundationModel(profile)).toBe(false)
  }
})

for (const { name, credentials, bearer, skip, refreshes } of [
  { name: 'exported credentials', credentials: cached, bearer: '', skip: false, refreshes: 3 },
  { name: 'proxy defaults', credentials: null, bearer: '', skip: false, refreshes: 3 },
  { name: 'Bearer', credentials: null, bearer: 'fixture', skip: false, refreshes: 0 },
  { name: 'skip', credentials: null, bearer: '', skip: true, refreshes: 0 },
  { name: 'skip with Bearer', credentials: null, bearer: 'fixture', skip: true, refreshes: 0 },
]) {
  test(`Bedrock constructors respect ${name}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'bedrock-'))
    const previous = { ...process.env }
    let requestHandler: NodeHttpHandler | undefined
    try {
      const env = createSandboxedTestEnvironment(dir, {
        CLAUDE_CODE_SIMPLE: '1',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_SKIP_BEDROCK_AUTH: String(skip),
        ...(bearer && { AWS_BEARER_TOKEN_BEDROCK: bearer }),
        AWS_EC2_METADATA_DISABLED: 'true',
        AWS_ACCESS_KEY_ID: defaults.accessKeyId,
        AWS_SECRET_ACCESS_KEY: defaults.secretAccessKey,
        AWS_REGION: 'us-west-2',
        ANTHROPIC_SMALL_FAST_MODEL: 'fixture-small',
        ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: 'us-east-2',
        ANTHROPIC_BEDROCK_BASE_URL: endpoint,
        ANTHROPIC_CUSTOM_HEADERS: 'X-Fixture: keep',
        ANTHROPIC_AUTH_TOKEN: 'base',
        HTTPS_PROXY: proxyUrl,
      })
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, env)
      using refresh = spyOn(auth, 'refreshAndGetAwsCredentials').mockResolvedValue(credentials)
      const proxyConfig = await proxy.getAWSClientProxyConfig()
      if (
        !('requestHandler' in proxyConfig) ||
        !(proxyConfig.requestHandler instanceof NodeHttpHandler) ||
        !('credentials' in proxyConfig) ||
        typeof proxyConfig.credentials !== 'function'
      ) {
        throw new Error('Expected an AWS proxy handler and default credential provider')
      }
      requestHandler = proxyConfig.requestHandler
      using awsProxy = spyOn(proxy, 'getAWSClientProxyConfig').mockResolvedValue(proxyConfig)
      anthropic.mockClear()
      send.mockResolvedValueOnce({ inferenceProfileSummaries: [{ inferenceProfileId: 'us.anthropic.fixture' }] })

      await getAnthropicClient({ maxRetries: 2, model: 'fixture-small' })
      expect(anthropic).toHaveBeenCalledTimes(1)
      expect(anthropic).toHaveBeenCalledWith({
        awsRegion: 'us-east-2',
        maxRetries: 2,
        timeout: 600000,
        dangerouslyAllowBrowser: true,
        fetch: expect.any(Function),
        fetchOptions: { proxy: proxyUrl },
        defaultHeaders: expect.objectContaining({
          'X-Fixture': 'keep',
          Authorization: bearer ? 'Bearer fixture' : 'Bearer base',
        }),
        ...((skip || bearer) && { skipAuth: true }),
        ...(credentials && { awsAccessKey: 'exported', awsSecretKey: 'secret', awsSessionToken: 'session' }),
      })

      expect(await getBedrockInferenceProfiles()).toEqual(['us.anthropic.fixture'])
      expect(send.mock.calls[0]?.[0]).toBeInstanceOf(ListInferenceProfilesCommand)
      expect(send.mock.calls[0]?.[0].input).toEqual({ typeEquals: 'SYSTEM_DEFINED' })
      expect(destroy).toHaveBeenCalledTimes(1)
      expect(control).toHaveBeenCalledTimes(1)
      expect(control).toHaveBeenCalledWith({
        region: 'us-west-2',
        endpoint,
        credentials: credentials ?? proxyConfig.credentials,
        requestHandler: skip ? expect.any(NodeHttpHandler) : requestHandler,
        ...(skip && {
          httpAuthSchemes: [{
            schemeId: 'smithy.api#noAuth',
            identityProvider: expect.any(Function),
            signer: expect.any(NoAuthSigner),
          }],
          httpAuthSchemeProvider: expect.any(Function),
        }),
      })

      const runtime = await createBedrockRuntimeClient()
      try {
        const { config } = runtime
        expect(await config.region()).toBe('us-west-2')
        expect(await config.endpoint?.()).toMatchObject({ hostname: '127.0.0.1', port: 4099 })
        expect(await config.credentials()).toMatchObject(credentials ?? defaults)
        if (skip) {
          expect(config.requestHandler).toBeInstanceOf(NodeHttpHandler)
          expect(config.requestHandler).not.toBe(requestHandler)
          expect(config.httpAuthSchemeProvider({})).toEqual([{ schemeId: 'smithy.api#noAuth' }])
        } else {
          expect(config.requestHandler).toBe(requestHandler)
          const schemes = config.httpAuthSchemeProvider({}).map(scheme => scheme.schemeId)
          expect(schemes).toContain('aws.auth#sigv4')
          expect(schemes).toContain('smithy.api#httpBearerAuth')
          if (bearer) {
            const scheme = config.httpAuthSchemes.find(s => s.schemeId === 'smithy.api#httpBearerAuth')
            const identity = scheme?.identityProvider(new DefaultIdentityProviderConfig({}))
            expect(await identity?.()).toMatchObject({ token: bearer })
          }
        }
        expect(refresh).toHaveBeenCalledTimes(refreshes)
      } finally {
        runtime.destroy()
      }
    } finally {
      requestHandler?.destroy()
      for (const key of Object.keys(process.env)) delete process.env[key]
      Object.assign(process.env, previous)
      await rm(dir, { recursive: true, force: true })
    }
  })
}

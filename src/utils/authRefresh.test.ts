import { describe, expect, spyOn, test } from 'bun:test'
import { getModelStrings, resetModelStringsForTestingOnly, setModelStrings } from '../bootstrap/state.js'
import {
  clearAwsCredentialsCache,
  prefetchAwsCredentialsAndBedRockInfoIfSafe,
  refreshAndGetAwsCredentials,
  refreshAwsAuth,
  refreshGcpAuth,
} from './auth.js'
import * as aws from './aws.js'
import * as bedrock from './model/bedrock.js'
import * as settings from './settings/settings.js'

test.each([
  { bearer: 'fixture-token', skip: '0', available: false, checks: 0 },
  { bearer: '', skip: '1', available: false, checks: 0 },
  { bearer: '', skip: '0', available: true, checks: 2 },
  { bearer: '', skip: '0', available: false, checks: 0 },
])('Bedrock startup performs $checks STS checks with skip=$skip, bearer=$bearer, available=$available', async ({ bearer, skip, available, checks }) => {
  const env = {
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_SKIP_BEDROCK_AUTH: skip,
    AWS_BEARER_TOKEN_BEDROCK: bearer,
  }
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]))
  const models = getModelStrings()
  const commands = { awsAuthRefresh: 'echo refresh', awsCredentialExport: 'echo export' }
  using merged = spyOn(settings, 'getSettings_DEPRECATED').mockReturnValue(commands)
  using source = spyOn(settings, 'getSettingsForSource').mockReturnValue(null)
  using profiles = spyOn(bedrock, 'getBedrockInferenceProfiles').mockResolvedValue([])
  using load = spyOn(aws, 'loadStsClient')
  if (available) {
    load.mockResolvedValue({
      get default() { return this },
      get STSClient(): never { throw new Error('Preflight must only load the SDK') },
      get GetCallerIdentityCommand(): never { throw new Error('Preflight must only load the SDK') },
    })
  } else {
    load.mockRejectedValue(new Error('fixture: STS unavailable'))
  }
  using sts = spyOn(aws, 'checkStsCallerIdentity').mockResolvedValue(undefined)
  try {
    Object.assign(process.env, env)
    clearAwsCredentialsCache()
    resetModelStringsForTestingOnly()
    await prefetchAwsCredentialsAndBedRockInfoIfSafe()
    expect(sts).toHaveBeenCalledTimes(checks)
    expect(load).toHaveBeenCalledTimes(skip === '1' || bearer ? 0 : 1)
    // A failed speculative import must not prime the explicit credential cache.
    if (!available && !bearer && skip !== '1') {
      await refreshAndGetAwsCredentials()
      expect(sts).toHaveBeenCalledTimes(2)
    }
  } finally {
    clearAwsCredentialsCache()
    if (models) setModelStrings(models)
    else resetModelStringsForTestingOnly()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

// The refresh commands are user-configured shell snippets; run harmless ones
// through the real exec path so success and failure both resolve.
describe.skipIf(process.platform === 'win32')('cloud auth refresh commands', () => {
  test('AWS refresh resolves true when the command succeeds', async () => {
    await expect(refreshAwsAuth('echo aws-signed-in')).resolves.toBe(true)
  })

  test('AWS refresh resolves false when the command fails', async () => {
    await expect(refreshAwsAuth('echo aws-denied >&2; exit 3')).resolves.toBe(false)
  })

  test('GCP refresh resolves true when the command succeeds', async () => {
    await expect(refreshGcpAuth('echo gcp-signed-in')).resolves.toBe(true)
  })

  test('GCP refresh resolves false when the command fails', async () => {
    await expect(refreshGcpAuth('exit 4')).resolves.toBe(false)
  })
})

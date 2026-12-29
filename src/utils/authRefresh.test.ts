import { describe, expect, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import { getModelStrings, resetModelStringsForTestingOnly, setModelStrings } from '../bootstrap/state.js'
import {
  clearAwsCredentialsCache,
  prefetchAwsCredentialsAndBedRockInfoIfSafe,
  refreshAwsAuth,
  refreshGcpAuth,
} from './auth.js'
import * as aws from './aws.js'
import * as bedrock from './model/bedrock.js'
import * as settings from './settings/settings.js'

test.each([
  { bearer: 'fixture-token', skip: '0', checks: 0 },
  { bearer: '', skip: '1', checks: 0 },
  { bearer: '', skip: '0', checks: 2 },
])('Bedrock startup performs $checks STS checks with skip=$skip and bearer=$bearer', async ({ bearer, skip, checks }) => {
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
  using sts = spyOn(aws, 'checkStsCallerIdentity').mockResolvedValue(undefined)
  try {
    Object.assign(process.env, env)
    clearAwsCredentialsCache()
    resetModelStringsForTestingOnly()
    prefetchAwsCredentialsAndBedRockInfoIfSafe()
    // The export check runs after the async refresh check.
    await setImmediate()
    expect(sts).toHaveBeenCalledTimes(checks)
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

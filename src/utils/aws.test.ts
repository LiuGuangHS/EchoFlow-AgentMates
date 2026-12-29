import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { expect, mock, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkStsCallerIdentity,
  clearAwsIniCache,
  isAwsCredentialsProviderError,
  isValidAwsStsOutput,
  loadStsClient,
} from './aws.js'

class GetCallerIdentityCommand {
  constructor(readonly input: unknown) {}
}

test.each(['success', 'failure'])('STS releases its client after caller identity %s', async outcome => {
  const failure = new Error('STS unavailable')
  const events: string[] = []
  const STSClient = mock(function () {
    return {
      async send(command: GetCallerIdentityCommand) {
        expect(command).toBeInstanceOf(GetCallerIdentityCommand)
        expect(command.input).toEqual({})
        await Promise.resolve()
        events.push('settled')
        if (outcome === 'failure') throw failure
        return { Account: '123456789012' }
      },
      destroy() {
        events.push('destroyed')
      },
    }
  })
  mock.module('@aws-sdk/client-sts', () => ({ STSClient, GetCallerIdentityCommand }))

  if (outcome === 'failure') {
    await expect(checkStsCallerIdentity()).rejects.toBe(failure)
  } else {
    expect(await checkStsCallerIdentity()).toBeUndefined()
  }
  expect(STSClient).toHaveBeenCalledTimes(1)
  expect(events).toEqual(['settled', 'destroyed'])
})

test('STS preflight only loads the SDK', async () => {
  const STSClient = mock(function () {
    throw new Error('Unexpected STS client construction')
  })
  mock.module('@aws-sdk/client-sts', () => ({ STSClient, GetCallerIdentityCommand }))
  expect(await loadStsClient()).toMatchObject({ STSClient, GetCallerIdentityCommand })
  expect(STSClient).not.toHaveBeenCalled()
})

test('the provider boundary discriminates credential errors and validates exported STS fields', () => {
  expect(isAwsCredentialsProviderError({ name: 'CredentialsProviderError' })).toBe(true)
  expect(isAwsCredentialsProviderError(new Error('CredentialsProviderError'))).toBe(false)
  expect(isAwsCredentialsProviderError(null)).toBe(false)
  const Credentials = { AccessKeyId: 'test', SecretAccessKey: 'fake', SessionToken: 'temporary' }
  expect(isValidAwsStsOutput({ Credentials })).toBe(true)
  expect(isValidAwsStsOutput({ Credentials: { ...Credentials, Expiration: '2026-01-01T00:00:00Z' } })).toBe(true)
  expect(isValidAwsStsOutput({ Credentials: { ...Credentials, SessionToken: '' } })).toBe(false)
  expect(isValidAwsStsOutput({ Credentials: { ...Credentials, Expiration: false } })).toBe(false)
  expect(isValidAwsStsOutput({ Credentials: null })).toBe(false)
  expect(isValidAwsStsOutput({})).toBe(false)
})

test('a new Bedrock client sees both INI files after an external refresh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aws-ini-'))
  const credentials = join(dir, 'credentials')
  const config = join(dir, 'config')
  const overrides = {
    AWS_SHARED_CREDENTIALS_FILE: credentials,
    AWS_CONFIG_FILE: config,
    AWS_EC2_METADATA_DISABLED: 'true',
  }
  const previous = new Map([...Object.keys(overrides), 'AWS_REGION'].map(key => [key, process.env[key]]))
  async function update(value: string, region: string) {
    await writeFile(credentials, `[fixture]\naws_access_key_id = ${value}\naws_secret_access_key = fake\n`)
    await writeFile(config, `[profile fixture]\nregion = ${region}\n`)
  }
  async function read() {
    const client = new BedrockRuntimeClient({ profile: 'fixture' })
    try {
      const identity = await client.config.credentials()
      return [identity.accessKeyId, await client.config.region()]
    } finally {
      client.destroy()
    }
  }
  try {
    delete process.env.AWS_REGION
    Object.assign(process.env, overrides)
    await update('test-before', 'us-west-1')
    expect(await read()).toEqual(['test-before', 'us-west-1'])
    await update('test-after', 'us-west-2')
    expect(await read()).toEqual(['test-before', 'us-west-1'])
    await clearAwsIniCache()
    expect(await read()).toEqual(['test-after', 'us-west-2'])
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(dir, { recursive: true, force: true })
  }
})

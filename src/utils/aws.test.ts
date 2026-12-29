import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime'
import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearAwsIniCache, isAwsCredentialsProviderError, isValidAwsStsOutput } from './aws.js'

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

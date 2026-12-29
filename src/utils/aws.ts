import { logForDebugging } from './debug.js'

/** AWS short-term credentials format. */
export type AwsCredentials = {
  AccessKeyId: string
  SecretAccessKey: string
  SessionToken: string
  Expiration?: string
}

/** Output from `aws sts get-session-token` or `aws sts assume-role`. */
export type AwsStsOutput = {
  Credentials: AwsCredentials
}

export function isAwsCredentialsProviderError(err: unknown) {
  return typeof err === 'object' && err !== null && 'name' in err &&
    err.name === 'CredentialsProviderError'
}

/** Typeguard to validate AWS STS assume-role output */
export function isValidAwsStsOutput(obj: unknown): obj is AwsStsOutput {
  if (!obj || typeof obj !== 'object' || !('Credentials' in obj)) {
    return false
  }

  const credentials = obj.Credentials
  return (
    credentials !== null &&
    typeof credentials === 'object' &&
    'AccessKeyId' in credentials && typeof credentials.AccessKeyId === 'string' && credentials.AccessKeyId.length > 0 &&
    'SecretAccessKey' in credentials && typeof credentials.SecretAccessKey === 'string' && credentials.SecretAccessKey.length > 0 &&
    'SessionToken' in credentials && typeof credentials.SessionToken === 'string' && credentials.SessionToken.length > 0 &&
    (!('Expiration' in credentials) || credentials.Expiration === undefined || typeof credentials.Expiration === 'string')
  )
}

export function loadStsClient() {
  return import('@aws-sdk/client-sts')
}

/** Throws if STS caller identity cannot be retrieved. */
export async function checkStsCallerIdentity(): Promise<void> {
  const { STSClient, GetCallerIdentityCommand } = await loadStsClient()
  const client = new STSClient()
  try {
    await client.send(new GetCallerIdentityCommand({}))
  } finally {
    client.destroy()
  }
}

/**
 * Reload the shared AWS config and credentials after a refresh or export.
 */
export async function clearAwsIniCache(): Promise<void> {
  try {
    logForDebugging('Reloading AWS configuration files')
    // Refresh the same file cache Bedrock reads, without resolving a profile
    // a second time (which could execute credential_process or assume a role).
    const { loadSharedConfigFiles } = await import('@smithy/shared-ini-file-loader')
    await loadSharedConfigFiles({ ignoreCache: true })
  } catch {
    logForDebugging('Failed to refresh AWS configuration files')
  }
}

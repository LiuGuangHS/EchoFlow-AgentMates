import type { LocalConnection, LocalRuntime } from '../../modules/echoflow-local-runtime/contract'
import { phoneProjectDirectory } from '../../../src/shared/phoneWorkspace'
import type { ApiClient } from './client'
import type { Host } from './types'

// Paired IDs cannot contain '@'. This host is constructed only from a native receipt.
export const phoneId = '@phone'
export type PhoneRuntime = LocalConnection & { host: Host }

export async function openPhone(
  runtime: LocalRuntime,
  createClient: (host: Host, credential: string, instanceId: string) => ApiClient
): Promise<PhoneRuntime> {
  const { startupCleanupId, ...connection } = await runtime.start()
  const { instanceId, credential, port } = connection
  try {
    const host: Host = { id: phoneId, name: '此手机', url: 'http://127.0.0.1:' + port, auth: 'lan' }
    const client = createClient(host, credential, instanceId)
    await client.verify()
    return { ...connection, host }
  } catch (error) {
    const cleanupId = startupCleanupId === undefined ? instanceId : startupCleanupId
    if (cleanupId) await runtime.stop(cleanupId)
    throw error
  }
}

export function projectDirectory(root: string, name: string) {
  const directory = phoneProjectDirectory(root, name)
  if (directory === null)
    throw new Error('项目名限 64 个字符，不能以点开头或包含路径分隔符。')
  return directory
}

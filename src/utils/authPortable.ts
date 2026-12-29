import { execa } from 'execa'
import {
  getMacOsKeychainStorageServiceName,
  getUsername,
} from './secureStorage/macOsKeychainHelpers.js'

/** Only a missing entry permits the existing plaintext config fallback. */
export async function readApiKeyFromMacOSKeychain(): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  const result = await execa('security', [
    'find-generic-password', '-a', getUsername(), '-s', getMacOsKeychainStorageServiceName(), '-w',
  ], { reject: false })
  if (result.exitCode === 44) return null
  if (result.exitCode !== 0) throw new Error('Could not read the macOS keychain.')
  return result.stdout
}

export async function replaceApiKeyInMacOSKeychain(
  apiKey: string | null,
  assertCurrent?: (previous: string | null) => void,
  canRestore?: () => boolean,
): Promise<(() => Promise<void>) | undefined> {
  if (process.platform !== 'darwin') return undefined
  const username = getUsername()
  const service = getMacOsKeychainStorageServiceName()
  const quote = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
  const command = (value: string) => {
    const hex = Buffer.from(value).toString('hex')
    const input = `add-generic-password -U -a ${quote(username)} -s ${quote(service)} -X "${hex}"`
    // security -i reads one line with a 4096-byte buffer. Keep the key off argv.
    if (/[\r\n]/.test(input) || Buffer.byteLength(input) + 1 > 4032) {
      throw new Error('Cannot safely update the macOS keychain.')
    }
    return input + '\n'
  }
  const write = async (input: string) => {
    const result = await execa('security', ['-i'], { input, reject: false })
    return result.exitCode === 0
  }

  const replacement = apiKey === null ? null : command(apiKey)
  const previous = await readApiKeyFromMacOSKeychain()
  assertCurrent?.(previous)
  if (previous === null && replacement === null) return undefined
  const previousCommand = previous === null ? null : command(previous)
  const restore = async () => {
    if (previous === apiKey || (await readApiKeyFromMacOSKeychain()) !== apiKey) return
    if (canRestore && !canRestore()) return
    if (previousCommand === null) {
      await maybeRemoveApiKeyFromMacOSKeychainThrows()
    } else if (!(await write(previousCommand))) {
      throw new Error('Could not restore the previous macOS keychain entry.')
    }
    if ((await readApiKeyFromMacOSKeychain()) !== previous) {
      throw new Error('Could not verify the previous macOS keychain entry.')
    }
  }
  try {
    if (replacement === null) {
      await maybeRemoveApiKeyFromMacOSKeychainThrows()
      if ((await readApiKeyFromMacOSKeychain()) !== null) {
        throw new Error('Could not remove the previous macOS keychain entry.')
      }
      return restore
    }
    const updated = await write(replacement)
    const visible = await readApiKeyFromMacOSKeychain()
    if (updated && visible === apiKey) return restore
    if (previous === null && visible === null) return undefined
    throw new Error('Could not save the API key to the macOS keychain.')
  } catch (error) {
    await restore()
    throw error
  }
}

export async function maybeRemoveApiKeyFromMacOSKeychainThrows(): Promise<void> {
  if (process.platform === 'darwin') {
    const storageServiceName = getMacOsKeychainStorageServiceName()
    const result = await execa('security', [
      'delete-generic-password', '-a', getUsername(), '-s', storageServiceName,
    ], { reject: false })
    if (result.exitCode !== 0) {
      throw new Error('Failed to delete keychain entry')
    }
  }
}

export function normalizeApiKeyForConfig(apiKey: string): string {
  return apiKey.slice(-20)
}

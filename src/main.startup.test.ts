import '../preload.ts'
import { expect, spyOn, test } from 'bun:test'
import { PRODUCT_NAME } from './utils/productIdentity.generated.js'
import * as keychain from './utils/secureStorage/keychainPrefetch.js'
import * as settings from './utils/settings/mdm/rawRead.js'

test('standalone help returns before the interactive CLI takes over', async () => {
  const previous = process.argv
  const keys = spyOn(keychain, 'startKeychainPrefetch').mockImplementation(() => {})
  const policies = spyOn(settings, 'startMdmRawRead').mockImplementation(() => {})
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('Unexpected CLI exit') })
  let output = ''
  const write = spyOn(process.stdout, 'write').mockImplementation(chunk => {
    output += String(chunk)
    return true
  })
  try {
    process.argv = [process.execPath, 'agentmates', 'standalone', '--help']
    const { main } = await import('./main.js')
    await main()
    expect(output).toContain('agentmates standalone start')
    expect(output).toContain('grant-extensions')
    expect(exit).not.toHaveBeenCalled()
  } finally {
    process.argv = previous
    write.mockRestore()
    exit.mockRestore()
    policies.mockRestore()
    keys.mockRestore()
  }
})

test('setup explains the Node version requirement before starting a session', async () => {
  const { setup } = await import('./setup.js')
  const version = Object.getOwnPropertyDescriptor(process, 'version')!
  const error = spyOn(console, 'error').mockImplementation(() => {})
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('Unsupported Node') })
  try {
    Object.defineProperty(process, 'version', { configurable: true, value: 'v16.20.2' })
    await expect(setup(process.cwd(), 'default', false, false, undefined, false)).rejects.toThrow('Unsupported Node')
    expect(exit).toHaveBeenCalledWith(1)
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`${PRODUCT_NAME} requires Node.js version 18 or higher`))
  } finally {
    Object.defineProperty(process, 'version', version)
    exit.mockRestore()
    error.mockRestore()
  }
})

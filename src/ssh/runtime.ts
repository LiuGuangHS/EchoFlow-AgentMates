import type { SSHSessionHandle } from '../hooks/useSSHSession.js'
import * as sessions from './createSSHSession.js'
import * as managers from './SSHSessionManager.js'

export type SSHOptions = {
  cwd: string | undefined
  permissionMode: string | undefined
  dangerouslySkipPermissions: boolean
}

type SSHFactories = {
  createLocalSSHSession(options: SSHOptions): SSHSessionHandle
  createSSHSession(
    options: SSHOptions & { host: string; localVersion: string; extraCliArgs: string[] },
    progress: { onProgress?(message: string): void },
  ): Promise<SSHSessionHandle>
}

// Both factories hand the REPL a session backed by the optional manager.
function bindSSH(source: SSHFactories | { __stubMissing: true }, manager: object) {
  if ('__stubMissing' in source || '__stubMissing' in manager) return null
  if (!('SSHSessionManager' in manager) || typeof manager.SSHSessionManager !== 'function') return null
  return source
}

export const sshRuntime = bindSSH(sessions, managers)

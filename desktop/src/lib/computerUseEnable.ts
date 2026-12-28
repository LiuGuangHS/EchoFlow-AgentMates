import type { ComputerUseStatus } from '@/api/computerUse'

export { COMPUTER_USE_ENABLE_REQUEST } from '../../../src/shared/computerUse'

/** The native macOS engine still needs the OS permission card after consent. */
export function needsComputerUsePermissionCard(status: ComputerUseStatus | null | undefined): boolean {
  return status?.platform === 'darwin' && status.engine === 'macos-native'
    && (status.permissions.accessibility === false || status.permissions.screenRecording === false)
}

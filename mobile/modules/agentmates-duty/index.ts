import { requireOptionalNativeModule } from 'expo'

export type DutyStatus = {
  /** The foreground service is running. */
  running: boolean
  /** At least one computer answered the service's last pull. */
  connected: boolean
  /** The system will not suspend the service's network in Doze. */
  batteryOptimizationIgnored: boolean
}

type AgentMatesDutyModule = {
  pendingAddresses?(): Record<string, string>
  confirmAddress?(hostId: string, proof: string): void
  retireAddress?(hostId: string, origin: string, proof: string, credential: string): void
  reconcileAddress?(hostId: string, currentOrigin: string, proof: string, credential: string): void
  addListener?(event: 'onAddressChange', listener: () => void): { remove(): void }
  /** Older bridges return void. False means the binding was saved but starting duty failed. */
  setHost(json: string): boolean | void
  /** The service stops when its last computer is removed. */
  removeHost(hostId: string): void
  /** JSON array of host IDs to keep; every other computer is removed. */
  retainHosts(json: string): void
  setAppActive(active: boolean): void
  status(): DutyStatus
  requestIgnoreBatteryOptimizations(): void
}

/** Android only; `null` elsewhere. */
export default requireOptionalNativeModule<AgentMatesDutyModule>('AgentMatesDuty')

import { requireOptionalNativeModule } from 'expo'
import type { LocalRuntime } from './contract'

export type { LocalConnection, LocalRuntime } from './contract'

export const localRuntime = requireOptionalNativeModule<LocalRuntime>('EchoFlowLocalRuntime')

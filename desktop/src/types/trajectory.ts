import type { TraceCallsNear as TraceWindow } from '../../../src/shared/trajectory'
import type { TraceCallRecord } from './trace'

export type * from '../../../src/shared/trajectory'
export type TraceCallsNear = TraceWindow<TraceCallRecord>

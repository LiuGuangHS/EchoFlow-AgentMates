import { readSamples as readSherpaSamples, WavError as SherpaWavError } from '../sherpa/wav.js'

export class WavError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WavError'
  }
}

export function readSamples(bytes: Uint8Array): Float32Array {
  try {
    return readSherpaSamples(bytes)
  } catch (error) {
    // Old callers identify malformed input by this module's WavError.
    if (error instanceof SherpaWavError) throw new WavError(error.message)
    throw error
  }
}

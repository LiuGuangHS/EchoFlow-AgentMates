export const SAMPLE_RATE = 16_000

/** Builds a canonical 44-byte-header PCM16 mono 16 kHz WAV of the given duration. */
export function makeWav(seconds: number, overrides: {
  channels?: number
  sampleRate?: number
  bits?: number
  format?: number
  dataLength?: number
  riff?: string
  wave?: string
} = {}): Uint8Array {
  const dataBytes = Math.round(seconds * SAMPLE_RATE) * 2
  const bytes = new Uint8Array(44 + dataBytes)
  const view = new DataView(bytes.buffer)
  const text = (offset: number, value: string) => {
    for (let index = 0; index < 4; index += 1) bytes[offset + index] = value.charCodeAt(index)
  }
  text(0, overrides.riff ?? 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  text(8, overrides.wave ?? 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, overrides.format ?? 1, true)
  view.setUint16(22, overrides.channels ?? 1, true)
  view.setUint32(24, overrides.sampleRate ?? SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, overrides.bits ?? 16, true)
  text(36, 'data')
  view.setUint32(40, overrides.dataLength ?? dataBytes, true)
  return bytes
}

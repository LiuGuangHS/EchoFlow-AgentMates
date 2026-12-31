const elfMachines: Record<number, 'x64' | 'arm64'> = {
  0x3e: 'x64',
  0xb7: 'arm64',
}

export function parseElfArchitecture(bytes: Uint8Array): 'x64' | 'arm64' | null {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 20 || header.getUint32(0) !== 0x7f454c46) return null
  const machine = header.getUint16(18, bytes[5] !== 2)
  return elfMachines[machine] ?? null
}

export function matchesLinuxExecutable(bytes: Uint8Array, arch: 'x64' | 'arm64'): boolean {
  return bytes.length >= 64 && bytes[4] === 2 && bytes[5] === 1 && parseElfArchitecture(bytes) === arch
}

export function matchesMacExecutable(bytes: Uint8Array, arch: 'x64' | 'arm64'): boolean {
  if (bytes.length < 8) return false
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const cpu = arch === 'arm64' ? 0x0100000c : 0x01000007
  for (const littleEndian of [false, true]) {
    const magic = header.getUint32(0, littleEndian)
    if (magic === 0xfeedfacf) {
      return bytes.length >= 32 && header.getUint32(4, littleEndian) === cpu
    }
    // A universal binary lists each slice in a fat_arch or fat_arch_64 table.
    if (magic !== 0xcafebabe && magic !== 0xcafebabf) continue
    const stride = magic === 0xcafebabf ? 32 : 20
    const count = header.getUint32(4, littleEndian)
    if (8 + count * stride > bytes.length) return false
    for (let i = 0; i < count; i++) {
      if (header.getUint32(8 + i * stride, littleEndian) === cpu) return true
    }
  }
  return false
}

// The PE signature and 20-byte COFF header precede the optional header.
export function windowsPeHeader(executable: Uint8Array): DataView {
  const view = new DataView(executable.buffer, executable.byteOffset, executable.byteLength)
  if (executable.byteLength < 0x40 || view.getUint16(0, true) !== 0x5a4d) {
    throw new Error('Not a PE executable: missing MZ header')
  }
  const offset = view.getUint32(0x3c, true)
  if (offset + 24 + 70 > executable.byteLength || view.getUint32(offset, true) !== 0x00004550) {
    throw new Error('Not a PE executable: missing PE header')
  }
  return new DataView(executable.buffer, executable.byteOffset + offset, executable.byteLength - offset)
}

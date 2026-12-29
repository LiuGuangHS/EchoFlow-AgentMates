import { describe, expect, test } from 'bun:test'
import { decodeChunk, encodeChunk } from './relay.js'

describe('upstream proxy chunk framing', () => {
  test('round trips empty, multi-byte length and maximum outbound chunks', () => {
    for (const length of [0, 1, 127, 128, 16_383, 16_384, 512 * 1024]) {
      const data = new Uint8Array(length).fill(0xa5)
      expect(decodeChunk(encodeChunk(data))).toEqual(data)
    }
    expect(decodeChunk(new Uint8Array())).toEqual(new Uint8Array())
  })

  test('copies only the requested view into a WebSocket-compatible buffer', () => {
    const data = new Uint8Array(new SharedArrayBuffer(4))
    data.set([1, 2, 3, 4])
    const frame = encodeChunk(data.subarray(1, 3))
    data.fill(0)
    expect(frame.buffer).toBeInstanceOf(ArrayBuffer)
    expect(frame).toEqual(Uint8Array.of(0x0a, 2, 2, 3))
  })

  test('rejects an invalid tag or incomplete payload', () => {
    expect(decodeChunk(Uint8Array.of(0x08, 0))).toBeNull()
    expect(decodeChunk(Uint8Array.of(0x0a, 2, 1))).toBeNull()
  })

  test('requires a terminated, in-range protobuf length', () => {
    for (const length of [[], [0x80], [0x80, 0x80, 0x80, 0x80, 0x10]]) {
      expect(decodeChunk(Uint8Array.of(0x0a, ...length))).toBeNull()
    }
  })
})

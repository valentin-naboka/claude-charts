import { describe, expect, test } from 'bun:test'
import { decodeBase64, decodeU32LE, encodeBase64, encodeU32LE } from '../../lib/base64'
import { rng } from './helpers'

describe('base64', () => {
  test('matches Buffer for every length mod 3, including 0', () => {
    const r = rng(7)
    for (let n = 0; n <= 70; n++) {
      const bytes = new Uint8Array(n).map(() => Math.floor(r() * 256))
      const expected = Buffer.from(bytes).toString('base64')
      expect(encodeBase64(bytes)).toBe(expected)
      expect([...decodeBase64(expected)]).toEqual([...bytes])
    }
  })

  test('round-trips 2 MiB of bytes', () => {
    const bytes = new Uint8Array(2 * 1024 * 1024)
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31) & 255
    const text = encodeBase64(bytes)
    expect(text.length).toBe(Math.ceil(bytes.length / 3) * 4)
    expect(text).toBe(Buffer.from(bytes).toString('base64'))
    expect(decodeBase64(text)).toEqual(bytes)
  })

  test('decode ignores whitespace and missing padding, rejects other characters', () => {
    expect([...decodeBase64('YW Jj\nZA')]).toEqual([...Buffer.from('abcd')])
    expect(() => decodeBase64('ab*d')).toThrow()
  })

  test('u32 words pack little-endian', () => {
    const words = Uint32Array.of(0x2801, 0x257de0, 0x01000000)
    const text = encodeU32LE(words)
    expect([...Buffer.from(text, 'base64')]).toEqual([0x01, 0x28, 0, 0, 0xe0, 0x7d, 0x25, 0, 0, 0, 0, 0x01])
    expect([...decodeU32LE(text)]).toEqual([...words])
  })
})

import { describe, expect, test } from 'bun:test'
import { stripControls } from '../../lib/text'

describe('stripControls', () => {
  const c = (code: number) => String.fromCharCode(code)

  test('line breaks become spaces; other control and bidi characters are dropped', () => {
    expect(stripControls(`x${c(0x2028)}y${c(0x1b)}`)).toBe('x y')
    expect(stripControls(`a${c(0)}b${c(0x202e)}`)).toBe('ab')
    expect(stripControls(`a\tb\r\nc`)).toBe('a b  c')
    expect(stripControls(`${c(0x200e)}ok${c(0x2066)}`)).toBe('ok')
  })
})

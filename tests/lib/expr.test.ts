import { describe, expect, test } from 'bun:test'
import { compileExpr, EXPR_MAX } from '../../lib/expr'

const row = (values: Record<string, number | null>) => (c: string) => values[c]
const badInput = expect.objectContaining({ kind: 'bad-input' })

describe('compileExpr', () => {
  test('arithmetic with precedence, parentheses and unary minus', () => {
    const get = row({ a: 2, b: 3, c: 4 })
    expect(compileExpr('a + b * c').evaluate(get)).toBe(14)
    expect(compileExpr('(a + b) * c').evaluate(get)).toBe(20)
    expect(compileExpr('a - b - c').evaluate(get)).toBe(-5)
    expect(compileExpr('c / a / a').evaluate(get)).toBe(1)
    expect(compileExpr('-a + +b').evaluate(get)).toBe(1)
    expect(compileExpr('- (a * -b)').evaluate(get)).toBe(6)
    expect(compileExpr('1.5e2 + .5 + 2.').evaluate(get)).toBe(152.5)
  })

  test('the columns it reads, in first-use order, quoted names included', () => {
    const e = compileExpr('100 * used / (`page cache` + used + free-bytes)')
    expect(e.columns).toEqual(['used', 'page cache', 'free', 'bytes'])
    // A dash outside backticks is a minus: free-bytes is free minus bytes.
    expect(compileExpr('free-bytes').columns).toEqual(['free', 'bytes'])
    expect(compileExpr('`free-bytes` + net.rx').columns).toEqual(['free-bytes', 'net.rx'])
  })

  test('a missing or null column, a division by zero and an overflow give null', () => {
    expect(compileExpr('a + b').evaluate(row({ a: 1 }))).toBeNull()
    expect(compileExpr('a + b').evaluate(row({ a: 1, b: null }))).toBeNull()
    expect(compileExpr('a / b').evaluate(row({ a: 1, b: 0 }))).toBeNull()
    expect(compileExpr('a * a').evaluate(row({ a: 1e200 }))).toBeNull()
    expect(compileExpr('a').evaluate(() => Number.NaN)).toBeNull()
  })

  test('refuses anything but numbers, names, + - * / and parentheses, saying where', () => {
    for (const text of ['', '   ', 'a +', '(a + b', 'a + b)', 'a b', 'a ** 2', 'Math.max(a)', 'a; b', '`a', '``', 'a = 1', "process['env']", 'a ? b : c']) {
      expect(() => compileExpr(text)).toThrow(badInput)
    }
    expect(() => compileExpr('a + * b')).toThrow(/character 5/)
    expect(() => compileExpr('a ^ b')).toThrow(/"\^" at character 3/)
    expect(() => compileExpr('x'.repeat(EXPR_MAX + 1))).toThrow(badInput)
    expect(() => compileExpr('('.repeat(60) + 'a' + ')'.repeat(60))).toThrow(/nesting/)
    expect(() => compileExpr(Array.from({ length: 150 }, () => 'a').join('+'))).toThrow(/more than 200 parts/)
  })
})

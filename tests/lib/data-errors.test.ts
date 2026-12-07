// Refusals name what is wrong, never what the data holds: a value never
// appears in an error, names are cut to 40 characters and lists to 10 names,
// and no control or invisible character gets through.
import { describe, expect, test } from 'bun:test'
import { deriveTable, inlineChart, kindOf, nameList, parseJsonAt, parseTableText, selectPath, tableToChart } from '../../lib/data'
import { compileExpr } from '../../lib/expr'

/** Text a source wrote, 40 characters, that no error may repeat. */
const SECRET = 'text-a-source-wrote-that-must-not-echo-0'

/** The message `fn` throws. */
function messageOf(fn: () => unknown): string {
  try {
    fn()
  } catch (e) {
    return (e as Error).message
  }
  throw new Error('expected a refusal')
}

/** `text` read as a file is: parsed, then charted when it is a table. */
function chart(text: string, opts: { x?: string; columns?: string[]; split?: string[] } = {}) {
  const parsed = parseTableText(text)
  return 'table' in parsed ? tableToChart(parsed.table, { title: 't', ...opts }) : inlineChart({ series: parsed.series })
}

const INVISIBLE = /[\x00-\x1f\x7f-\x9f\p{Cf}\u{E0000}-\u{E007F}]/u

describe('a name in an error is cleaned as a drawn name is', () => {
  test('variation selectors, Hangul fillers and blank braille cells are dropped from the names an error lists', () => {
    const blank = String.fromCodePoint(0x2800)
    const rows = [{ t: 1, [`${blank}v${String.fromCodePoint(0xfe0f, 0x3164)}`]: 2 }]
    const m = messageOf(() => chart(JSON.stringify(rows), { columns: [`${blank}nope`] }))
    expect(m).toContain('"nope" is not a column. Columns: t, v.')
    expect(/[⠀ㅤ️]/u.test(m)).toBe(false)
  })
})

describe('values are named by kind, never quoted', () => {
  test('kindOf', () => {
    expect(kindOf(SECRET)).toBe('a string of 40 characters')
    expect(kindOf('x')).toBe('a string of 1 character')
    expect(kindOf('  ')).toBe('a blank string')
    expect(kindOf(5)).toBe('a number')
    expect(kindOf(Number.NaN)).toBe('a number that is not finite')
    expect(kindOf(true)).toBe('a boolean')
    expect(kindOf(null)).toBe('null')
    expect(kindOf(undefined)).toBe('nothing')
    expect(kindOf([1, 2])).toBe('an array of 2 items')
    expect(kindOf({ k: SECRET })).toBe('an object')
  })

  test('a path that reaches a value says what kind it is', () => {
    const imds = { Code: 'Success', SecretAccessKey: SECRET, Token: SECRET.repeat(5), Expiration: 3 }
    const m = messageOf(() => selectPath(imds, 'SecretAccessKey.x'))
    expect(m).toBe('path "SecretAccessKey.x": there is a string of 40 characters there, not an object or an array.')
    expect(messageOf(() => selectPath(imds, 'Token.x'))).not.toContain(SECRET.slice(0, 8))
    expect(messageOf(() => selectPath(imds, 'Expiration.x'))).toContain('there is a number there')
    expect(messageOf(() => parseJsonAt(JSON.stringify({ a: { b: true } }), 'a.b.c'))).toContain('there is a boolean there')
  })

  test('an inline value or an x that is not a number names its kind', () => {
    const v = messageOf(() => inlineChart({ series: [{ name: 'a', values: [1, SECRET] }] }))
    expect(v).toBe('series "a" value 2 must be a number or null, got a string of 40 characters.')
    const x = messageOf(() => inlineChart({ series: [{ name: 'a', points: [[1, 1], [SECRET, 2]] }] }))
    expect(x).toContain('such as a string of 40 characters')
    expect(x).not.toContain(SECRET.slice(0, 8))
  })

  test('a file x column holding text names its kind and its row', () => {
    const m = messageOf(() => chart(`x,v\n1,1\n2,2\n${SECRET},3\n`, { x: 'x' }))
    expect(m).toBe('column "x" mixes or holds values that are neither times nor numbers, such as a string of 40 characters in row 3. Times: ISO 8601, epoch seconds or epoch ms.')
  })

  test('a parse reason keeps a mark of JSON the parser expected, and no character of the data', () => {
    expect(messageOf(() => chart('[1, 2'))).toBe("the file starts like JSON but does not parse: JSON Parse error: Expected ']'.")
    expect(messageOf(() => chart('{"a": 1 "b"}'))).toBe("the file starts like JSON but does not parse: JSON Parse error: Expected '}'.")
    const m = messageOf(() => chart('{"a": #hidden}'))
    expect(m).toBe('the file starts like JSON but does not parse: JSON Parse error: Unrecognized token.')
  })

  test('JSON that does not parse gives the reason, not the token', () => {
    const m = messageOf(() => chart(`{"a": ${SECRET.replace(/-/g, '_')}}`))
    expect(m).toBe('the file starts like JSON but does not parse: JSON Parse error: Unexpected identifier.')
    expect(messageOf(() => chart('[1,]'))).toContain('Unexpected comma')
  })

  test('a series name over the limit is named by its place', () => {
    const m = messageOf(() => chart(JSON.stringify({ series: [{ name: 'ok', values: [1] }, { name: SECRET.repeat(3), values: [1] }] })))
    expect(m).toBe('series 2 has a name of 120 characters; the limit is 100.')
  })
})

describe('names are cut, lists are capped', () => {
  const long = (i: number) => `${SECRET}${i}`

  test('at most 10 keys of 40 characters, then how many more', () => {
    const json = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [long(i), 1]))
    const m = messageOf(() => selectPath(json, 'nope'))
    expect(m).toStartWith(`path "nope" is not in the JSON. Keys there: ${SECRET}..., ${SECRET}..., `)
    expect(m).toEndWith(', and 20 more.')
    expect(m.split(', ').length).toBe(11)
    expect(m.length).toBeLessThan(600)
  })

  test('column lists in table refusals are capped the same way', () => {
    const columns = Array.from({ length: 30 }, (_, i) => long(i))
    const table = { columns, rows: [Object.fromEntries(columns.map(c => [c, 'text']))] }
    expect(messageOf(() => tableToChart(table, { title: 't' }))).toEndWith(', and 20 more.')
    expect(messageOf(() => tableToChart(table, { title: 't', x: 'nope' }))).toContain(`x "nope" is not a column. Columns: ${SECRET}..., `)
    const numeric = { columns: ['time', ...columns], rows: [{ time: 1, [long(0)]: 1 }] }
    expect(messageOf(() => deriveTable(numeric, [{ name: 's', expr: compileExpr('nope + 1') }], { strict: true }))).toEndWith(', and 21 more.')
    expect(nameList(['a', '', 'b'])).toBe('a, "", b')
  })

  test('a split past the series cap names its columns cut to 40 characters', () => {
    const name = `${SECRET}${SECRET}`
    const lines = [`${name},v`]
    for (let i = 0; i < 1001; i++) lines.push(`h${i},${i}`)
    const m = messageOf(() => chart(lines.join('\n')))
    expect(m).toBe(`splitting by ${SECRET}... gives more than 1000 series. Pass split or columns to narrow it.`)
  })
})

describe('no control or invisible character reaches an error', () => {
  test('escape sequences, zero-width and tag characters in keys are dropped', () => {
    const tag = [...'hi'].map(c => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('')
    const keys = ['\u001b]52;c;cHduZWQ=\u0007', `x\u200b${tag}`, '\u009b2J']
    const m = messageOf(() => chart(JSON.stringify([Object.fromEntries(keys.map(k => [k, 'a']))])))
    expect(m).toBe('no numeric column to chart. Columns: ]52;c;cHduZWQ=, x, 2J.')
    expect(INVISIBLE.test(messageOf(() => selectPath(Object.fromEntries(keys.map(k => [k, 1])), 'nope')))).toBe(false)
    expect(INVISIBLE.test(messageOf(() => chart('[1, \u001b]')))).toBe(false)
  })
})

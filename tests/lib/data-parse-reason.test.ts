// A JSON.parse failure is told by its reason, never by the text the engine
// quotes. Engines word and quote their messages differently from
// JavaScriptCore, so these tests stub JSON.parse with their shapes.
import { describe, expect, spyOn, test } from 'bun:test'
import { parseTableText } from '../../lib/data'

const PREFIX = 'the file starts like JSON but does not parse: '

/** The refusal of a JSON file whose parse fails with `engineMessage`. */
function reasonFor(engineMessage: string): string {
  const spy = spyOn(JSON, 'parse').mockImplementation(() => {
    throw new SyntaxError(engineMessage)
  })
  try {
    parseTableText('{"a": 1}')
  } catch (e) {
    return (e as Error).message
  } finally {
    spy.mockRestore()
  }
  throw new Error('expected a refusal')
}

describe('a parse reason in the words of another engine', () => {
  test('drops a snippet in double quotes, even one that starts with a mark of JSON', () => {
    const m = reasonFor(`Unexpected token '}', "{"password": 1}}" is not valid JSON`)
    expect(m).toBe(`${PREFIX}Unexpected token '}'.`)
    const n = reasonFor(`Unexpected token ']', "["s3cr3t"]]" is not valid JSON`)
    expect(n).toBe(`${PREFIX}Unexpected token ']'.`)
    expect(`${m} ${n}`).not.toMatch(/password|s3cr3t/)
  })

  test('drops a token, or a snippet, in single quotes or backticks', () => {
    expect(reasonFor(`Unexpected token 'p', ..."{"password"..." is not valid JSON`)).toBe(`${PREFIX}Unexpected token.`)
    expect(reasonFor(`unexpected token: '{'password'`)).toBe(`${PREFIX}unexpected token.`)
    expect(reasonFor('Unexpected token `secret_value`')).toBe(`${PREFIX}Unexpected token.`)
  })

  test('keeps the marks the parser expected', () => {
    expect(reasonFor(`Expected ',' or '}' after property value in JSON at position 9 (line 1 column 10)`)).toBe(
      `${PREFIX}Expected ',' or '}' after property value in JSON at position 9 (line 1 column 10).`,
    )
    expect(reasonFor(`JSON.parse: expected ':' after property name in object at line 1 column 6 of the JSON data`)).toBe(
      `${PREFIX}JSON.parse: expected ':' after property name in object at line 1 column 6 of the JSON data.`,
    )
  })

  test('leaves JSON.parse as it was', () => {
    reasonFor('Unexpected end of JSON input')
    expect(JSON.parse('{"a": 1}')).toEqual({ a: 1 })
  })
})

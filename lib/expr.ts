// Arithmetic over a table's columns, for series derived per row: `user +
// system`, `100 * used / (used + free)`. The text comes from the model, so
// the tokenizer and parser are written out here: numbers, column names
// (`` `quoted` `` when a name has spaces or dashes), + - * / and parentheses.
// Nothing is ever evaluated as code.
import { ChartError } from './types'

/** Longest expression text, tokens in it, and nesting depth. */
export const EXPR_MAX = 500
const TOKENS_MAX = 200
const DEPTH_MAX = 40

type Node =
  | { readonly k: 'num'; readonly v: number }
  | { readonly k: 'col'; readonly name: string }
  | { readonly k: 'neg'; readonly a: Node }
  | { readonly k: 'op'; readonly op: '+' | '-' | '*' | '/'; readonly a: Node; readonly b: Node }

type Token =
  | { readonly t: 'num'; readonly v: number; readonly at: number }
  | { readonly t: 'col'; readonly name: string; readonly at: number }
  | { readonly t: 'op'; readonly v: '+' | '-' | '*' | '/' | '(' | ')'; readonly at: number }

/** A compiled expression: the columns it reads and its value for one row. */
export type Expr = {
  readonly text: string
  /** The column names it reads, in first-use order. */
  readonly columns: readonly string[]
  /** Its value for a row: null when a column it reads is missing or null, on a division by zero, or when the result is not finite. */
  readonly evaluate: (get: (column: string) => number | null | undefined) => number | null
}

/** Compiles `text`. Throws ChartError (`bad-input`) naming the problem and where it is. */
export function compileExpr(text: string): Expr {
  if (typeof text !== 'string' || text.trim() === '') throw new ChartError('bad-input', 'an expr is empty.')
  if (text.length > EXPR_MAX) throw new ChartError('bad-input', `an expr is over ${EXPR_MAX} characters.`)
  const tokens = tokenize(text)
  let i = 0
  const columns: string[] = []

  const fail = (what: string, at?: number): never => {
    throw new ChartError('bad-input', `expr "${text}": ${what}${at === undefined ? ' at its end' : ` at character ${at + 1}`}.`)
  }
  const peek = () => tokens[i]
  const isOp = (v: string) => {
    const tok = tokens[i]
    return tok !== undefined && tok.t === 'op' && tok.v === v
  }

  const sum = (depth: number): Node => {
    let node = product(depth)
    while (isOp('+') || isOp('-')) {
      const op = (tokens[i++] as { v: '+' | '-' }).v
      node = { k: 'op', op, a: node, b: product(depth) }
    }
    return node
  }
  const product = (depth: number): Node => {
    let node = unary(depth)
    while (isOp('*') || isOp('/')) {
      const op = (tokens[i++] as { v: '*' | '/' }).v
      node = { k: 'op', op, a: node, b: unary(depth) }
    }
    return node
  }
  const unary = (depth: number): Node => {
    if (depth > DEPTH_MAX) fail(`nesting deeper than ${DEPTH_MAX}`, peek()?.at)
    if (isOp('-')) {
      i++
      return { k: 'neg', a: unary(depth + 1) }
    }
    if (isOp('+')) {
      i++
      return unary(depth + 1)
    }
    return primary(depth)
  }
  const primary = (depth: number): Node => {
    const tok = peek()
    if (tok === undefined) return fail('a value is missing')
    if (tok.t === 'num') {
      i++
      return { k: 'num', v: tok.v }
    }
    if (tok.t === 'col') {
      i++
      if (!columns.includes(tok.name)) columns.push(tok.name)
      return { k: 'col', name: tok.name }
    }
    if (tok.v === '(') {
      i++
      const node = sum(depth + 1)
      if (!isOp(')')) fail('a ) is missing', peek()?.at)
      i++
      return node
    }
    return fail(`"${tok.v}" is out of place`, tok.at)
  }

  const root = sum(0)
  if (i < tokens.length) fail(`"${describeToken(tokens[i]!)}" is out of place`, tokens[i]!.at)
  return { text, columns, evaluate: get => evaluate(root, get) }
}

function evaluate(node: Node, get: (column: string) => number | null | undefined): number | null {
  switch (node.k) {
    case 'num':
      return node.v
    case 'col': {
      const v = get(node.name)
      return typeof v === 'number' && Number.isFinite(v) ? v : null
    }
    case 'neg': {
      const a = evaluate(node.a, get)
      return a === null ? null : -a
    }
    case 'op': {
      const a = evaluate(node.a, get)
      const b = evaluate(node.b, get)
      if (a === null || b === null) return null
      const v = node.op === '+' ? a + b : node.op === '-' ? a - b : node.op === '*' ? a * b : b === 0 ? NaN : a / b
      return Number.isFinite(v) ? v : null
    }
  }
}

function tokenize(text: string): Token[] {
  const out: Token[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++
      continue
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '(' || ch === ')') {
      out.push({ t: 'op', v: ch, at: i })
      i++
    } else if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end < 0) throw new ChartError('bad-input', `expr "${text}": a \` quote is not closed (character ${i + 1}).`)
      const name = text.slice(i + 1, end)
      if (name.trim() === '') throw new ChartError('bad-input', `expr "${text}": an empty quoted name at character ${i + 1}.`)
      out.push({ t: 'col', name, at: i })
      i = end + 1
    } else {
      const rest = text.slice(i)
      const num = /^(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?/i.exec(rest)
      const id = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest)
      if (num !== null) {
        out.push({ t: 'num', v: Number(num[0]), at: i })
        i += num[0].length
      } else if (id !== null) {
        out.push({ t: 'col', name: id[0], at: i })
        i += id[0].length
      } else {
        throw new ChartError('bad-input', `expr "${text}": ${JSON.stringify(ch)} at character ${i + 1} is not a number, a column name, + - * / or a parenthesis. Quote a name with spaces or dashes in backticks.`)
      }
    }
    if (out.length > TOKENS_MAX) throw new ChartError('bad-input', `expr "${text.slice(0, 40)}..." has more than ${TOKENS_MAX} parts.`)
  }
  return out
}

function describeToken(tok: Token): string {
  return tok.t === 'num' ? String(tok.v) : tok.t === 'col' ? tok.name : tok.v
}

// Standard padded base64, written out by hand: the lib must not depend on
// Uint8Array.prototype.toBase64 or btoa. Plus the little-endian u32 packing a
// Raster's `cells` use.

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const PAD = 61 // '='
const ENCODE = new Uint8Array(64)
const DECODE = new Int16Array(128).fill(-1)
for (let i = 0; i < 64; i++) {
  const code = ALPHABET.charCodeAt(i)
  ENCODE[i] = code
  DECODE[code] = i
}

/** Bytes to standard padded base64. */
export function encodeBase64(bytes: Uint8Array): string {
  const n = bytes.length
  const out = new Uint8Array(Math.ceil(n / 3) * 4)
  let o = 0
  let i = 0
  for (; i + 2 < n; i += 3) {
    const v = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!
    out[o++] = ENCODE[v >>> 18]!
    out[o++] = ENCODE[(v >>> 12) & 63]!
    out[o++] = ENCODE[(v >>> 6) & 63]!
    out[o++] = ENCODE[v & 63]!
  }
  const rest = n - i
  if (rest > 0) {
    const v = (bytes[i]! << 16) | (rest === 2 ? bytes[i + 1]! << 8 : 0)
    out[o++] = ENCODE[v >>> 18]!
    out[o++] = ENCODE[(v >>> 12) & 63]!
    out[o++] = rest === 2 ? ENCODE[(v >>> 6) & 63]! : PAD
    out[o++] = PAD
  }
  return asciiString(out)
}

/** Standard base64 (padding optional, whitespace ignored) to bytes. Throws on any other character. */
export function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/[\s=]+/g, '')
  if (clean.length % 4 === 1) throw new Error('invalid base64 length')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let o = 0
  let acc = 0
  let bits = 0
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i)
    const v = code < 128 ? DECODE[code]! : -1
    if (v < 0) throw new Error(`invalid base64 character at ${i}`)
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o++] = (acc >>> bits) & 255
    }
  }
  return o === out.length ? out : out.slice(0, o)
}

/** u32 words to base64 of their little-endian bytes: the encoding of RasterProps.cells. */
export function encodeU32LE(words: Uint32Array): string {
  const bytes = new Uint8Array(words.length * 4)
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    const b = i * 4
    bytes[b] = w & 255
    bytes[b + 1] = (w >>> 8) & 255
    bytes[b + 2] = (w >>> 16) & 255
    bytes[b + 3] = (w >>> 24) & 255
  }
  return encodeBase64(bytes)
}

/** The inverse of encodeU32LE. Throws when the byte count is not a multiple of 4. */
export function decodeU32LE(text: string): Uint32Array {
  const bytes = decodeBase64(text)
  if (bytes.length % 4 !== 0) throw new Error('byte count is not a multiple of 4')
  const words = new Uint32Array(bytes.length / 4)
  for (let i = 0; i < words.length; i++) {
    const b = i * 4
    words[i] = (bytes[b]! | (bytes[b + 1]! << 8) | (bytes[b + 2]! << 16) | (bytes[b + 3]! << 24)) >>> 0
  }
  return words
}

function asciiString(codes: Uint8Array): string {
  const parts: string[] = []
  const CHUNK = 8192
  for (let i = 0; i < codes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...codes.subarray(i, i + CHUNK)))
  }
  return parts.join('')
}

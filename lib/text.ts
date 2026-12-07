// Text that a surface draws: model input and file contents never carry
// control or bidi characters through, since one makes a surface refuse the
// whole drawing.

// Line breaks become spaces: tab, CR, LF, U+2028 and U+2029. Dropped: C0 and
// C1 controls, DEL, every format character (Unicode category Cf: the bidi
// marks and controls, zero-width spaces and joiners, the word joiner, the
// byte order mark, the soft hyphen) and every default-ignorable code point
// (Unicode's Default_Ignorable_Code_Point: the variation selectors U+FE00 to
// U+FE0F and U+E0100 to U+E01EF, the combining grapheme joiner U+034F, the
// Hangul fillers U+115F, U+1160, U+3164 and U+FFA0, the Mongolian free
// variation selectors, and the whole tag block U+E0000 to U+E007F among
// them). These draw as nothing, so a source could hide text in a name that
// the model reads and the person never sees. An emoji loses its presentation
// selector with them. Written with escapes so the source stays ASCII.
const BREAKS = new RegExp(`[\\t\\n\\r${String.fromCharCode(0x2028, 0x2029)}]`, 'g')
const INVISIBLE = /[\x00-\x1f\x7f-\x9f\p{Cf}\p{Default_Ignorable_Code_Point}]/gu
// The blank braille cell draws as a space, so a name of them looks empty or
// like another. A braille plot draws its empty cells with it, so only names
// lose it, never a plot.
const BRAILLE_BLANK = /\u2800/g

/** `text` as one drawable line: line breaks become spaces, other control, format and default-ignorable characters are dropped. Not trimmed. */
export function stripControls(text: string): string {
  return text.replace(BREAKS, ' ').replace(INVISIBLE, '')
}

/** A name, unit or title as one drawable line: stripControls, and the blank braille cell U+2800 dropped too. Not trimmed. */
export function stripName(text: string): string {
  return stripControls(text).replace(BRAILLE_BLANK, '')
}

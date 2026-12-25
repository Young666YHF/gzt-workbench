/**
 * How the text of a message is made searchable, in the way the WeCom archive
 * proved on 227,000 rows.
 *
 * The tokenizer of the index (unicode61) does not split Chinese: a run of
 * characters is one token to it, so "安全生产" could be found only as a
 * whole. Every character is therefore put between spaces before it is
 * indexed, and a word is looked for as a phrase of its characters, next to
 * each other: "安全" then finds 安全 and not 安排完成.
 */

/** The ranges of Chinese characters, Japanese kana and Korean syllables, as the archive spaces them. */
const CJK_RANGES = [[0x3400, 0x9fff], [0xf900, 0xfaff], [0x3040, 0x30ff], [0xac00, 0xd7af]];
const character = (point) => String.fromCodePoint(point);
// Built from code points, not written as escapes: written as escapes in a source file, the characters were turned into others when a tool rewrote the file (one became a digit), and the class spaced what it should not have.
const CJK = new RegExp(`([${CJK_RANGES.map(([from, to]) => `${character(from)}-${character(to)}`).join('')}])`, 'g');
/** What the tokenizer keeps: a keyword without any of it has no terms to look for. Exported for the asking page (2026-12-22), which writes its own phrases. */
export const HAS_TERM = /[\p{L}\p{N}]/u;

/**
 * The text as it is indexed or looked for: every CJK character on its own,
 * English words and numbers whole, whitespace collapsed.
 * @param {unknown} text
 * @returns {string}
 */
export function spaceCjk(text) {
  return String(text ?? '').replace(CJK, ' $1 ').split(/\s+/).filter(Boolean).join(' ');
}

/**
 * A search asks for more characters than are looked for at once. The routes answer 400 to it.
 */
export class TooLongSearch extends RangeError {
  constructor() {
    super('the search asks for more characters than are looked for at once');
    this.name = 'TooLongSearch';
  }
}

/**
 * The most Chinese characters a search may hold, over all its words.
 *
 * A word is looked for as a phrase, and a phrase costs by its first
 * character: the index goes through every place that character is in and
 * reads on from each. Measured on the full archive, where the most common
 * character is in 49,000 messages: about 20 milliseconds for every character
 * of the phrase, and 6 seconds for two hundred of them, on the one thread
 * that answers every page. Twelve are a quarter of a second at the very
 * worst, and more than anyone searches for. English words and numbers are
 * whole terms whatever their length, and are not counted.
 */
export const MOST_CJK_CHARACTERS = 12;

/**
 * How many Chinese characters (with Japanese kana and Korean syllables, which the archive spaces the same way) a
 * spaced text holds: what a search costs by, counted for the asking page as it is for the search of the pages.
 * @param {unknown} text as `spaceCjk` gives it
 * @returns {number}
 */
export const cjkCharacters = (text) => (String(text ?? '').match(CJK) ?? []).length;

/**
 * The full-text expression for what a person typed: words separated by
 * whitespace, each a phrase that has to be there. Empty when nothing in it
 * can be looked for; the caller then asks the index nothing, since an empty
 * MATCH is a syntax error.
 * @param {unknown} text
 * @returns {string}
 * @throws {TooLongSearch} when the words hold more than `MOST_CJK_CHARACTERS` Chinese characters in all
 */
export function searchExpression(text) {
  const phrases = [];
  let characters = 0;
  for (const word of String(text ?? '').split(/\s+/)) {
    if (word === '') continue;
    const spaced = spaceCjk(word);
    if (!HAS_TERM.test(spaced)) continue;
    characters += (spaced.match(CJK) ?? []).length;
    if (characters > MOST_CJK_CHARACTERS) throw new TooLongSearch();
    phrases.push(`"${spaced.replace(/"/g, '""')}"`);
  }
  return phrases.join(' AND ');
}

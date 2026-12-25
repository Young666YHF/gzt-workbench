/**
 * JSON as the archive keeps it in a column: empty is nothing, and an
 * integer larger than a JavaScript number keeps exact is read as text.
 *
 * `JSON.parse` reads 16812345678901234567 as 168123456789012368 without a
 * word. The sender identifiers of external contacts are such numbers, and so
 * are some user ids inside `mentions_json`: compared with the owner's id
 * after that, "@me" would be decided on a number that is not the one written.
 *
 * @param {string} text
 * @returns {unknown} the value, with large integers as strings; null for an empty column
 * @throws {SyntaxError} for text that is not JSON
 */
export function parseJson(text) {
  if (text === '' || text === undefined || text === null) return null;
  const source = String(text);
  let out = '';
  let inString = false;
  let at = 0;
  while (at < source.length) {
    const ch = source[at];
    if (inString) {
      out += ch;
      at += 1;
      // An escaped quote does not end the string, and its character is copied as it is.
      if (ch === '\\') {
        out += source[at];
        at += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      at += 1;
      continue;
    }
    if (ch === '-' || isDigit(ch)) {
      // One number, whole: its sign, its digits, its fraction and its exponent.
      let stop = at + (ch === '-' ? 1 : 0);
      while (stop < source.length && isDigit(source[stop])) stop += 1;
      if (source[stop] === '.') {
        stop += 1;
        while (stop < source.length && isDigit(source[stop])) stop += 1;
      }
      if (source[stop] === 'e' || source[stop] === 'E') {
        stop += 1;
        if (source[stop] === '+' || source[stop] === '-') stop += 1;
        while (stop < source.length && isDigit(source[stop])) stop += 1;
      }
      const number = source.slice(at, stop);
      // A fraction or an exponent makes it no integer: JSON.parse may have it as it is. Read a digit at a time, the digits after the dot would look like an integer of their own.
      out += isLargeInteger(number) ? `"${number}"` : number;
      at = stop;
      continue;
    }
    out += ch;
    at += 1;
  }
  return JSON.parse(out);
}

const isDigit = (ch) => ch >= '0' && ch <= '9';
const LARGEST_EXACT = 9007199254740991n;

/** An integer as written, with its sign, that a JavaScript number does not keep exact. @param {string} number */
function isLargeInteger(number) {
  return number.length >= 16 && /^-?\d+$/.test(number) && (BigInt(number) > LARGEST_EXACT || BigInt(number) < -LARGEST_EXACT);
}

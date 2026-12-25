/**
 * The search of the pages, apart from what is only React: the words a person
 * typed as the workbench reads them, how many of them are too many, how a
 * text is cut around its words so that the page can colour them, how results
 * stand under their conversation, and what is said of where the words were
 * found and of a search the workbench refused.
 *
 * The rules here are the workbench's own (see `src/db/fts.js` and
 * `src/server/read/search.js`): the page does not search by itself, but it
 * keeps from asking what cannot be answered, and it marks what was found
 * the way the workbench looked for it.
 */
import { ApiError } from './api.ts';
import { failureNotice } from './failure.ts';
import type { SearchItem } from './types.ts';

/**
 * The ranges of Chinese characters, Japanese kana and Korean syllables, as
 * the workbench's index spaces them (each one a term of its own). Built from
 * code points, as the index builds its own: written as escapes in a source
 * file, they were once turned into other characters by a tool that rewrote
 * the file.
 */
const CJK_RANGES = [[0x3400, 0x9fff], [0xf900, 0xfaff], [0x3040, 0x30ff], [0xac00, 0xd7af]];
const CJK = new RegExp(`[${CJK_RANGES.map(([from, to]) => `${String.fromCodePoint(from)}-${String.fromCodePoint(to)}`).join('')}]`, 'gu');

/** The most Chinese characters one search may hold, over all its words; the workbench answers 400 beyond it. */
export const MOST_CJK = 12;

/**
 * The words of a search as the workbench reads them: runs of letters and
 * digits, each in small letters. Punctuation is no part of a word.
 */
export function keywordsOf(text: unknown): string[] {
  return String(text ?? '')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** How many Chinese characters (with kana and Korean syllables) a search holds, over all its words. */
export function cjkCount(text: unknown): number {
  return (String(text ?? '').match(CJK) ?? []).length;
}

/** A text and whether one of the words is written in it. Put together, the texts are the text again. */
export type Part = { text: string; hit: boolean };

/**
 * A text cut where its words begin and end, without regard to the case. Of
 * words that start alike the longest is taken. The words are read as the
 * workbench reads them (see `keywordsOf`): what is in them that is not a
 * letter or a digit is no part of them.
 */
export function highlightParts(text: string, keywords: string[]): Part[] {
  const words = [...new Set(keywordsOf(keywords.join(' ')))].sort((a, b) => b.length - a.length);
  if (words.length === 0) return [{ text, hit: false }];
  const cut = new RegExp(`(${words.join('|')})`, 'giu');
  // With a group in it, the cut gives what is between the words and the words themselves, by turns.
  const pieces = text.split(cut);
  const parts: Part[] = [];
  pieces.forEach((piece, at) => {
    const hit = at % 2 === 1;
    if (piece === '' && !hit) return;
    parts.push({ text: piece, hit });
  });
  return parts;
}

/** The results of a search under the conversation each is in, in the order the first result of each was found. */
export function groupResults(items: SearchItem[]): { conversation: SearchItem['conversation']; items: SearchItem[] }[] {
  const groups: { conversation: SearchItem['conversation']; items: SearchItem[] }[] = [];
  for (const item of items) {
    const one = groups.find((group) => group.conversation.id === item.conversation.id);
    if (one === undefined) groups.push({ conversation: item.conversation, items: [item] });
    else one.items.push(item);
  }
  return groups;
}

/** Where a word can be found, as the workbench names the places, and how the page says each in Chinese. */
const PLACES: Record<string, string> = { text: '正文', transcript: '语音转写', quote: '引用', sender: '发送人', conversation: '会话名', attachment: '附件名' };

/**
 * Where the words were found, in words, separated by the Chinese comma;
 * nothing when they were found nowhere the page shows. What the workbench
 * counts as the text of a picture is what was read off it, and of a picture
 * it is said so: the row shows the picture, and the words are not on the
 * page to be seen. `type` is the kind of the message; without it every place
 * is said as the workbench names it.
 */
export function hitWords(hits: string[], type?: string): string {
  return hits
    .map((place) => (place === 'text' && type === 'image' ? '图片里的字' : PLACES[place]))
    .filter((word) => word !== undefined)
    .join('、');
}

/**
 * What is said of a search that did not come. The workbench answers 400 to
 * words that ask for more characters than are looked for at once, and 429
 * when the searches of a minute are used up; anything else is said as every
 * failed call is.
 */
export function searchNotice(err: unknown): string {
  if (err instanceof ApiError && err.status === 400) return `搜索词里的汉字超过 ${MOST_CJK} 个，把词拆开再搜。`;
  if (err instanceof ApiError && err.status === 429) return `请求太频繁，${err.retryAfterSec === undefined ? '一分钟' : `${err.retryAfterSec} 秒`}后再试。`;
  return failureNotice(err);
}

/**
 * What is said of a search that looked through two hundred matches and
 * stopped there. Which two hundred it saw depends on the order that was
 * asked: the newest, or those the workbench ranks highest.
 */
export function truncatedNote(sort: 'time' | 'rank'): string {
  return sort === 'rank' ? '只看最相关的两百条' : '只看最近的两百条';
}

/**
 * What the system page shows of the models the workbench may ask (2026-12-21), and the words each state is read in.
 * A key is never among what this holds: the page knows of a key only whether there is one, and a key it is given is
 * sent and forgotten.
 */
import { formatClock, formatShortDateTime } from './format.ts';
import { refusalWords, type Usage } from './todos.ts';

export type ModelStyle = 'anthropic' | 'openai';

/** What a model is asked for: the finding of to-dos, and the questions and summaries of the page of asking (2026-12-22). */
export type ModelPurposes = { extract: boolean; ask: boolean };

export type ModelEntry = {
  id: string;
  label: string;
  apiStyle: ModelStyle;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  /** The most the model may answer, in tokens; null where the workbench does not limit it (2026-12-28). */
  maxTokens: number | null;
  enabled: boolean;
  purposes: ModelPurposes;
};

export type ModelState = 'ready' | 'resting' | 'off' | 'no key';

export type ModelFailure = { at: number; kind: string; status: number };

export type ModelShown = ModelEntry & {
  /** Whether a key is there for its host. Never the key. */
  hasKey: boolean;
  /** For the finding of to-dos. */
  state: ModelState;
  /** Until when it is left alone by the finding, after it was of no use; null when it is not resting. */
  restingUntil: number | null;
  /** Of today: `answered` and `tokens` are the finding's, `asked` and `askedTokens` the asking page's, `passed` is of both. */
  today: { answered: number; asked: number; tokens: number; askedTokens: number; passed: number };
  /** Of either purpose: when it last answered, and when it was last passed over. */
  lastOkAt: number | null;
  lastFailure: ModelFailure | null;
  /** The asking page's rest of its own: the same model may be asked for the finding and left alone for questions. */
  askRestingUntil: number | null;
  askLastFailure: ModelFailure | null;
};

/** `source` is 'file' while the list is the configuration file's, and 'page' from the first change made on the page. */
export type ModelsAnswer = { source: 'file' | 'page'; models: ModelShown[] };

/** What testing a model came to. What it answered is shown once and kept nowhere. */
export type ProbeAnswer = { ok: true; tookMs: number; said: string } | { ok: false; tookMs: number; kind: string; status: number };

/** A model as the page sends it to add one, and (in part) to change one. */
export type ModelInput = { label: string; apiStyle: ModelStyle; baseUrl: string; model: string; timeoutMs: number; maxTokens: number | null; apiKey?: string };

/** A phrase of this page whose room cannot be broken at: a line ends between phrases, not inside one. */
const unbroken = (phrase: string) => phrase.replaceAll(' ', '\u00a0');

export const MODEL_STYLES: { value: ModelStyle; label: string }[] = [
  { value: 'anthropic', label: unbroken('Anthropic 方式') },
  { value: 'openai', label: unbroken('OpenAI 方式') },
];

/** Said over the list while it is still the configuration file's. */
export const FROM_FILE_WORDS = '这份清单来自配置文件，在页面上改过一次以后以页面为准。';

/** Said before a move or an addition makes another model the one asked last. */
export const LAST_CHANGES_WORDS = '排在最后的一个从不被判、从不歇；换了以后，前面的模型漏条就会换下一个问。';

/**
 * Said when what the page sent was not well made. The form of the models takes free text (an address, a name, a key),
 * so this is a slip of the person at the page and not a fault of the workbench: it is not sent to the log, and the
 * words do not send anybody there.
 */
export const INVALID_WORDS = '有一处填得不对：地址只能是干净的 https 地址，不带 ?、# 和账号；key 里只能有英文字母、数字和符号。';

/**
 * A key as the page sends it: the room at its ends comes off, and so do the marks that cannot be seen, which a copy
 * off a page can leave on a key (the workbench refuses anything but what can be seen, and a right key is not to be
 * refused for a mark). A room inside is left as it is: the workbench refuses it, and the page says why.
 */
export function cleanKey(typed: string): string {
  return typed.replace(/[\u200b-\u200f\u2060\ufeff]/gu, '').trim();
}

/** A refusal on the page of the models in words, where the page has words of its own; null where it has none. */
export function modelRefusalWords(error: unknown): string | null {
  const own = refusalWords(error);
  if (own !== null) return own;
  if (error === null || typeof error !== 'object') return null;
  const { status, code } = error as { status?: unknown; code?: unknown };
  return status === 400 && code === 'invalid request' ? INVALID_WORDS : null;
}

const KIND_WORDS: Record<string, string> = {
  network: '连不上',
  timeout: '超时',
  http: '被拒',
  shape: '答的东西读不出来',
  unreadable: '答的不是关于这一批的',
  redirect: '被转去了别的地址',
};

/** The kind of a failure in words; one that is not known is shown with its code. */
export function passKindWords(kind: string): string {
  return KIND_WORDS[kind] ?? `出错（${kind}）`;
}

/**
 * The state of one model in words; why it rests when it does (`reason`, null when nothing is known of why), and
 * whether it is resting now.
 */
export function modelStateWords(
  model: { enabled: boolean; hasKey: boolean; restingUntil: number | null; lastFailure?: { kind: string; status: number } | null },
  now: number,
): { text: string; reason: string | null; resting: boolean } {
  if (!model.enabled) return { text: '已停用', reason: null, resting: false };
  if (!model.hasKey) return { text: '没有 key', reason: null, resting: false };
  const rest = model.restingUntil;
  if (rest !== null && rest > now) {
    const failed = model.lastFailure ?? null;
    return {
      text: `歇到 ${new Date(rest).getDate() === new Date(now).getDate() ? formatClock(rest) : formatShortDateTime(rest)}`,
      reason: failed === null ? null : failed.status > 0 ? `${passKindWords(failed.kind)} ${failed.status}` : passKindWords(failed.kind),
      resting: true,
    };
  }
  return { text: '就绪', reason: null, resting: false };
}

/** How many models would be asked for the finding: on, with a key of their own, and serving the finding. */
export function usableCount(models: ModelShown[]): number {
  return models.filter((one) => one.enabled && one.hasKey && one.purposes.extract).length;
}

/** Whether `model` is the only one the finding could ask: switching it off, or taking the finding from it, leaves the rules alone. */
export function isTheLastUsable(models: ModelShown[], model: ModelShown): boolean {
  return usableCount(models) === 1 && model.enabled && model.hasKey && model.purposes.extract;
}

/** How many models would be asked for the asking page: on, with a key of their own, and serving the asking. */
export function askingCount(models: ModelShown[]): number {
  return models.filter((one) => one.enabled && one.hasKey && one.purposes.ask).length;
}

/** Whether `model` is the only one the asking page could ask: taking the asking from it leaves the page with nothing to ask. */
export function isTheLastAsking(models: ModelShown[], model: ModelShown): boolean {
  return askingCount(models) === 1 && model.enabled && model.hasKey && model.purposes.ask;
}

/**
 * The rest of the asking page in words, where the model rests for the asking alone: until when (the clock alone while
 * it is today), and why where that is known. Null where it does not rest for the asking.
 */
export function askRestWords(model: { askRestingUntil: number | null; askLastFailure: ModelFailure | null }, now: number): string | null {
  const rest = model.askRestingUntil;
  if (rest === null || rest <= now) return null;
  const failed = model.askLastFailure;
  const why = failed === null ? '' : `（${failed.status > 0 ? `${passKindWords(failed.kind)} ${failed.status}` : passKindWords(failed.kind)}）`;
  return `问答歇到 ${new Date(rest).getDate() === new Date(now).getDate() ? formatClock(rest) : formatShortDateTime(rest)}${why}`;
}

/** The state of the model for the finding as a whole, in words; `usable` is how many models would be asked, null while the list is not read. */
export function usageWords(state: Usage['state'], usable: number | null): string {
  const WORDS: Record<Usage['state'], string> = {
    ok: usable === null ? '可以用' : usable === 1 ? '可以用（只问 1 个模型）' : `可以用（按顺序问 ${usable} 个模型）`,
    off: '整体已关闭，只剩规则那一层',
    'no key': '没有可用的模型，只剩规则那一层',
  };
  return WORDS[state];
}

/**
 * Where the model at `index` goes when it is moved: up, before the one above it; down, after the one below it (before
 * the one after that, or to the end). Null where there is nowhere to go.
 */
export function moveTo(ids: string[], index: number, direction: 'up' | 'down'): { id: string; beforeId: string | null } | null {
  const id = ids[index];
  if (id === undefined) return null;
  if (direction === 'up') return index === 0 ? null : { id, beforeId: ids[index - 1] };
  return index >= ids.length - 1 ? null : { id, beforeId: ids[index + 2] ?? null };
}

/** The order after `id` is put before `beforeId` (or at the end when that is null): what the workbench will answer. */
export function movedOrder(ids: string[], id: string, beforeId: string | null): string[] {
  const rest = ids.filter((one) => one !== id);
  const at = beforeId === null ? rest.length : rest.indexOf(beforeId);
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** What a test of a model came to, in words. */
export function probeWords(answer: ProbeAnswer): string {
  if (answer.ok) return `通了，等了 ${(answer.tookMs / 1000).toFixed(1)} 秒，回：${answer.said === '' ? '（没有字）' : answer.said}`;
  return `没通：${passKindWords(answer.kind)}${answer.status > 0 ? `（${answer.status}）` : ''}`;
}

/** The host of an address as the page names it: a key belongs to a host, not to a path. */
export function hostShown(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** How long a model is waited for, and how much it may answer: two phrases, each of which the page keeps whole on a line. Where no limit is set, that is what the second phrase says. */
export function sizePhrases(model: { timeoutMs: number; maxTokens: number | null }): string[] {
  return [`最多等 ${model.timeoutMs / 1000} 秒`, model.maxTokens === null ? '回答长短不限' : `最多答 ${model.maxTokens} 个 token`];
}

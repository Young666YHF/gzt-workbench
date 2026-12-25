/**
 * What a page says when a call to the workbench failed. Each cause has its own
 * words: only a request that got no answer at all means the workbench may not
 * be running. A refusal, a throttle, a thing that is not there and a fault are
 * all answers from a workbench that is up.
 */
import { ApiError, NotAuthenticatedError } from './api.ts';

export type FailureKind = 'network' | 'refused' | 'throttled' | 'missing' | 'broken';

/** A failed call in words: a heading that says what happened and a paragraph that says what to do. */
export type Failure = { kind: FailureKind; title: string; detail: string };

/** For each cause, the words of its page, and the one line a notice under a form carries instead. */
const WORDS: Record<FailureKind, { title: string; detail: string; notice: string }> = {
  network: {
    title: '连不上工作台',
    detail: '工作台进程可能没有在运行。登录电脑后它会自己启动，也可以过几分钟再试。',
    notice: '没能连上工作台，请稍后再试。',
  },
  refused: {
    title: '工作台拒绝了这次请求',
    detail: '刷新页面再试一次；还是这样，关掉这个标签页，重新打开工作台。',
    notice: '工作台拒绝了这次请求，请刷新页面后再试。',
  },
  // How long to wait is the server's to say, so these two are written when the call is made.
  throttled: { title: '请求太频繁', detail: '', notice: '' },
  missing: {
    title: '没有找到',
    detail: '它可能已经不在了，或者地址不对。',
    notice: '没有找到它，可能已经不在了。',
  },
  broken: {
    title: '工作台出了问题',
    detail: '过一会儿再试。一直这样，看 logs\\app.log。',
    notice: '工作台出了问题，请稍后再试。',
  },
};

/** What a failed call is, in words. */
export function describeFailure(err: unknown): Failure {
  if (!(err instanceof ApiError)) {
    const { title, detail } = WORDS.network;
    return { kind: 'network', title, detail };
  }
  if (err.status === 403) {
    const { title, detail } = WORDS.refused;
    return { kind: 'refused', title, detail };
  }
  if (err.status === 404) {
    const { title, detail } = WORDS.missing;
    return { kind: 'missing', title, detail };
  }
  if (err.status === 429) {
    // The server says how long the wait is when it knows; its window is a minute.
    const wait = err.retryAfterSec === undefined ? '一分钟' : `${err.retryAfterSec} 秒`;
    return { kind: 'throttled', title: WORDS.throttled.title, detail: `短时间内请求次数太多，${wait}后再试。` };
  }
  const { title, detail } = WORDS.broken;
  return { kind: 'broken', title, detail };
}

/** The same failure as one line, for the notice under a form. */
export function failureNotice(err: unknown): string {
  const failure = describeFailure(err);
  return failure.kind === 'throttled' ? failure.detail : WORDS[failure.kind].notice;
}

/**
 * Whether a call failed because the server no longer knows this browser
 * (it answered 401): the session ended while the page was open. That is the
 * sign-in page's business, which the session's own reading brings on; a page
 * that asked for something says nothing of it, as it would of a fault.
 */
export function sessionEnded(err: unknown): boolean {
  return err instanceof NotAuthenticatedError;
}

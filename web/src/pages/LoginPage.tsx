import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ApiError, apiPost, NotAuthenticatedError } from '../lib/api.ts';
import { failureNotice } from '../lib/failure.ts';
import { useSession } from '../lib/session.tsx';
import { Mark } from '../shell/Mark.tsx';
import { primaryButton } from '../shell/styles.ts';

type Outcome =
  | { kind: 'none' }
  | { kind: 'wrong' }
  | { kind: 'csrf' }
  // Any other failure says what went wrong: a throttle, a refusal, a fault or no answer at all.
  | { kind: 'failed'; message: string };

const MESSAGE: Record<Exclude<Outcome['kind'], 'failed'>, string> = {
  none: '',
  wrong: '口令不对。',
  csrf: '页面放久了，请再输一次。',
};

/** Where signing in leads from the home page and the sign-in page: the board (the home page), which says what there is to do today and what came in. */
const AFTER_SIGN_IN = '/';

/** Asks for the passphrase. It stands in for whatever address was opened, which then loads once the server knows this browser. */
export function LoginPage() {
  const { csrfToken, refresh } = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const input = useRef<HTMLInputElement>(null);
  const [passphrase, setPassphrase] = useState('');
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'none' });
  const [busy, setBusy] = useState(false);
  // Seconds left on the server's growing wait after wrong passphrases; null when there is none.
  const [wait, setWait] = useState<number | null>(null);

  useEffect(() => {
    document.title = '个人工作台';
  }, []);

  useEffect(() => {
    if (wait === null) return;
    if (wait <= 0) {
      setWait(null);
      return;
    }
    const timer = setTimeout(() => setWait((left) => (left === null ? null : left - 1)), 1000);
    return () => clearTimeout(timer);
  }, [wait]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || wait !== null) return;
    setBusy(true);
    setOutcome({ kind: 'none' });
    try {
      await apiPost('/api/auth/login', { passphrase }, csrfToken);
    } catch (err) {
      if (err instanceof NotAuthenticatedError) setOutcome({ kind: 'wrong' });
      else if (err instanceof ApiError && err.code === 'delayed') setWait(Math.max(1, err.retryAfterSec ?? 1));
      else if (err instanceof ApiError && err.code === 'csrf') {
        // The token went stale with the page: get a new one and say so.
        setOutcome({ kind: 'csrf' });
        void refresh();
      } else setOutcome({ kind: 'failed', message: failureNotice(err) });
      setPassphrase('');
      setBusy(false);
      input.current?.focus();
      return;
    }
    // This address now loads by itself. From the home page and from the
    // sign-in address it is the home page (the board) that opens, and it
    // says what there is to do today and what came in; any other address
    // keeps its own page.
    if (location.pathname === '/' || location.pathname === '/login') navigate(AFTER_SIGN_IN, { replace: true });
    const status = await refresh();
    if (status !== 'authed') {
      // The server took the passphrase and then did not know this browser; a failed check has its own page, and the focus comes back to the box.
      setOutcome({ kind: 'failed', message: '登录没有成功，请再输一次。' });
      setBusy(false);
      input.current?.focus();
    }
  }

  const message = wait !== null ? `输错次数太多，${wait} 秒后再试。` : outcome.kind === 'failed' ? outcome.message : MESSAGE[outcome.kind];
  const shown = message !== '';

  return (
    <main className="mx-auto flex w-full max-w-sm flex-col px-5 pt-[16vh]">
      <div className="flex items-center gap-3">
        <Mark className="size-6 text-primary" />
        <h1 className="text-2xl leading-9 font-semibold">个人工作台</h1>
      </div>
      <p className="mt-4 text-base leading-6">
        <span className="block">量子密信、企业微信、集团邮箱的消息，</span>
        <span className="block">汇到一处。只在这台电脑上打开，</span>
        <span className="block">输入口令进入。</span>
      </p>
      <form onSubmit={submit} noValidate className="mt-8 flex flex-col gap-3">
        <label htmlFor="passphrase" className="text-sm font-medium">
          口令
        </label>
        <input
          ref={input}
          id="passphrase"
          type="password"
          autoComplete="current-password"
          autoFocus
          value={passphrase}
          onChange={(event) => setPassphrase(event.target.value)}
          aria-invalid={outcome.kind === 'wrong'}
          aria-describedby="login-message"
          className="h-11 w-full rounded-control border border-control bg-surface px-3 text-base focus-visible:border-ink focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-active md:h-10"
        />
        {/* While it is at work, and for the wait after wrong passphrases, the button takes no press but is not disabled: a disabled button gives the focus up to the page, and whoever uses the keyboard loses their place. */}
        <button type="submit" aria-disabled={busy || wait !== null || undefined} aria-busy={busy || undefined} className={primaryButton}>
          进入
        </button>
        <p id="login-message" role={shown ? 'alert' : undefined} className={`min-h-5 text-sm ${outcome.kind === 'none' && wait === null ? '' : 'text-negative'}`}>
          {message}
        </p>
      </form>
    </main>
  );
}

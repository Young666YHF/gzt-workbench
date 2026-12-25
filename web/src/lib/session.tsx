import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { apiGet } from './api.ts';
import { describeFailure, type Failure } from './failure.ts';

export type SessionStatus = 'loading' | 'anon' | 'authed' | 'error';

/** What the provider knows. A check that failed carries the words for what went wrong. */
type SessionState =
  | { status: 'loading' | 'anon' | 'authed'; csrfToken: string; failure: null }
  | { status: 'error'; csrfToken: string; failure: Failure };

type Session = SessionState & { refresh: () => Promise<SessionStatus> };

const SessionContext = createContext<Session | null>(null);

/**
 * Asks the server whether this browser has a session, and keeps the CSRF
 * token every POST has to carry. `refresh` asks again and settles with the
 * status it found; a later call makes an earlier one's answer count for nothing.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: 'loading', csrfToken: '', failure: null });
  const latest = useRef(0);

  const refresh = useCallback((): Promise<SessionStatus> => {
    const id = ++latest.current;
    return apiGet<{ authenticated: boolean; csrfToken: string }>('/api/auth/session')
      .then((answer) => {
        const status: SessionStatus = answer.authenticated ? 'authed' : 'anon';
        if (id === latest.current) setState({ status, csrfToken: answer.csrfToken, failure: null });
        return status;
      })
      .catch((err: unknown): SessionStatus => {
        if (id === latest.current) {
          setState((prev) => ({ status: 'error', csrfToken: prev.csrfToken, failure: describeFailure(err) }));
        }
        return 'error';
      });
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      latest.current += 1;
    };
  }, [refresh]);

  return <SessionContext.Provider value={{ ...state, refresh }}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useSession needs a SessionProvider above it');
  return session;
}

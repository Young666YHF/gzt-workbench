import { useEffect, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { EventStreamProvider } from './lib/EventStreamProvider.tsx';
import type { Failure } from './lib/failure.ts';
import { SessionProvider, useSession } from './lib/session.tsx';
import { NotFoundPage } from './pages/PlaceholderPage.tsx';
import { TodosPage } from './pages/todos/TodosPage.tsx';
import { InboxLayout, NoConversation } from './pages/InboxPage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { ConversationPage } from './pages/conversation/ConversationPage.tsx';
import { PeoplePage } from './pages/people/PeoplePage.tsx';
import { PersonPage } from './pages/people/PersonPage.tsx';
import { SearchPage } from './pages/SearchPage.tsx';
import { SystemPage } from './pages/SystemPage.tsx';
import { BoardPage } from './pages/BoardPage.tsx';
import { AskPage } from './pages/ask/AskPage.tsx';
import { TopicPage } from './pages/topics/TopicPage.tsx';
import { TopicsPage } from './pages/topics/TopicsPage.tsx';
import { AppShell } from './shell/AppShell.tsx';
import { Mark } from './shell/Mark.tsx';
import { primaryButton } from './shell/styles.ts';

export function App() {
  return (
    <SessionProvider>
      <Gate />
    </SessionProvider>
  );
}

/** Decides what a browser gets to see, from what the server says about its session. */
function Gate() {
  const session = useSession();

  if (session.status === 'loading') return <Boot />;
  if (session.status === 'error') return <CheckFailed failure={session.failure} onRetry={session.refresh} />;
  // Without a session the sign-in page stands in for whatever address was
  // opened, so that address loads by itself once the server lets this browser in.
  if (session.status === 'anon') return <LoginPage />;

  return (
    // The one stream of events every page shares is opened here, for as long as there is a session.
    <EventStreamProvider>
      <Routes>
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route element={<AppShell />}>
          <Route index element={<BoardPage />} />
          <Route path="todos" element={<TodosPage />} />
          <Route element={<InboxLayout />}>
            <Route path="inbox" element={<NoConversation />} />
            <Route path="c/:id" element={<ConversationPage />} />
          </Route>
          <Route path="search" element={<SearchPage />} />
          <Route path="ask" element={<AskPage />} />
          <Route path="topics" element={<TopicsPage />} />
          <Route path="topics/:id" element={<TopicPage />} />
          <Route path="people" element={<PeoplePage />} />
          <Route path="people/:id" element={<PersonPage />} />
          <Route path="system" element={<SystemPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </EventStreamProvider>
  );
}

function Boot() {
  return (
    <main className="flex min-h-dvh items-center justify-center gap-3 bg-ground text-ink">
      <Mark className="size-6 text-primary" />
      <span className="text-base">个人工作台</span>
    </main>
  );
}

/** A page of its own for a session check that failed: what went wrong, in the words of its cause. */
function CheckFailed({ failure, onRetry }: { failure: Failure; onRetry: () => Promise<unknown> }) {
  const [retrying, setRetrying] = useState(false);
  // This page can take the place of a page that set the title of its own.
  useEffect(() => {
    document.title = '个人工作台';
  }, []);

  // While one retry is on its way, another click would only ask again: against a limit, that is one more count.
  const retry = async () => {
    // A press that comes while one is on its way is ignored; the button keeps the focus.
    if (retrying) return;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <main className="mx-auto flex w-full max-w-sm flex-col px-5 pt-[16vh]">
      <h1 className="text-2xl leading-9 font-semibold">{failure.title}</h1>
      <p aria-live="polite" className="mt-4 text-base leading-6">
        {failure.detail}
      </p>
      <div className="mt-6">
        <button type="button" onClick={() => void retry()} aria-disabled={retrying || undefined} aria-busy={retrying} className={primaryButton}>
          {retrying ? '正在重试' : '重试'}
        </button>
      </div>
    </main>
  );
}

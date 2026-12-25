import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { Icon, type IconName } from './Icon.tsx';
import { Dialog } from './Dialog.tsx';
import { Mark } from './Mark.tsx';
import { TodoCountProvider, useTodoCount } from '../lib/TodoCountProvider.tsx';

const PRIMARY: { to: string; label: string; icon: IconName }[] = [
  { to: '/', label: '看板', icon: 'today' },
  { to: '/todos', label: '待办', icon: 'todos' },
  { to: '/inbox', label: '信息', icon: 'inbox' },
  { to: '/search', label: '搜索', icon: 'search' },
  { to: '/ask', label: '问答', icon: 'ask' },
];

/** What is filed under "更多": the pages that are gone to on purpose, not several times an hour. */
const MORE: { to: string; label: string; icon: IconName }[] = [
  { to: '/topics', label: '分类', icon: 'topics' },
  { to: '/people', label: '联系人', icon: 'people' },
  { to: '/system', label: '系统', icon: 'system' },
];

const ITEM = 'flex h-8 items-center gap-2.5 rounded-card px-3 text-sm';
const ITEM_IDLE = 'text-muted transition-colors hover:text-ink';
const ITEM_ACTIVE = 'bg-active text-ink';

const TAB = 'flex h-14 w-full flex-col items-center justify-center gap-1 text-xs';
const TAB_IDLE = 'text-muted';
const TAB_ACTIVE = 'font-medium text-ink';

const isAt = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/** The frame around every page that needs a session: the navigation on the left, or at the foot of a phone. */
export function AppShell() {
  return (
    <TodoCountProvider>
      <ShellBody />
    </TodoCountProvider>
  );
}

/** The number of to-dos waiting, shown beside the word "待办"; nothing is shown before it is known. */
function PendingCount() {
  const { pending } = useTodoCount();
  if (pending === null || pending === 0) return null;
  return <span className="ml-1 rounded-full bg-primary px-1.5 text-xs text-surface tabular-nums" aria-label={`${pending} 条待确认`}>{pending}</span>;
}

function ShellBody() {
  const location = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const inMore = MORE.some((item) => isAt(location.pathname, item.to));

  // Each page opens at its top, and the "更多" sheet does not outlive the page that opened it.
  useEffect(() => {
    window.scrollTo(0, 0);
    setMoreOpen(false);
  }, [location.pathname]);

  const closeMore = useCallback(() => setMoreOpen(false), []);
  // A conversation is part of the inbox, though its address does not say so.
  const at = (to: string): boolean => (to === '/inbox' ? isAt(location.pathname, '/inbox') || isAt(location.pathname, '/c') : isAt(location.pathname, to));

  return (
    // The navigation stands at the left from the landscape tablet's width on. Below it, it lies at the foot: beside a list of conversations two hundred and eighty wide, a sidebar would leave a conversation a hundred and seventy.
    <div className="min-h-dvh bg-ground text-ink lg:pl-64">
      <aside className="fixed inset-y-0 left-0 hidden w-64 flex-col overflow-y-auto px-3 pt-6 lg:flex">
        <div className="flex items-center gap-3 px-3">
          <Mark className="size-5 text-primary" />
          <span className="text-sm font-semibold">个人工作台</span>
        </div>
        <nav aria-label="主导航" className="mt-7 flex flex-col gap-0.5">
          {PRIMARY.map((item) => (
            // A plain link, with the page itself saying which item is the one on screen: a link that matches addresses would not know that a conversation is the inbox's.
            <Link key={item.to} to={item.to} aria-current={at(item.to) ? 'page' : undefined} className={`${ITEM} ${at(item.to) ? ITEM_ACTIVE : ITEM_IDLE}`}>
              <Icon name={item.icon} className="size-4" />
              {item.label}
              {item.to === '/todos' ? <PendingCount /> : null}
            </Link>
          ))}
        </nav>
        <div className="mt-7 px-3 text-[13px] text-muted">更多</div>
        <nav aria-label="更多" className="mt-3.5 flex flex-col gap-0.5">
          {MORE.map((item) => (
            <NavLink key={item.to} to={item.to} className={({ isActive }) => `${ITEM} ${isActive ? ITEM_ACTIVE : ITEM_IDLE}`}>
              <Icon name={item.icon} className="size-4" />
              {item.label}
            </NavLink>
          ))}
        </nav>
      </aside>

      {/* The inbox and the asking page are as tall as the window and scroll inside their own panes; every other page scrolls as a whole, above the navigation at the foot (where there is one). */}
      <main className={`@container px-5 pt-8 md:px-6 ${isAt(location.pathname, '/inbox') || isAt(location.pathname, '/c') || isAt(location.pathname, '/ask') ? '' : 'pb-24 lg:pb-10'}`}>
        <Outlet />
      </main>

      <nav aria-label="主导航" className="fixed inset-x-0 bottom-0 z-20 border-t border-border bg-surface pb-[env(safe-area-inset-bottom)] lg:hidden">
        {/* Five pages and "more": six squares (2026-12-22, the asking page). */}
        <ul className="grid grid-cols-6">
          {PRIMARY.map((item) => (
            <li key={item.to}>
              <Link to={item.to} aria-current={at(item.to) ? 'page' : undefined} className={`${TAB} ${at(item.to) ? TAB_ACTIVE : TAB_IDLE}`}>
                <Icon name={item.icon} className="size-5" />
                <span className="inline-flex items-center gap-1">
                  {item.label}
                  {item.to === '/todos' ? <PendingCount /> : null}
                </span>
              </Link>
            </li>
          ))}
          <li>
            <button
              ref={moreButton}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={moreOpen}
              aria-current={inMore ? 'page' : undefined}
              onClick={() => setMoreOpen(true)}
              className={`${TAB} ${inMore ? TAB_ACTIVE : TAB_IDLE}`}
            >
              <Icon name="more" className="size-5" />
              更多
            </button>
          </li>
        </ul>
      </nav>

      {moreOpen && <MoreSheet onClose={closeMore} returnFocusTo={moreButton} />}
    </div>
  );
}

/** The sheet the phone's "更多" tab opens: the pages gone to on purpose, over the whole window. It is one of the workbench's dialogs: the focus stays in it while it stands, and comes back to the tab that opened it. */
function MoreSheet({ onClose, returnFocusTo }: { onClose: () => void; returnFocusTo: RefObject<HTMLButtonElement | null> }) {
  return (
    <Dialog label="更多" labelShown page onClose={onClose} closeTo={returnFocusTo}>
      <nav aria-label="更多" className="px-3 pt-2">
        {MORE.map((item) => (
          <NavLink key={item.to} to={item.to} onClick={onClose} className="flex h-11 items-center gap-2.5 rounded-card px-3 text-base text-ink hover:bg-active">
            <Icon name={item.icon} className="size-5" />
            {item.label}
          </NavLink>
        ))}
      </nav>
    </Dialog>
  );
}

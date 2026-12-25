import { useId, useState } from 'react';
import { Link } from 'react-router';
import { countUnit } from '../../lib/format.ts';
import { sessionEnded } from '../../lib/failure.ts';
import { categoryWords } from '../../lib/topics.ts';
import type { Category } from '../../lib/types.ts';
import { useApi, useChange } from '../../lib/useApi.ts';
import { PageHeader } from '../../shell/PageHeader.tsx';
import { BlockError, Loading, Said } from '../../shell/States.tsx';
import { primaryButton } from '../../shell/styles.ts';
import { ColourDot, ColourPicker, NAME_INPUT, NAME_MOST } from './parts.tsx';

/**
 * The categories: one row for each, with its colour, its name and how many
 * conversations are in it (it leads to the category's own page); and, above
 * them, the way to make another. They stand in the workbench's order: the
 * seven it came with first.
 */

export function TopicsPage() {
  const categories = useApi<Category[]>('/api/categories');
  const change = useChange();
  const [raw, setRaw] = useState('');
  const [colour, setColour] = useState('');
  const [said, setSaid] = useState('');
  const listHeading = useId();
  // The room the owner left around the name is not part of it (the workbench trims it too).
  const name = raw.trim();

  const make = async () => {
    if (name === '' || change.busy) return;
    const answer = await change.run<Category>('POST', '/api/categories', { name, color: colour });
    if (answer.ok) {
      setRaw('');
      setColour('');
      setSaid('');
      categories.reload();
    } else if (!sessionEnded(answer.error)) {
      // Said as any failed call is. A session that ended is not said: the sign-in page is on its way.
      setSaid(categoryWords(answer.error));
    }
  };

  return (
    <div className="w-full max-w-3xl">
      <PageHeader title="分类" />
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void make();
        }}
        aria-label="新建分类"
        className="mt-6 rounded-card bg-surface p-4"
      >
        <h2 className="text-base font-medium">新建分类</h2>
        <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-3">
          <label className="flex min-w-56 flex-1 flex-col gap-1">
            <span className="text-xs text-muted">名字</span>
            <input
              value={raw}
              onChange={(event) => setRaw(event.target.value)}
              maxLength={NAME_MOST}
              placeholder="三十个字以内"
              autoComplete="off"
              className={NAME_INPUT}
            />
          </label>
          <ColourPicker label="颜色" value={colour} onPick={setColour} />
          <button type="submit" disabled={name === ''} aria-disabled={change.busy || undefined} className={primaryButton}>
            新建
          </button>
        </div>
        {said !== '' && <Said>{said}</Said>}
      </form>

      <section aria-labelledby={listHeading} className="mt-4 rounded-card bg-surface">
        <h2 id={listHeading} className="px-4 pt-3 pb-2 text-sm font-medium">
          全部分类
        </h2>
        {categories.data === null ? (
          <div className="px-4">
            {categories.failed ? <BlockError failure={categories.failure ?? { kind: 'broken', title: '没读到分类', detail: '' }} onRetry={categories.reload} /> : <Loading rows={5} />}
          </div>
        ) : (
          <ul className="divide-y divide-rule">
            {categories.data.map((one) => (
              <li key={one.id}>
                <Link to={`/topics/${one.id}`} className="flex h-11 items-center gap-3 px-4 hover:bg-active">
                  <ColourDot colour={one.color} />
                  <span className="min-w-0 flex-1 truncate text-sm">{one.name}</span>
                  <span className="shrink-0 text-xs text-muted">{countUnit(one.conversations, '个')}会话</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

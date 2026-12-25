import { useState } from 'react';
import { useApi, useChange } from '../../lib/useApi.ts';
import { refusalNeedsReload, refusalWords } from '../../lib/todos.ts';
import { KINDS } from '../../lib/todoRules.ts';
import { Panel, Section } from '../../shell/Section.tsx';
import { primaryButton, secondaryButton } from '../../shell/styles.ts';

/**
 * The book of rules: the four kinds of words, how often each has hit and been confirmed or cried wolf, the owner's
 * own words added and deleted, and a sentence tried against the book. Built-in words can be switched off, never
 * deleted; trying a sentence asks no model.
 */

type Rule = { id: number; kind: string; pattern: string; on: boolean; builtin: boolean; hits: number; confirmed: number; falseAlarms: number };
type Tried = { score: number; clue: boolean; hits: Array<{ kind: string; pattern: string }>; due: { at: number; text: string } | null };

export function RulesSection() {
  const rules = useApi<{ items: Rule[] }>('/api/rules');
  const change = useChange();
  const [kind, setKind] = useState('action');
  const [pattern, setPattern] = useState('');
  const [text, setText] = useState('');
  const [direct, setDirect] = useState(true);
  const [tried, setTried] = useState<Tried | null>(null);
  // What a refused change is in words: a word that is already there, a built-in one, or a fault of the workbench's.
  const [refusal, setRefusal] = useState<string | null>(null);

  const act = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => {
    const outcome = await change.run(method, path, body ?? {});
    setRefusal(outcome.ok ? null : refusalWords(outcome.error) ?? `${outcome.failure.title}：${outcome.failure.detail}`);
    if (outcome.ok || refusalNeedsReload(outcome.error)) rules.reload();
    return outcome;
  };

  const items = rules.data?.items ?? [];
  const trySentence = async () => {
    const outcome = await change.run<Tried>('POST', '/api/rules/test', { text, direct });
    setRefusal(outcome.ok ? null : refusalWords(outcome.error) ?? `${outcome.failure.title}：${outcome.failure.detail}`);
    if (outcome.ok) setTried(outcome.data);
    else setTried(null);
  };
  return (
    <Section title="规则" description="四类词：时间、动作、否定项、应答。内置的可以关不能删；自己加的随时改。分数够 0.6 才送模型，0.3 到 0.6 等空闲时送。">
      <Panel>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void act('POST', '/api/rules', { kind, pattern }).then((outcome) => {
              if (outcome.ok) setPattern('');
            });
          }}
        >
          <select aria-label="词的种类" value={kind} onChange={(event) => setKind(event.target.value)} className="h-11 rounded-control border border-rule bg-surface px-2 text-sm">
            {KINDS.map((one) => (
              <option key={one.value} value={one.value}>
                {one.label}
              </option>
            ))}
          </select>
          <input aria-label="新词" value={pattern} onChange={(event) => setPattern(event.target.value)} maxLength={40} placeholder="加一个自己的词" className="h-11 min-w-40 flex-1 rounded-control border border-rule bg-surface px-3 text-sm" />
          <button type="submit" className={primaryButton} disabled={pattern.trim() === ''}>
            加词
          </button>
        </form>
{refusal !== null ? (
          <p role="alert" className="mt-2 text-xs text-negative">
            {refusal}
          </p>
        ) : null}
        <div className="mt-4 max-h-96 overflow-y-auto">
          {KINDS.map((group) => {
            const rows = items.filter((one) => one.kind === group.value);
            if (rows.length === 0) return null;
            return (
              <div key={group.value} className="mt-3 first:mt-0">
                <h3 className="text-xs text-muted">{group.label}（{rows.length}）</h3>
                <ul className="mt-1 divide-y divide-rule">
                  {rows.map((rule) => (
                    <li key={rule.id} className="flex flex-wrap items-center gap-2 py-1.5 text-sm">
                      <label className="flex min-w-0 flex-1 items-center gap-2">
                        <input type="checkbox" checked={rule.on} onChange={(event) => void act('PATCH', `/api/rules/${rule.id}`, { on: event.target.checked })} />
                        <span className={rule.on ? '' : 'line-through text-muted'}>{rule.pattern}</span>
                        {rule.builtin ? <span className="text-xs text-muted">内置</span> : null}
                      </label>
                      <span className="text-xs text-muted tabular-nums">
                        命中 {rule.hits} · 确认 {rule.confirmed} · 误报 {rule.falseAlarms}
                      </span>
                      {!rule.builtin ? (
                        <button type="button" className={secondaryButton} onClick={() => void act('DELETE', `/api/rules/${rule.id}`)}>
                          删
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
        <form
          className="mt-4 border-t border-rule pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            void trySentence();
          }}
        >
          <label htmlFor="rule-try" className="text-xs text-muted">
            试一句话（只跑规则，不送模型）
          </label>
          <textarea id="rule-try" rows={2} value={text} maxLength={5000} onChange={(event) => setText(event.target.value)} className="mt-1 w-full rounded-control border border-rule bg-surface p-2 text-sm" />
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={direct} onChange={(event) => setDirect(event.target.checked)} />
              当作直发我的
            </label>
            <button type="submit" className={secondaryButton} disabled={text.trim() === ''}>
              试
            </button>
            {tried !== null ? (
              <span className="text-sm">
                分数 {tried.score.toFixed(2)}，{tried.clue ? '有线索' : '没有线索'}
                {tried.hits.length > 0 ? `；命中 ${tried.hits.map((hit) => hit.pattern).join('、')}` : ''}
                {tried.due !== null ? `；截止 ${tried.due.text}` : '；没读出截止'}
              </span>
            ) : null}
          </div>
        </form>
      </Panel>
    </Section>
  );
}

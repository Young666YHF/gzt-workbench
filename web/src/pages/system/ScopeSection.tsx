import { useState } from 'react';
import { useApi, useChange } from '../../lib/useApi.ts';
import type { TodoSettings } from '../../lib/todos.ts';
import { scopeChange } from '../../lib/todos.ts';
import { ChannelTag } from '../../shell/parts.tsx';
import { Panel, Section } from '../../shell/Section.tsx';
import { primaryButton } from '../../shell/styles.ts';

/**
 * The conversations the to-do finder never reads: the twenty busiest of the last thirty days, with the ones the
 * owner left out ticked. Muted conversations and the notice boxes of applications are never read anyway.
 * Since 2026-12-22 the asking page leaves the same conversations out: what is not sent to the finding is not sent
 * for a question or a summary either.
 */
export function ScopeSection() {
  const settings = useApi<TodoSettings>('/api/system/todo');
  const change = useChange();
  const [excluded, setExcluded] = useState<number[] | null>(null);
  const chosen = excluded ?? settings.data?.excluded ?? [];
  const toggle = (id: number, on: boolean) => {
    const next = on ? [...chosen, id] : chosen.filter((one) => one !== id);
    setExcluded(next);
  };
  return (
    <Section title="不抽待办的会话" description="勾上的会话不抽待办，也不进问答；消息照样进信息页和搜索。静音的会话、应用通知类会话本来就不抽、也不进问答。">
      <Panel>
        {settings.data === null ? (
          <p className="text-sm text-muted">正在读取。</p>
        ) : (
          <>
            <ul className="divide-y divide-rule">
              {settings.data.conversations.map((conversation) => (
                <li key={conversation.id} className="flex items-center gap-3 py-1.5 text-sm">
                  <label className="flex min-w-0 flex-1 items-center gap-2">
                    <input type="checkbox" checked={chosen.includes(conversation.id)} onChange={(event) => toggle(conversation.id, event.target.checked)} />
                    <ChannelTag channel={conversation.channel} />
                    <span className="min-w-0 truncate">{conversation.title}</span>
                  </label>
                  <span className="shrink-0 text-xs text-muted tabular-nums">{conversation.messages} 条</span>
                </li>
              ))}
              {settings.data.conversations.length === 0 ? <p className="text-sm text-muted">最近三十天还没有消息。</p> : null}
            </ul>
            <div className="mt-3 flex items-center gap-3 border-t border-rule pt-3">
              <button
                type="button"
                className={primaryButton}
                onClick={() => {
                  void change.run('PATCH', '/api/system/todo', scopeChange(settings.data?.excluded ?? [], chosen)).then((outcome) => {
                    if (outcome.ok) {
                      setExcluded(null);
                      settings.reload();
                    }
                  });
                }}
              >
                保存
              </button>
              <span className="text-xs text-muted">已排除 {chosen.length} 个会话</span>
              {change.failure !== null ? <span className="text-xs text-negative">{change.failure.title}</span> : null}
            </div>
          </>
        )}
      </Panel>
    </Section>
  );
}

import { useState } from 'react';
import { Link } from 'react-router';
import { useApi, useChange, useRefreshOn } from '../../lib/useApi.ts';
import { formatDateTime, formatShortDateTime } from '../../lib/format.ts';
import { judgedWords, refusalWords, whoWords, type OthersPage, type TodoSettings, type Usage } from '../../lib/todos.ts';
import { usageWords, usableCount, type ModelsAnswer } from '../../lib/models.ts';
import { Panel, Section } from '../../shell/Section.tsx';
import { BlockError, Loading } from '../../shell/States.tsx';
import { ChannelTag } from '../../shell/parts.tsx';
import { primaryButton, secondaryButton } from '../../shell/styles.ts';
import { ModelsSection } from './ModelsSection.tsx';

/**
 * The model behind the to-dos: the models the workbench may ask in their order (2026-12-21), whether a model can be
 * called, what it has cost today against the day's caps, who the model is told the recipient is and the job
 * description the prompt carries, a round asked for now, and the record of the messages judged to be somebody else's
 * business (2026-12-19). The key itself is never shown, only whether there is one.
 */

const NOT_READ = { kind: 'broken', title: '没读到这份记录', detail: '' } as const;
const NOT_READ_SETTINGS = { kind: 'broken', title: '没读到识别的设置', detail: '' } as const;

export function AiSection() {
  const usage = useApi<Usage>('/api/system/usage');
  const models = useApi<ModelsAnswer>('/api/system/models');
  const settings = useApi<TodoSettings>('/api/system/todo');
  const others = useApi<OthersPage>('/api/system/todo-others');
  const change = useChange();
  const [role, setRole] = useState<string | null>(null);
  const [othersShown, setOthersShown] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const data = usage.data;
  // What becomes of the models is told as it happens: a run passed one over, another page changed the list. The list
  // and what depends on it are read again.
  useRefreshOn('ai.models', () => {
    models.reload();
    usage.reload();
  });

  const patch = async (body: Record<string, unknown>) => {
    const result = await change.run('PATCH', '/api/system/todo', body);
    setRefusal(result.ok ? null : refusalWords(result.error) ?? `${result.failure.title}：${result.failure.detail}`);
    if (result.ok) {
      settings.reload();
      usage.reload();
    }
  };

  return (
    <Section
      title="大模型"
      description="规则先筛一遍，够像待办的才送模型。每天的调用和 token 都有上限，超了就只用规则；正文只在这台电脑和模型服务之间走。"
      action={
        <button
          type="button"
          className={secondaryButton}
          aria-busy={change.busy}
          onClick={() => {
            void change.run<{ scored: number; sent: number; made: number }>('POST', '/api/system/todo-run', {}).then((result) => {
              if (result.ok) {
                setOutcome(`这一轮新打分 ${result.data.scored} 条，送模型 ${result.data.sent} 次，新待办 ${result.data.made} 条。`);
                setRefusal(null);
                usage.reload();
                models.reload();
              } else {
                setRefusal(refusalWords(result.error) ?? `${result.failure.title}：${result.failure.detail}`);
              }
            });
          }}
        >
          现在跑一轮
        </button>
      }
    >
      <Panel>
        {data === null ? (
          <p className="text-sm text-muted">正在读取。</p>
        ) : (
          <>
            <p className="text-sm">{usageWords(data.state, models.data ? usableCount(models.data.models) : null)}</p>
            {/* The list of the models: each one's state, and what can be done about it. The usage follows any change of it. */}
            <ModelsSection read={models} onChanged={() => usage.reload()} />
            <dl className="mt-3 grid grid-cols-2 gap-3 text-sm @min-[30rem]:grid-cols-4">
              <div>
                <dt className="text-xs text-muted">今天调用</dt>
                <dd className="mt-1 tabular-nums">{data.today.calls} / {data.caps.calls} 次</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">今天 token</dt>
                <dd className="mt-1 tabular-nums">{data.today.tokens} / {data.caps.tokens}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">送审条数</dt>
                <dd className="mt-1 tabular-nums">{data.today.items} 条</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">上次调用</dt>
                <dd className="mt-1 text-xs">{data.lastCallAt === null ? '还没有' : formatDateTime(data.lastCallAt)}</dd>
              </div>
            </dl>
            {data.lastError !== '' ? <p className="mt-3 text-xs text-negative">最近一次出错：{data.lastError}</p> : null}
            <div className="mt-4 flex flex-col gap-2 border-t border-rule pt-3">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={settings.data?.aiOn ?? true} onChange={(event) => void patch({ aiOn: event.target.checked })} />
                用大模型识别待办（关了就只有规则）
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={settings.data?.autoConfirm ?? false} onChange={(event) => void patch({ autoConfirm: event.target.checked })} />
                高置信的直接进进行中，不等我确认（默认关）
              </label>
              {/* Nothing is said of the recipient until the settings are read: "not recorded" would be untrue meanwhile, and untrue for good if the reading failed. */}
              {settings.failed ? (
                <BlockError failure={settings.failure ?? NOT_READ_SETTINGS} onRetry={settings.reload} />
              ) : settings.data === null ? (
                <p className="mt-2 text-xs leading-5 text-muted">正在读取。</p>
              ) : (
                <p className="mt-2 text-xs leading-5 text-muted">
                  {whoWords(settings.data.who)}
                  。姓名和部门是各渠道同步时认出来的本人账号，不用在这里填；模型读每条消息时，连同你的岗位说明和这条消息所在会话的名字一起看。
                </p>
              )}
              <label htmlFor="job-role" className="mt-2 text-xs text-muted">
                你的岗位说明（最多 500 字，随消息一起给模型，用来判断该不该你办、是不是派给你的）
              </label>
              <textarea
                id="job-role"
                rows={3}
                maxLength={500}
                value={role ?? settings.data?.role ?? ''}
                onChange={(event) => setRole(event.target.value)}
                className="rounded-control border border-rule bg-surface p-2 text-sm"
              />
              <div className="flex items-center gap-3">
                <button type="button" className={primaryButton} onClick={() => void patch({ role: role ?? settings.data?.role ?? '' })}>
                  保存岗位说明
                </button>
                {outcome !== null ? <span className="text-xs text-muted">{outcome}</span> : null}
              </div>
              {/* What the model judged to be somebody else's business is kept as a record and made no to-do of. It is folded away: it is looked into when something is missing from the to-dos, not every day. */}
              <div className="mt-4 border-t border-rule pt-3">
                <button type="button" className={secondaryButton} aria-expanded={othersShown} onClick={() => setOthersShown((was) => !was)}>
                  被判为别人的事
                </button>
                <p className="mt-2 text-xs leading-5 text-muted">
                  模型判断一件事是交给别人办的，就不进待确认，只留一条记录，这里是最新的 50 条。判错了，到那个会话的消息详情里可以由此新建待办。
                </p>
                {othersShown ? (
                  others.failed ? (
                    <BlockError failure={others.failure ?? NOT_READ} onRetry={others.reload} />
                  ) : others.data === null ? (
                    <Loading rows={2} label="读取中" />
                  ) : others.data.items.length === 0 ? (
                    <p className="mt-3 text-sm text-muted">还没有这样的记录。</p>
                  ) : (
                    <ul className="mt-3 divide-y divide-rule">
                      {others.data.items.map((one) => (
                        <li key={one.messageId} className="py-2.5">
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                            <ChannelTag channel={one.channel} />
                            <Link to={`/c/${one.conversationId}`} className="underline underline-offset-4">
                              {one.conversationTitle}
                            </Link>
                            <span>{one.senderName}</span>
                            <span>{formatShortDateTime(one.sentAt)}</span>
                          </div>
                          <p className="mt-1 text-sm leading-6">{one.text}</p>
                          <p className="mt-1 text-sm leading-6">
                            {judgedWords(one)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )
                ) : null}
              </div>
{refusal !== null ? (
                <p role="alert" className="text-xs text-negative">
                  {refusal}
                </p>
              ) : null}
            </div>
          </>
        )}
      </Panel>
    </Section>
  );
}

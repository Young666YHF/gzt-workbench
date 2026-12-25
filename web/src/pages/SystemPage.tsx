import { useState, type ReactNode } from 'react';
import { apiPost } from '../lib/api.ts';
import { formatClock, formatDateTime, formatShortDateTime, formatUptime } from '../lib/format.ts';
import { useSession } from '../lib/session.tsx';
import { failureNotice, sessionEnded } from '../lib/failure.ts';
import {
  auditActionLabel,
  auditDetail,
  auditTarget,
  describeEntrance,
  describeMemory,
  summarizeAudit,
  type AuditEntry,
  type AuditResponse,
  type Status,
} from '../lib/system.ts';
import { useApi, type ApiState } from '../lib/useApi.ts';
import { PageHeader } from '../shell/PageHeader.tsx';
import { Panel, Section } from '../shell/Section.tsx';
import { secondaryButton } from '../shell/styles.ts';
import { ChannelsSection } from './system/ChannelsSection.tsx';
import { AiSection } from './system/AiSection.tsx';
import { RulesSection } from './system/RulesSection.tsx';
import { ScopeSection } from './system/ScopeSection.tsx';

/** Rows shown before the rest is asked for. */
const FIRST_ROWS = 12;

const BAR = 'rounded-control bg-raised';
const DASH = <span className="text-muted">—</span>;

export function SystemPage() {
  const status = useApi<Status>('/api/system/status');
  const audit = useApi<AuditResponse>('/api/system/audit?limit=50');
  const reads = [status, audit];
  const stamps = reads.map((read) => read.updatedAt).filter((stamp): stamp is number => stamp !== null);
  const stamp = stamps.length === 0 ? null : Math.max(...stamps);
  // A refresh that failed while older data is still on screen says so, once, above everything.
  const stale = reads.some((read) => read.failed && read.data !== null);
  const summary = audit.data && audit.data.entries.length > 0 ? summarizeAudit(audit.data.entries) : null;

  const reloadAll = () => {
    status.reload();
    audit.reload();
  };

  return (
    <>
      <PageHeader title="系统">
        <div className="flex items-center gap-3">
          {stamp !== null && <span className="text-xs text-muted">{formatClock(stamp)} 更新</span>}
          <button type="button" onClick={reloadAll} className={secondaryButton}>
            刷新
          </button>
        </div>
      </PageHeader>
      {stale && (
        <div role="status" className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <span>有内容没能更新，现在显示的是上一次读到的。</span>
          <button type="button" onClick={reloadAll} className={secondaryButton}>
            重试
          </button>
        </div>
      )}
      <Section title="运行" description="工作台进程从启动到现在的情况。">
        <Panel>
          <StatusFacts read={status} />
        </Panel>
      </Section>
      <ChannelsSection read={status} />
      <AiSection />
      <RulesSection />
      <ScopeSection />
      <Section title="入口与会话" description="工作台只在这台电脑上打开，要口令才能进。">
        <Panel>
          <EntranceFacts read={status} />
        </Panel>
      </Section>
      <Section
        title="审计"
        description="登录、下线、改口令、下载附件，还有通道同步的出错和恢复，都记在这里，按月存在本机。最多显示最近 50 条。"
        aside={summary && audit.data && (
          <p className="mt-4 text-sm leading-5">
            这 {audit.data.entries.length} 条里登录成功 {summary.logins} 次，登录失败 {summary.failures} 次。
          </p>
        )}
      >
        <Panel>
          <AuditList read={audit} />
        </Panel>
      </Section>
    </>
  );
}

/** What a block says while it waits, or after its read failed. */
function Pending({ read, shape, message }: { read: ApiState<unknown>; shape: 'facts' | 'rows' | 'table'; message: string }) {
  if (read.failed) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
        <span>{message}</span>
        <button type="button" onClick={read.reload} className={secondaryButton}>
          重试
        </button>
      </div>
    );
  }
  // The layout as it will be, each value a flat grey bar of its own size.
  if (shape === 'facts') {
    return (
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-control bg-border @2xl:grid-cols-3">
        {[0, 1, 2].map((cell) => (
          <div key={cell} className="bg-surface p-4">
            <div className={`${BAR} h-5 w-10`} />
            <div className={`${BAR} mt-2 h-10 w-28`} />
            <div className={`${BAR} mt-2 h-4 w-40`} />
          </div>
        ))}
      </div>
    );
  }
  if (shape === 'rows') {
    return (
      <div>
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex h-11 items-center justify-between">
            <div className={`${BAR} h-4 w-14`} />
            <div className={`${BAR} h-4 w-10`} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div>
      <div className="flex h-9 items-center gap-6">
        {[0, 1, 2, 3].map((cell) => (
          <div key={cell} className={`${BAR} hidden h-4 w-14 @2xl:block`} />
        ))}
      </div>
      {[0, 1, 2, 3, 4].map((row) => (
        <div key={row} className="flex h-11 items-center gap-6 border-t border-rule">
          <div className={`${BAR} h-4 w-32`} />
          <div className={`${BAR} hidden h-4 w-14 @2xl:block`} />
          <div className={`${BAR} h-4 w-24`} />
        </div>
      ))}
    </div>
  );
}

function StatusFacts({ read }: { read: ApiState<Status> }) {
  if (!read.data) return <Pending read={read} shape="facts" message="没能读到运行状态。" />;
  const status = read.data;
  const memory = describeMemory(status.memwatch, status.rssMb, status.limits.memWarnMb, status.limits.memExitMb);
  return (
    <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-control bg-border @2xl:grid-cols-3">
      <Fact label="版本" value={status.version} notes={[`Node ${status.node}`]} />
      <Fact
        label="已运行"
        value={formatUptime(status.uptimeSec)}
        notes={[`${formatShortDateTime(status.startedAt)} 启动`, `运行满 ${status.limits.uptimeDays} 天重启一次`]}
      />
      <div className="bg-surface p-4">
        <dt className="text-sm text-muted">内存</dt>
        <dd className="mt-1 text-[30px] leading-10 whitespace-nowrap">
          {status.rssMb}
          <span className="ml-1 text-sm text-muted">MB</span>
        </dd>
        <dd className="mt-2">
          <progress
            max={status.limits.memWarnMb}
            value={status.rssMb}
            aria-label="内存占用，满格是告警线"
            className="block h-1.5 w-full"
          />
          <span className={`mt-1.5 block text-xs leading-4 ${memory.tone === 'ok' ? 'text-muted' : 'text-negative'}`}>{memory.note}</span>
        </dd>
      </div>
    </dl>
  );
}

function Fact({ label, value, notes }: { label: string; value: string; notes: string[] }) {
  return (
    <div className="bg-surface p-4">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mt-1 text-[30px] leading-10 whitespace-nowrap">{value}</dd>
      {notes.map((note) => (
        <dd key={note} className="mt-1 text-xs leading-4 text-muted">
          {note}
        </dd>
      ))}
    </div>
  );
}

function EntranceFacts({ read }: { read: ApiState<Status> }) {
  const { csrfToken, refresh } = useSession();
  const [leaving, setLeaving] = useState<'idle' | 'leaving'>('idle');
  // What is said of a logout that did not come, in the words of its cause; '' when nothing is.
  const [notLeft, setNotLeft] = useState('');

  if (!read.data) return <Pending read={read} shape="rows" message="没能读到入口状态。" />;
  const entrance = describeEntrance(read.data.entrance);

  async function logout() {
    // A press that comes while one is on its way is ignored; the button keeps the focus.
    if (leaving === 'leaving') return;
    setLeaving('leaving');
    setNotLeft('');
    try {
      await apiPost('/api/auth/logout', {}, csrfToken);
    } catch (err) {
      // A session that is gone already is not a logout that failed: the page goes on to what the server now says of this browser.
      if (sessionEnded(err)) {
        await refresh();
        return;
      }
      // Said as any failed call is, with how long to wait when the workbench says so.
      setNotLeft(`没能退出：${failureNotice(err)}`);
      setLeaving('idle');
      return;
    }
    setLeaving('idle');
    await refresh();
  }

  return (
    <>
      <dl className="divide-y divide-rule">
        <Row label="公网入口" value={entrance.entrance} />
        <Row label="维护模式" value={entrance.maintenance} />
        <Row label="口令" value={read.data.account.hasPassword ? '已设置' : '未设置'} />
      </dl>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" onClick={logout} aria-disabled={leaving === 'leaving' || undefined} aria-busy={leaving === 'leaving'} className={secondaryButton}>
          退出登录
        </button>
        {notLeft !== '' && (
          <span role="alert" className="text-sm text-negative">
            {notLeft}
          </span>
        )}
      </div>
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex h-11 items-center justify-between gap-4">
      <dt className="text-sm">{label}</dt>
      <dd className="text-sm">{value}</dd>
    </div>
  );
}

function AuditList({ read }: { read: ApiState<AuditResponse> }) {
  const [expanded, setExpanded] = useState(false);
  if (!read.data) return <Pending read={read} shape="table" message="没能读到操作记录。" />;
  const entries = read.data.entries;
  const shown = expanded ? entries : entries.slice(0, FIRST_ROWS);
  const hidden = entries.length - shown.length;

  return (
    <>
      {entries.length === 0 ? (
        <p className="text-sm text-muted">还没有记录。</p>
      ) : (
        <>
          <table className="hidden w-full text-sm @2xl:table">
            <thead>
              <tr className="text-xs text-muted">
                <th scope="col" className="h-9 pr-4 text-left font-normal">时间</th>
                <th scope="col" className="pr-4 text-left font-normal">操作</th>
                <th scope="col" className="pr-4 text-left font-normal">对象</th>
                <th scope="col" className="pr-4 text-left font-normal">来源</th>
                <th scope="col" className="text-left font-normal">详情</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-rule">
              {shown.map((entry) => (
                <tr key={entry.id} className="h-11">
                  <td className="pr-4 whitespace-nowrap">{formatDateTime(entry.at)}</td>
                  <td className="pr-4 whitespace-nowrap">{auditActionLabel(entry.action)}</td>
                  <td className="pr-4">{cell(auditTarget(entry.action, entry.target))}</td>
                  <td className="pr-4 whitespace-nowrap">{entry.ip}</td>
                  <td className="whitespace-nowrap">{cell(auditDetail(entry.detail, entry.action))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="divide-y divide-rule @2xl:hidden">
            {shown.map((entry) => (
              <AuditItem key={entry.id} entry={entry} />
            ))}
          </ul>
        </>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3 text-xs text-muted">
        <span>共 {entries.length} 条</span>
        {hidden > 0 && (
          <button type="button" onClick={() => setExpanded(true)} className={secondaryButton}>
            显示其余 {hidden} 条
          </button>
        )}
        {expanded && entries.length > FIRST_ROWS && (
          <button type="button" onClick={() => setExpanded(false)} className={secondaryButton}>
            只看最近 {FIRST_ROWS} 条
          </button>
        )}
      </div>
    </>
  );
}

/** One entry on a narrow screen: what and when on the first line, where and what else on the second. */
function AuditItem({ entry }: { entry: AuditEntry }) {
  const rest = [
    { text: entry.ip },
    { text: auditTarget(entry.action, entry.target) },
    { text: auditDetail(entry.detail, entry.action) },
  ].filter((part) => part.text !== '');
  return (
    <li className="py-3">
      <div className="flex items-baseline justify-between gap-4">
        <span className="text-sm">{auditActionLabel(entry.action)}</span>
        <span className="text-sm whitespace-nowrap">{formatDateTime(entry.at)}</span>
      </div>
      {rest.length > 0 && (
        <p className="mt-0.5 text-xs leading-5 text-muted">
          {rest.map((part, index) => (
            // Each part may wrap: one of them can be long (what was downloaded, of which message), and kept on one line it made the page wider than a phone.
            <span key={index} className="break-words">
              {index > 0 && ' · '}
              {part.text}
            </span>
          ))}
        </p>
      )}
    </li>
  );
}

/** A value that is not there is a grey dash, never a blank. */
function cell(value: string): ReactNode {
  return value === '' ? DASH : value;
}

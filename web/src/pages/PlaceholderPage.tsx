import { Link } from 'react-router';
import { EmptyState, Panel, Section } from '../shell/Section.tsx';
import { PageHeader } from '../shell/PageHeader.tsx';
import { secondaryButton } from '../shell/styles.ts';

const SYSTEM = { to: '/system', label: '去系统页看运行状态' };

/** A page whose content arrives with a later version: its name, what it will hold, and one way on. */
function PlaceholderPage({ title, block, lead, empty, action }: { title: string; block: string; lead: string; empty: string; action: { to: string; label: string } }) {
  return (
    <>
      <PageHeader title={title} />
      <Section title={block} description={lead}>
        <Panel>
          <EmptyState action={<Link to={action.to} className={secondaryButton}>{action.label}</Link>}>{empty}</EmptyState>
        </Panel>
      </Section>
    </>
  );
}

export function TodosPage() {
  return (
    <PlaceholderPage
      title="待办"
      block="待办清单"
      lead="待办从三个渠道的消息里识别出来，分逾期、今天、本周三档，拿不准的先放在待确认里。"
      empty="待办识别还没有做，这一版没有待办。"
      action={SYSTEM}
    />
  );
}

export function NotFoundPage() {
  return (
    <PlaceholderPage
      title="没有这一页"
      block="地址可能不对"
      lead="这一版有看板、待办、信息、搜索、问答、分类、联系人和系统页。"
      empty="从导航重新进。"
      action={{ to: '/', label: '回到看板' }}
    />
  );
}

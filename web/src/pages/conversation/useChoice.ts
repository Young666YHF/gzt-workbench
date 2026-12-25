import { useCallback, useState } from 'react';
import { failureNotice, sessionEnded } from '../../lib/failure.ts';
import type { Conversation, ConversationDetail } from '../../lib/types.ts';
import { NO_ANSWER } from '../../lib/topics.ts';
import { useApi, useChange, type ApiState } from '../../lib/useApi.ts';
import { useInbox } from '../inbox/InboxContext.tsx';

/**
 * What the owner chooses for a conversation: whether it is pinned, whether
 * it is muted, and its category. Each choice saves itself as it is made.
 * Where the conversation stands in a list follows from these choices, so the
 * list of the inbox is read again from its first page after a change (when
 * the page stands inside the inbox).
 */

/** What may be chosen for a conversation, as the workbench takes it. */
export type Choice = { pinned?: 0 | 1; muted?: 0 | 1; categoryId?: number | null };

export type Choices = {
  /** What the workbench says of the conversation. */
  detail: ApiState<ConversationDetail>;
  /** The conversation, with what the owner chose since it was read on top of what the workbench said. */
  conversation: Conversation | null;
  /** Whether a choice is on its way. */
  busy: boolean;
  /** What is said of a choice that was not saved; '' when nothing is. */
  notice: string;
  save: (what: Choice) => Promise<void>;
};

export function useChoice(id: number): Choices {
  const inbox = useInbox();
  const detail = useApi<ConversationDetail>(`/api/conversations/${id}`);
  const change = useChange();
  const [chosen, setChosen] = useState<Conversation | null>(null);
  const [notice, setNotice] = useState('');

  const save = useCallback(
    async (what: Choice) => {
      // One choice at a time: the switches are not disabled while one is on its way (they would give up the focus), so a press that comes meanwhile is ignored here.
      if (change.busy) return;
      setNotice('');
      const answer = await change.run<{ conversation: Conversation }>('PATCH', `/api/conversations/${id}`, what);
      if (answer.ok) {
        setChosen(answer.data.conversation);
        inbox?.reload();
        return;
      }
      if (answer.failure.kind !== 'network') {
        // Said as any failed call is, with how long to wait when the workbench says so. A session that ended is not said: the sign-in page is on its way.
        if (!sessionEnded(answer.error)) setNotice(`没能保存：${failureNotice(answer.error)}`);
        return;
      }
      // No answer came, and the workbench may have saved it or not: what it has is read again and shown, and that is said.
      setChosen(null);
      detail.reload();
      setNotice(NO_ANSWER);
    },
    [change, detail, id, inbox],
  );

  return { detail, conversation: chosen ?? detail.data?.conversation ?? null, busy: change.busy, notice, save };
}

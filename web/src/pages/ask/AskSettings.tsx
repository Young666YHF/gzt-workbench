import { useId, useState, type FormEvent, type RefObject } from 'react';
import { ASK_RANGES, DEFAULT_SETTINGS, tooLong, type AskSettings } from '../../lib/ask.ts';
import { useChange } from '../../lib/useApi.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { primaryButton, secondaryButton, sentenceLink } from '../../shell/styles.ts';

/**
 * The settings of the asking page (2026-12-22), in a sheet at the right: the format a summary is written by. Since
 * 2026-12-28 that is the one setting: the page no longer has an allowance for a day. Only what was changed is sent;
 * what is filled in wrongly is said once above the buttons, and nothing is sent.
 */

/** A box of several rows: the look of a field, without its height fixed to one line (its rows say how tall it is). */
const BOX = 'min-h-11 w-full rounded-control border border-rule bg-surface px-3 py-2 text-sm md:min-h-9 md:py-1.5';
const LABEL = 'block text-sm';
const WRONG_WORDS = `填得不对：格式不超过 ${ASK_RANGES.format} 字，不能是空的。`;

export function AskSettings({ settings, onClose, closeTo, onSaved }: { settings: AskSettings; onClose: () => void; closeTo: RefObject<HTMLElement | null>; onSaved: () => void }) {
  const change = useChange();
  const [format, setFormat] = useState(settings.format);
  const [wrong, setWrong] = useState(false);
  const id = useId();

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (format.trim() === '' || tooLong(format, ASK_RANGES.format)) {
      setWrong(true);
      return;
    }
    // Only what was changed is sent; nothing at all where the format is as it was.
    if (format === settings.format) {
      onClose();
      return;
    }
    const outcome = await change.run<{ settings: AskSettings }>('PATCH', '/api/ask/settings', { format });
    if (!outcome.ok) return;
    onSaved();
    onClose();
  };

  return (
    <Dialog label="问答设置" labelShown side onClose={onClose} closeTo={closeTo}>
      <form onSubmit={(event) => void save(event)} noValidate className="flex flex-col gap-3 px-4 pt-1 pb-4">
        <div>
          <label htmlFor={`${id}-format`} className={LABEL}>
            总结的格式（{ASK_RANGES.format} 字以内，只管形式）
          </label>
          <textarea id={`${id}-format`} rows={6} value={format} onChange={(event) => setFormat(event.target.value)} className={`${BOX} mt-1 resize-y leading-6`} />
          <button type="button" onClick={() => setFormat(DEFAULT_SETTINGS.format)} className={`${sentenceLink} mt-1 text-sm`}>
            恢复默认
          </button>
        </div>
        {/* What was filled in wrongly, or what the workbench refused: once, above the buttons. */}
        {wrong && (
          <p role="alert" className="text-xs leading-5 text-negative">
            {WRONG_WORDS}
          </p>
        )}
        {change.failure !== null && (
          <p role="alert" className="text-xs leading-5 text-negative">
            {change.failure.title}
          </p>
        )}
        <div className="flex gap-2">
          <button type="submit" aria-disabled={change.busy || undefined} className={primaryButton}>
            保存
          </button>
          <button type="button" onClick={onClose} className={secondaryButton}>
            取消
          </button>
        </div>
      </form>
    </Dialog>
  );
}

import { useId, useState, type FormEvent, type RefObject } from 'react';
import { ASK_RANGES, DEFAULT_SETTINGS, TEN_THOUSAND, tooLong, type AskSettings } from '../../lib/ask.ts';
import { useChange } from '../../lib/useApi.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { primaryButton, secondaryButton, sentenceLink } from '../../shell/styles.ts';

/**
 * The settings of the asking page (2026-12-22), in a sheet at the right: how many turns may be asked in a day, how
 * many tokens may be spent, and the format a summary is written by. Only what was changed is sent; what is filled in
 * wrongly is said once above the buttons, and nothing is sent.
 */

const FIELD = 'h-11 w-full rounded-control border border-rule bg-surface px-3 text-sm md:h-9';
/** A box of several rows: the look of a field, without its height fixed to one line (its rows say how tall it is). */
const BOX = 'min-h-11 w-full rounded-control border border-rule bg-surface px-3 py-2 text-sm md:min-h-9 md:py-1.5';
const LABEL = 'block text-sm';
const WRONG_WORDS = `填得不对：每天轮数是 ${ASK_RANGES.dailyAsks[0]} 到 ${ASK_RANGES.dailyAsks[1]} 的整数，token 是 ${ASK_RANGES.dailyTokens[0]} 到 ${ASK_RANGES.dailyTokens[1]} 的整数（万），格式不超过 ${ASK_RANGES.format} 字，不能是空的。`;

/** Whether a text is a whole number from the least to the most. */
const whole = (text: string, least: number, most: number) => /^\d+$/u.test(text.trim()) && Number(text) >= least && Number(text) <= most;

export function AskSettings({ settings, onClose, closeTo, onSaved }: { settings: AskSettings; onClose: () => void; closeTo: RefObject<HTMLElement | null>; onSaved: () => void }) {
  const change = useChange();
  const [asks, setAsks] = useState(String(settings.dailyAsks));
  const [tokens, setTokens] = useState(String(settings.dailyTokens / TEN_THOUSAND));
  const [format, setFormat] = useState(settings.format);
  const [wrong, setWrong] = useState(false);
  const id = useId();

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const sound = whole(asks, ASK_RANGES.dailyAsks[0], ASK_RANGES.dailyAsks[1]) && whole(tokens, ASK_RANGES.dailyTokens[0], ASK_RANGES.dailyTokens[1]) && format.trim() !== '' && !tooLong(format, ASK_RANGES.format);
    if (!sound) {
      setWrong(true);
      return;
    }
    // Only what was changed is sent.
    const patch: Partial<AskSettings> = {};
    if (Number(asks) !== settings.dailyAsks) patch.dailyAsks = Number(asks);
    if (Number(tokens) * TEN_THOUSAND !== settings.dailyTokens) patch.dailyTokens = Number(tokens) * TEN_THOUSAND;
    if (format !== settings.format) patch.format = format;
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    const outcome = await change.run<{ settings: AskSettings }>('PATCH', '/api/ask/settings', patch);
    if (!outcome.ok) return;
    onSaved();
    onClose();
  };

  return (
    <Dialog label="问答设置" labelShown side onClose={onClose} closeTo={closeTo}>
      <form onSubmit={(event) => void save(event)} noValidate className="flex flex-col gap-3 px-4 pt-1 pb-4">
        <div>
          <label htmlFor={`${id}-asks`} className={LABEL}>
            每天最多问几轮（默认 {DEFAULT_SETTINGS.dailyAsks}）
          </label>
          <input id={`${id}-asks`} type="number" inputMode="numeric" min={ASK_RANGES.dailyAsks[0]} max={ASK_RANGES.dailyAsks[1]} value={asks} onChange={(event) => setAsks(event.target.value)} className={`${FIELD} mt-1`} />
        </div>
        <div>
          <label htmlFor={`${id}-tokens`} className={LABEL}>
            每天最多用多少万 token（默认 {DEFAULT_SETTINGS.dailyTokens / TEN_THOUSAND}）
          </label>
          <input id={`${id}-tokens`} type="number" inputMode="numeric" min={ASK_RANGES.dailyTokens[0]} max={ASK_RANGES.dailyTokens[1]} value={tokens} onChange={(event) => setTokens(event.target.value)} className={`${FIELD} mt-1`} />
        </div>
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

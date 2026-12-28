import { Fragment, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useChange, useMinuteRefresh, type ApiState } from '../../lib/useApi.ts';
import {
  askRestWords,
  cleanKey,
  FROM_FILE_WORDS,
  LAST_CHANGES_WORDS,
  MODEL_STYLES,
  hostShown,
  isTheLastAsking,
  isTheLastUsable,
  modelRefusalWords,
  modelStateWords,
  moveTo,
  movedOrder,
  probeWords,
  sizePhrases,
  type ModelInput,
  type ModelShown,
  type ModelsAnswer,
  type ProbeAnswer,
} from '../../lib/models.ts';
import { formatShortDateTime } from '../../lib/format.ts';
import { Dialog } from '../../shell/Dialog.tsx';
import { BlockError, EmptyLine, Loading } from '../../shell/States.tsx';
import { dangerButton, primaryButton, secondaryButton } from '../../shell/styles.ts';

/**
 * The list of the models the workbench may ask, in the order it asks them (2026-12-21): of each its state, whether it
 * is on and serves the finding of to-dos and the asking page, what each answered today and how often it was passed
 * over, and what can be done about it. A key is never shown: the page says only whether there is one, and a key typed
 * here is sent once and forgotten.
 *
 * `read` is the list as the section above it read it; `onChanged` is told after each change, for what depends on the
 * list (the state of the finding as a whole).
 */

const NOT_READ = { kind: 'broken', title: '没读到模型清单', detail: '' } as const;
const DISABLES_THE_LAST = '停用以后待办识别只剩规则，直到你再启用。';
const TAKES_THE_FINDING_FROM_THE_LAST = '不再让它管待办识别以后只剩规则，直到你再勾上。';
const TAKES_THE_ASKING_FROM_THE_LAST = '去掉以后没有模型管问答，问答页就用不了，直到你再勾上。';
/** Said over the list: what the order means, and what the workbench cannot tell of the models. */
const HOW_IT_ASKS_WORDS = '从上往下问；前面的不行就换下一个，失败的越歇越久。排在前面的模型答得对不对，工作台看不出来。';

/** What stands over the page until the owner says yes: something that should be thought about first. */
type Asking = { words: string; go: () => Promise<unknown> };

export function ModelsSection({ read, onChanged }: { read: ApiState<ModelsAnswer>; onChanged: () => void }) {
  const change = useChange();
  const [now, setNow] = useState(() => Date.now());
  useMinuteRefresh(() => setNow(Date.now()));
  const [form, setForm] = useState<{ mode: 'add' } | { mode: 'edit'; model: ModelShown } | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [probes, setProbes] = useState<Record<string, ProbeAnswer>>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  // The control that opened what stands over the page: the focus comes back to it when that closes.
  const opener = useRef<HTMLElement | null>(null);
  const list = useRef<HTMLOListElement>(null);
  // A press that comes while a change is on its way is ignored; the state alone cannot tell two presses of one instant apart.
  const inFlight = useRef(false);
  const data = read.data;
  const models = data?.models ?? [];
  const busy = change.busy;

  // A press anywhere in the list is remembered by what was pressed, for the focus to come back to.
  const remember = (event: ReactMouseEvent<HTMLElement>) => {
    opener.current = (event.target as HTMLElement).closest<HTMLElement>('button, input, select, a[href]');
  };

  const act = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => {
    if (inFlight.current) return null;
    inFlight.current = true;
    try {
      const outcome = await change.run(method, path, body ?? {});
      setRefusal(outcome.ok ? null : modelRefusalWords(outcome.error) ?? `${outcome.failure.title}：${outcome.failure.detail}`);
      if (outcome.ok) {
        read.reload();
        onChanged();
      }
      return outcome;
    } finally {
      inFlight.current = false;
    }
  };

  const setEnabled = (model: ModelShown, on: boolean) => act('PATCH', `/api/system/models/${model.id}`, { enabled: on });
  const setExtract = (model: ModelShown, on: boolean) => act('PATCH', `/api/system/models/${model.id}`, { purposes: { extract: on } });
  const setAsk = (model: ModelShown, on: boolean) => act('PATCH', `/api/system/models/${model.id}`, { purposes: { ask: on } });

  const onSwitch = (on: boolean, model: ModelShown) => {
    // Switching off the only model the finding could ask leaves the rules alone: that is thought about first.
    if (!on && isTheLastUsable(models, model)) {
      setAsking({ words: DISABLES_THE_LAST, go: () => setEnabled(model, false) });
      return;
    }
    void setEnabled(model, on);
  };

  const onExtract = (on: boolean, model: ModelShown) => {
    // Taking the finding from that model leaves the rules alone just the same.
    if (!on && isTheLastUsable(models, model)) {
      setAsking({ words: TAKES_THE_FINDING_FROM_THE_LAST, go: () => setExtract(model, false) });
      return;
    }
    void setExtract(model, on);
  };

  const onAsk = (on: boolean, model: ModelShown) => {
    // Taking the asking from the last model that serves it leaves the asking page with nothing to ask: thought about first.
    if (!on && isTheLastAsking(models, model)) {
      setAsking({ words: TAKES_THE_ASKING_FROM_THE_LAST, go: () => setAsk(model, false) });
      return;
    }
    void setAsk(model, on);
  };

  const onMove = (index: number, direction: 'up' | 'down') => {
    const ids = models.map((one) => one.id);
    const target = moveTo(ids, index, direction);
    if (target === null) return;
    const go = () => act('POST', `/api/system/models/${target.id}/move`, { beforeId: target.beforeId });
    // Another model becomes the one asked last, which is never judged nor let to rest.
    if (movedOrder(ids, target.id, target.beforeId).at(-1) !== ids.at(-1)) setAsking({ words: LAST_CHANGES_WORDS, go });
    else void go();
  };

  const onRemove = async (model: ModelShown) => {
    const outcome = await act('DELETE', `/api/system/models/${model.id}`);
    // The row is gone with its buttons: the focus goes to the list, or it would fall to the page.
    if (outcome?.ok) list.current?.focus({ preventScroll: true });
  };

  const onTest = async (model: ModelShown) => {
    const outcome = await act('POST', `/api/system/models/${model.id}/test`, {});
    if (outcome?.ok) setProbes((was) => ({ ...was, [model.id]: outcome.data as ProbeAnswer }));
  };

  const submitForm = async (input: ModelInput) => {
    if (form?.mode === 'add') return (await act('POST', '/api/system/models', input))?.ok === true;
    if (form?.mode !== 'edit') return false;
    const was = form.model;
    // Only what was changed is sent; the key only if one was typed.
    const body: Record<string, unknown> = {};
    if (input.label !== was.label) body.label = input.label;
    if (input.apiStyle !== was.apiStyle) body.apiStyle = input.apiStyle;
    if (input.baseUrl !== was.baseUrl) body.baseUrl = input.baseUrl;
    if (input.model !== was.model) body.model = input.model;
    if (input.timeoutMs !== was.timeoutMs) body.timeoutMs = input.timeoutMs;
    if (input.maxTokens !== was.maxTokens) body.maxTokens = input.maxTokens;
    if (input.apiKey !== undefined) body.apiKey = input.apiKey;
    if (Object.keys(body).length === 0) return true;
    return (await act('PATCH', `/api/system/models/${was.id}`, body))?.ok === true;
  };

  const clearKey = async (model: ModelShown) => (await act('PATCH', `/api/system/models/${model.id}`, { clearKey: true }))?.ok === true;

  const closeForm = () => setForm(null);

  const said = refusal !== null ? (
    <p role="alert" className="mt-2 text-xs text-negative">
      {refusal}
    </p>
  ) : null;

  return (
    <div className="border-b border-rule pb-4" onClickCapture={remember}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="text-sm font-medium">模型与顺序</h3>
        <button
          type="button"
          className={secondaryButton}
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!inFlight.current) {
              setRefusal(null);
              setForm({ mode: 'add' });
            }
          }}
        >
          添加模型
        </button>
      </div>
      {read.failed ? (
        data !== null ? (
          <div role="status" className="mt-2 flex flex-wrap items-center gap-3 text-xs text-muted">
            <span>模型清单没有刷新成功，下面还是上次的内容。</span>
            <button type="button" onClick={read.reload} className="-my-2 h-11 px-1 text-ink underline underline-offset-4 hover:bg-active md:my-0 md:h-8">
              重试
            </button>
          </div>
        ) : (
          <div className="mt-2">
            <BlockError failure={read.failure ?? NOT_READ} onRetry={read.reload} />
          </div>
        )
      ) : data === null ? (
        <div className="mt-2">
          <Loading rows={2} label="读取模型清单" />
        </div>
      ) : (
        <>
          {data.source === 'file' ? <p className="mt-1 text-xs leading-5 text-muted">{FROM_FILE_WORDS}</p> : null}
          <p className="mt-1 text-xs leading-5 text-muted">{HOW_IT_ASKS_WORDS}</p>
          {models.length === 0 ? (
            <div className="mt-2">
              <EmptyLine>清单里没有模型。</EmptyLine>
            </div>
          ) : (
            <ol ref={list} tabIndex={-1} aria-label="模型，按问的先后排" className="mt-1 divide-y divide-rule outline-none">
              {models.map((model, index) => {
                const state = modelStateWords(model, now);
                // The asking page has a rest of its own; "ask again now" is for either.
                const askRest = askRestWords(model, now);
                const askWhy = askRest?.indexOf('（') ?? -1;
                const restingNow = state.resting || askRest !== null;
                const probe = probes[model.id];
                return (
                  <li key={model.id} className="py-3">
                    <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                      <span aria-label={`第 ${index + 1} 位`} className="w-5 shrink-0 pt-0.5 text-right text-sm tabular-nums text-muted">
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1 basis-64">
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="text-sm font-medium break-words">{model.label}</span>
                          {/* Why it rests is the one thing here that went wrong: it alone is red. */}
                          <span className="text-xs text-muted">
                            {state.text}
                            {state.reason !== null ? <span className="text-negative">（{state.reason}）</span> : null}
                          </span>
                        </div>
                        {/* A line ends between these and not inside one: how long it waits and how much it answers are each kept whole. */}
                        <p className="mt-0.5 text-xs leading-5 break-words text-muted">
                          {model.model} · {hostShown(model.baseUrl)} · {MODEL_STYLES.find((one) => one.value === model.apiStyle)?.label ?? model.apiStyle}
                          {sizePhrases(model).map((phrase) => (
                            <Fragment key={phrase}>
                              {' · '}
                              <span className="whitespace-nowrap">{phrase}</span>
                            </Fragment>
                          ))}
                        </p>
                        <p className="mt-0.5 text-sm leading-5 tabular-nums text-muted">
                          今天识别 {model.today.answered} 次，问答 {model.today.asked} 次，被跳过 {model.today.passed} 次
                          {model.lastOkAt !== null ? `；上次答话 ${formatShortDateTime(model.lastOkAt)}` : ''}
                          {model.lastFailure !== null ? `；上次被跳过 ${formatShortDateTime(model.lastFailure.at)}` : ''}
                        </p>
                        {/* Why it rests for the asking is red here as it is for the finding: that alone of the sentence. */}
                        {askRest !== null ? (
                          <p className="mt-0.5 text-xs leading-5 text-muted">
                            {askWhy > 0 ? askRest.slice(0, askWhy) : askRest}
                            {askWhy > 0 ? <span className="text-negative">{askRest.slice(askWhy)}</span> : null}
                          </p>
                        ) : null}
                        {probe !== undefined ? <p className="mt-1 text-xs leading-5">{probeWords(probe)}</p> : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-9">
                          <input type="checkbox" checked={model.purposes.extract} aria-disabled={busy || undefined} onChange={(event) => onExtract(event.target.checked, model)} />
                          管待办识别
                        </label>
                        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-9">
                          <input type="checkbox" checked={model.purposes.ask} aria-disabled={busy || undefined} onChange={(event) => onAsk(event.target.checked, model)} />
                          管问答
                        </label>
                        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-9">
                          <input type="checkbox" checked={model.enabled} aria-disabled={busy || undefined} onChange={(event) => onSwitch(event.target.checked, model)} />
                          启用
                        </label>
                        <button type="button" className={secondaryButton} disabled={index === 0} aria-disabled={busy || undefined} onClick={() => onMove(index, 'up')} aria-label={`把${model.label}上移一位`}>
                          上移
                        </button>
                        <button type="button" className={secondaryButton} disabled={index === models.length - 1} aria-disabled={busy || undefined} onClick={() => onMove(index, 'down')} aria-label={`把${model.label}下移一位`}>
                          下移
                        </button>
                        {restingNow ? (
                          <button type="button" className={secondaryButton} aria-disabled={busy || undefined} onClick={() => void act('POST', `/api/system/models/${model.id}/resume`, {})}>
                            现在再问
                          </button>
                        ) : null}
                        {/* A model without a key cannot be tested: the button cannot be asked for at all. */}
                        <button type="button" className={secondaryButton} disabled={!model.hasKey} aria-disabled={busy || undefined} onClick={() => void onTest(model)}>
                          测试
                        </button>
                        <button type="button" className={secondaryButton} aria-disabled={busy || undefined} onClick={() => {
                            setRefusal(null);
                            setForm({ mode: 'edit', model });
                          }}>
                          编辑
                        </button>
                        <button type="button" className={dangerButton} aria-disabled={busy || undefined} onClick={() => void onRemove(model)}>
                          删
                        </button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </>
      )}
      {said}

      {form !== null ? (
        <Dialog label={form.mode === 'add' ? '添加模型' : '编辑模型'} labelShown side onClose={closeForm} closeTo={opener}>
          <div className="p-4">
            <ModelForm
              model={form.mode === 'edit' ? form.model : undefined}
              busy={busy}
              refusal={refusal}
              onSubmit={submitForm}
              onClose={closeForm}
              onClearKey={form.mode === 'edit' ? () => clearKey(form.model) : undefined}
              notesTheLast={models.length > 0}
            />
          </div>
        </Dialog>
      ) : null}

      {asking !== null ? (
        <Dialog label="先确认一下" onClose={() => setAsking(null)} closeTo={opener}>
          <div className="w-full max-w-sm rounded-card bg-surface p-4">
            <p className="text-sm leading-6">{asking.words}</p>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className={primaryButton}
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (!inFlight.current) void asking.go().then(() => setAsking(null));
                }}
              >
                照做
              </button>
              <button type="button" className={secondaryButton} onClick={() => setAsking(null)}>
                算了
              </button>
            </div>
            {said}
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

/** The look of a field of the form: as tall as everything that is touched on a phone. */
const FIELD = 'h-11 w-full rounded-control border border-rule bg-surface px-3 text-sm md:h-9';
const FIELD_LABEL = 'mt-3 block text-sm';

/**
 * A model as it is added or changed. What is typed here goes with the change and is gone with the form: the browser
 * fills nothing in, and of the key it keeps no password (the field is masked by the page's style sheet, not a password
 * field, which would bring the browser's own "save this password?" along).
 */
function ModelForm({
  model,
  busy,
  refusal,
  onSubmit,
  onClose,
  onClearKey,
  notesTheLast,
}: {
  model?: ModelShown;
  busy: boolean;
  refusal: string | null;
  onSubmit: (input: ModelInput) => Promise<boolean>;
  onClose: () => void;
  onClearKey?: () => Promise<boolean>;
  /** Whether other models are in the list: one added goes after them, and so becomes the one asked last. */
  notesTheLast: boolean;
}) {
  const [value, setValue] = useState(() => ({
    label: model?.label ?? '',
    apiStyle: model?.apiStyle ?? 'anthropic',
    baseUrl: model?.baseUrl ?? '',
    model: model?.model ?? '',
    wait: model === undefined ? '60' : String(model.timeoutMs / 1000),
    // Left empty where the model's answer is not to be limited by the workbench: that is what a model added here starts with.
    size: String(model?.maxTokens ?? ''),
    key: '',
  }));
  const [wrong, setWrong] = useState<string | null>(null);
  // Whether the clearing of the key was asked for once already.
  const [sure, setSure] = useState(false);
  const put = (name: keyof typeof value) => (event: { target: { value: string } }) => setValue((was) => ({ ...was, [name]: event.target.value }));

  const submit = async () => {
    const wait = Number(value.wait);
    const typed = value.size.trim();
    const size = typed === '' ? null : Number(typed);
    if (value.baseUrl.trim() === '' || value.model.trim() === '' || !Number.isInteger(wait) || wait < 1 || (size !== null && (!Number.isInteger(size) || size < 1024))) {
      setWrong('地址、模型名、超时（秒，至少 1）和输出上限（token，至少 1024；留空就是不限制）都要填对。');
      return;
    }
    setWrong(null);
    const input: ModelInput = { label: value.label.trim(), apiStyle: value.apiStyle, baseUrl: value.baseUrl.trim(), model: value.model.trim(), timeoutMs: wait * 1000, maxTokens: size };
    // The key goes with the change only if one was typed, as the page cleans it.
    const key = cleanKey(value.key);
    if (key !== '') input.apiKey = key;
    if (await onSubmit(input)) onClose();
  };

  return (
    <form
      className="text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="model-label" className={FIELD_LABEL}>
        名字（页面上怎么叫它，留空就用模型名）
      </label>
      <input id="model-label" type="text" autoComplete="off" value={value.label} maxLength={40} onChange={put('label')} className={FIELD} />
      <label htmlFor="model-style" className={FIELD_LABEL}>
        协议
      </label>
      <select id="model-style" value={value.apiStyle} onChange={put('apiStyle')} className={FIELD}>
        {MODEL_STYLES.map((one) => (
          <option key={one.value} value={one.value}>
            {one.label}
          </option>
        ))}
      </select>
      <label htmlFor="model-address" className={FIELD_LABEL}>
        地址（https）
      </label>
      <input id="model-address" type="url" autoComplete="off" value={value.baseUrl} maxLength={2000} spellCheck={false} onChange={put('baseUrl')} className={FIELD} />
      <label htmlFor="model-name" className={FIELD_LABEL}>
        模型名
      </label>
      <input id="model-name" type="text" autoComplete="off" value={value.model} maxLength={120} spellCheck={false} onChange={put('model')} className={FIELD} />
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor="model-wait" className={FIELD_LABEL}>
            最多等几秒
          </label>
          <input id="model-wait" type="number" autoComplete="off" min={1} step={1} value={value.wait} onChange={put('wait')} className={FIELD} />
        </div>
        <div>
          <label htmlFor="model-size" className={FIELD_LABEL}>
            最多答多少 token（留空不限制）
          </label>
          <input id="model-size" type="number" autoComplete="off" min={1024} step={1} placeholder="不限" value={value.size} onChange={put('size')} className={FIELD} />
        </div>
      </div>
      <label htmlFor="model-key" className={FIELD_LABEL}>
        这个地址的 key（只写不读：{model !== undefined && model.hasKey ? '已经设置，留空就不改' : '还没有设置'}）
      </label>
      <input
        id="model-key"
        type="text"
        autoComplete="off"
        value={value.key}
        maxLength={4096}
        spellCheck={false}
        onChange={put('key')}
        className={`${FIELD} key-mask`}
      />
      {wrong !== null ? (
        <p role="alert" className="mt-2 text-xs text-negative">
          {wrong}
        </p>
      ) : null}
      {refusal !== null ? (
        <p role="alert" className="mt-2 text-xs text-negative">
          {refusal}
        </p>
      ) : null}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className={primaryButton} aria-disabled={busy || undefined} onClick={() => void submit()}>
          {model === undefined ? '添加' : '保存'}
        </button>
        <button type="button" className={secondaryButton} onClick={onClose}>
          取消
        </button>
      </div>
      {model === undefined && notesTheLast ? <p className="mt-3 text-xs leading-5 text-muted">{LAST_CHANGES_WORDS}</p> : null}
      {model !== undefined && model.hasKey ? (
        <div className="mt-4 border-t border-rule pt-3">
          {/* A key is not dropped by a slip: the first press only asks, the second clears. */}
          <button
            type="button"
            className={dangerButton}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!sure) {
                setSure(true);
                return;
              }
              void onClearKey?.().then((ok) => {
                if (ok) onClose();
                else setSure(false);
              });
            }}
          >
            {sure ? '再按一次，清除 key' : '清除 key'}
          </button>
          <p className="mt-1 text-xs leading-5 text-muted">清除以后这个模型不问，直到再填一把。记在操作记录里。</p>
        </div>
      ) : null}
    </form>
  );
}

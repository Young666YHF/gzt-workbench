/** The four kinds of words the rules look for, with what they are called on the page. */
export const KINDS = [
  { value: 'time', label: '时间词' },
  { value: 'action', label: '动作词' },
  { value: 'negation', label: '否定项' },
  { value: 'ack', label: '应答' },
] as const;

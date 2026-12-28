import type { ReactNode } from 'react';
import { plural } from '../shared/format';
import { NONE } from './text';

export const none = (text = NONE): ReactNode => <span className="att-muted">{text}</span>;
export const late = (text: string): ReactNode => <b className="att-late">{text}</b>;
export const days = (n: number | null): ReactNode => (n === null ? none() : plural(n, 'day'));
// A row has room for two lines: for text that is often too long for one.
export const wrapped = (text: string): ReactNode => (
  <span className="att-wrapped" title={text}>
    {text}
  </span>
);

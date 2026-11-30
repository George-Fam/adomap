import { describe, expect, it } from 'vitest';
import { toAppError } from './commands';

describe('toAppError', () => {
  it('keeps a structured error', () => {
    const e = { code: 'auth', message: 'nope' } as const;
    expect(toAppError(e)).toEqual(e);
  });
  it('wraps anything else as unexpected', () => {
    expect(toAppError('boom')).toEqual({ code: 'unexpected', message: 'boom' });
  });
});

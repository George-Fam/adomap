import { describe, expect, it } from 'vitest';
import { showsDone } from './doneFilter';

describe('showsDone', () => {
  it('shows done cards while the status filter is Done, else as chosen', () => {
    expect(showsDone(false, 'done')).toBe(true);
    expect(showsDone(false, 'all')).toBe(false);
    expect(showsDone(false, 'open')).toBe(false);
    expect(showsDone(true, 'all')).toBe(true);
  });
});

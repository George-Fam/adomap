import type { StatusFilter } from '../../domain/workspace';

export const DONE_BY_FILTER = 'Status filter Done already shows done cards';

export function showsDone(own: boolean, status: StatusFilter): boolean {
  return own || status === 'done';
}

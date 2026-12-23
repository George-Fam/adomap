import type { Snapshot } from '../api/generated/Snapshot';
import type { WorkItem } from '../api/generated/WorkItem';
import type { Profile } from '../api/generated/Profile';
import { noFilters } from '../domain/workspace';
import { mapOptionsFor, viewContext } from '../views/context';
import type { ReportInput } from '../views/report/data';
import { after, historyOf, profile, snapshot, sprints } from './paceProject';
import { workItem } from './workItem';

export const ASSIGNEE = 'Quillon Vexley';
export const OWNER = 'Brindle Oakhart';

export const REPORT_PROFILE = {
  ...profile,
  types: [],
  blocked_states: ['Blocked'],
  dependency_types: ['Dependency'],
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story', 'Dependency'] },
  ],
} as Profile;

// Features over `n` sprints, `each` stories a feature, one item in five done, and one of everything the report names.
export function reportItems(features: number, each: number, n: number): WorkItem[] {
  let id = 0;
  const out: WorkItem[] = [];
  for (let f = 0; f < features; f++) {
    const parent = ++id;
    out.push(workItem(parent, { item_type: 'Feature', title: `Feature${parent}`, assignee: ASSIGNEE }));
    for (let s = 0; s < each; s++) {
      const sprint = (f * each + s) % n;
      const done = sprint < 4;
      out.push(
        workItem(++id, {
          parent,
          title: `Story${id}end`,
          iteration: `P\\S${sprint + 1}`,
          points: 3,
          assignee: ASSIGNEE,
          ...(done
            ? { state: 'Closed', state_category: 'completed' as const, closed: sprints('S', n)[sprint]?.start }
            : {}),
        }),
      );
    }
  }
  const last = { iteration: `P\\S${n}`, parent: 1 };
  out.push(
    workItem(id + 1, {
      ...last,
      title: 'Held',
      state: 'Blocked',
      state_category: 'in_progress',
      assignee: ASSIGNEE,
      blocked_reason: 'No room',
    }),
    workItem(id + 2, { ...last, title: 'Outside', item_type: 'Dependency', external_owner: OWNER }),
  );
  return out;
}

export function reportInput(
  items: WorkItem[],
  o: { profile?: Profile; snapshot?: Partial<Snapshot>; sprints?: number } = {},
): ReportInput {
  const p = o.profile ?? REPORT_PROFILE;
  const s = snapshot(items, { iterations: sprints('S', o.sprints ?? 8), ...o.snapshot });
  const at = Date.parse(after(4));
  const options = mapOptionsFor(s, p, { groupLevel: 0, cardLevel: 1 });
  return {
    ctx: { ...viewContext(s, p, at / 1000, options, true), projectName: 'Demo' },
    team: null,
    fetchedAt: at / 1000,
    filters: noFilters,
    workingOnly: false,
    snoozes: {},
    now: after(4),
    history: ({ instants }) => Promise.resolve(historyOf(s, instants)),
  };
}

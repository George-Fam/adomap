import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { TeamLane } from '../api/generated/TeamLane';
import type { WorkItem } from '../api/generated/WorkItem';
import { isLinkOnly } from './linkItems';
import { ancestors } from './mapModel';

// Primary team plus five lane teams; must stay in sync with MAX_LANE_TEAMS in adomap-core.
export const MAX_LANES = 6;

export function snapshotTeams(snapshot: Snapshot): TeamLane[] {
  return snapshot.teams ?? [];
}

export function itemTeams(item: WorkItem): string[] {
  return item.teams ?? [];
}

export function primaryTeam(snapshot: Snapshot, wholeProject: boolean): string | null {
  if (wholeProject) return null;
  return snapshotTeams(snapshot)[0]?.team ?? null;
}

export function listedBy(snapshot: Snapshot, wholeProject: boolean): (item: WorkItem) => boolean {
  const main = primaryTeam(snapshot, wholeProject);
  return (item) => main === null || itemTeams(item).includes(main);
}

export function hasLanes(snapshot: Snapshot, wholeProject: boolean): boolean {
  const n = snapshotTeams(snapshot).length;
  return wholeProject ? n >= 1 : n >= 2;
}

export function listedTeam(snapshot: Snapshot, wholeProject: boolean): string | null {
  return hasLanes(snapshot, wholeProject) ? primaryTeam(snapshot, wholeProject) : null;
}

export function primaryOnly(snapshot: Snapshot, profile: Profile, wholeProject: boolean): Snapshot {
  const main = primaryTeam(snapshot, wholeProject);
  if (main === null || !hasLanes(snapshot, wholeProject)) return snapshot;
  const byId = new Map(snapshot.items.map((it) => [it.id, it]));
  const keep = new Set<number>();
  for (const it of snapshot.items) {
    if (!itemTeams(it).includes(main)) continue;
    keep.add(it.id);
    for (const a of ancestors(it, byId)) {
      if (keep.has(a.id)) break;
      keep.add(a.id);
    }
  }
  const linkOnly = isLinkOnly(profile);
  for (const it of snapshot.items) {
    if (!linkOnly(it)) continue;
    const above = [...ancestors(it, byId)].find((a) => !linkOnly(a));
    if (above && keep.has(above.id)) keep.add(it.id);
  }
  const items = snapshot.items.filter((it) => keep.has(it.id));
  const dependencies = snapshot.dependencies.filter((d) => keep.has(d.predecessor) && keep.has(d.successor));
  const crossing = snapshot.dependencies.filter((d) => keep.has(d.predecessor) !== keep.has(d.successor));
  return {
    ...snapshot,
    items,
    dependencies,
    outside_dependencies: [
      ...(snapshot.outside_dependencies ?? []).filter((d) => keep.has(d.predecessor) || keep.has(d.successor)),
      ...crossing,
    ],
  };
}

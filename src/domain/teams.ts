import type { Snapshot } from '../api/generated/Snapshot';
import type { TeamLane } from '../api/generated/TeamLane';
import type { WorkItem } from '../api/generated/WorkItem';

/** Most teams the scope picker offers at once: the primary team and five lane teams (`MAX_LANE_TEAMS`). */
export const MAX_LANES = 6;

/** The named teams of a snapshot, primary first. Absent from a snapshot cached before 0.7. */
export function snapshotTeams(snapshot: Snapshot): TeamLane[] {
  return snapshot.teams ?? [];
}

/** The selected teams whose scope matched an item. Absent from an item cached before 0.7. */
export function itemTeams(item: WorkItem): string[] {
  return item.teams ?? [];
}

/**
 * The primary team of a snapshot: the first named team, or null for the whole project
 * (`wholeProject`: the active project's team is empty) or a snapshot without teams.
 */
export function primaryTeam(snapshot: Snapshot, wholeProject: boolean): string | null {
  if (wholeProject) return null;
  return snapshotTeams(snapshot)[0]?.team ?? null;
}

/**
 * Whether the snapshot holds lanes to draw on the Roadmap: a named primary team and at least one
 * more, or the whole project and at least one team (then with an "Other" lane).
 */
export function hasLanes(snapshot: Snapshot, wholeProject: boolean): boolean {
  const n = snapshotTeams(snapshot).length;
  return wholeProject ? n >= 1 : n >= 2;
}

/**
 * The snapshot as the primary team sees it, for the views that stay on it (Map, Table, Sprint,
 * Pace, history...): the items its query returned and their parents (fetched as context), and
 * the links between those. The other lanes' items are left out. Unchanged without lanes or for
 * the whole project.
 */
export function primaryOnly(snapshot: Snapshot, wholeProject: boolean): Snapshot {
  const main = primaryTeam(snapshot, wholeProject);
  if (main === null || !hasLanes(snapshot, wholeProject)) return snapshot;
  const byId = new Map(snapshot.items.map((it) => [it.id, it]));
  const keep = new Set<number>();
  for (const it of snapshot.items) {
    if (!itemTeams(it).includes(main)) continue;
    // The item and its parents up the hierarchy (loops tolerated).
    let cur: WorkItem | undefined = it;
    while (cur && !keep.has(cur.id)) {
      keep.add(cur.id);
      cur = cur.parent === null ? undefined : byId.get(cur.parent);
    }
  }
  const items = snapshot.items.filter((it) => keep.has(it.id));
  const dependencies = snapshot.dependencies.filter((d) => keep.has(d.predecessor) && keep.has(d.successor));
  // A link to another lane's item is outside the primary team now.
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

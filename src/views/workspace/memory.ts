import type { ProjectEntry } from '../../api/generated/ProjectEntry';
import { isProvisional } from '../../domain/settings';
import type { createProjectMemory } from '../../state/projectPrefs';

/**
 * Where the workspace keeps what each project remembers (#58): `createProjectMemory` over this
 * browser's local storage in both hosts for now. Any store with the same methods fits (the web
 * extension might keep it in its own settings document one day).
 */
export type ProjectMemoryStore = ReturnType<typeof createProjectMemory>;

type Entry = Pick<ProjectEntry, 'id' | 'name'>;

/**
 * `[fromId, toId]` for each project of `before` known by a provisional id that took its GUID in
 * `after`: the provisional id is gone, a GUID new to `after` has the same name (any case). Each
 * GUID is taken once.
 */
export function renamedProjects(before: readonly Entry[], after: readonly Entry[]): Array<[string, string]> {
  const afterIds = new Set(after.map((p) => p.id));
  const beforeIds = new Set(before.map((p) => p.id));
  const fresh = after.filter((p) => !beforeIds.has(p.id) && !isProvisional(p.id));
  const out: Array<[string, string]> = [];
  for (const p of before) {
    if (!isProvisional(p.id) || afterIds.has(p.id)) continue;
    const name = p.name.toLowerCase();
    const i = fresh.findIndex((q) => q.name.toLowerCase() === name);
    const to = fresh[i];
    if (!to) continue;
    fresh.splice(i, 1);
    out.push([p.id, to.id]);
  }
  return out;
}

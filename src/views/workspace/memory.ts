import type { ProjectEntry } from '../../api/generated/ProjectEntry';
import { isProvisional } from '../../domain/settings';
import type { createProjectMemory } from '../../state/projectPrefs';

export type ProjectMemoryStore = ReturnType<typeof createProjectMemory>;

type Entry = Pick<ProjectEntry, 'id' | 'name'>;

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

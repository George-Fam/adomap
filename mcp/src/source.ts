import type { SnapshotDoc, SnapshotRequest } from './cli';
import { ToolError } from './cli';

export type Loader = (req: SnapshotRequest) => Promise<SnapshotDoc>;

/**
 * adomap-cli never writes the app cache, so after `refresh: true` a plain read would go back to
 * older data. This keeps each project's last refreshed snapshot in memory (never on disk) and
 * answers with it while the app's cache is older, or has none for that project.
 */
export function rememberRefreshes(load: Loader): Loader {
  const fresh = new Map<string, SnapshotDoc>();
  const key = (project: string | undefined): string => (project ?? '').toLowerCase();
  return async (req) => {
    const k = key(req.project);
    if (req.refresh) {
      const doc = await load(req);
      fresh.set(k, doc);
      return doc;
    }
    const kept = fresh.get(k);
    const asKept = (d: SnapshotDoc): SnapshotDoc => ({ ...d, refreshed: false });
    try {
      const doc = await load(req);
      return kept && kept.fetched_at > doc.fetched_at ? asKept(kept) : doc;
    } catch (e) {
      if (kept && e instanceof ToolError && e.message.includes('[not_found]')) return asKept(kept);
      throw e;
    }
  };
}

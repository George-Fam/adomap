import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import type { SnapshotDoc, SnapshotRequest } from './cli';
import { ToolError } from './cli';

export type Loader = (req: SnapshotRequest) => Promise<SnapshotDoc>;

// Provisional project id prefix used before a refresh learns the server GUID (docs/cli.md).
const PROVISIONAL = 'local-';

// Fall back to case-insensitive name matching when one id is still provisional and the other is a refreshed GUID.
function sameProject(a: SnapshotDoc['project'], b: SnapshotDoc['project']): boolean {
  if (a.id === b.id) return true;
  const provisional = a.id.startsWith(PROVISIONAL) || b.id.startsWith(PROVISIONAL);
  return provisional && a.name.toLowerCase() === b.name.toLowerCase();
}

function names(project: string, p: SnapshotDoc['project']): boolean {
  return project === p.id || project.toLowerCase() === p.name.toLowerCase();
}

// `adomap-cli snapshot --refresh` never writes the app cache, so keep each project's last refresh in
// memory (never on disk) and serve it while the app cache is older. Without any cached data, only fall
// back when `project` is explicit: otherwise the active project in the app may have changed.
export function rememberRefreshes(load: Loader): Loader {
  let kept: SnapshotDoc[] = [];
  const forgetOthers = (signIn: number | undefined): void => {
    kept = kept.filter((k) => k.sign_in === signIn);
  };
  const asKept = (d: SnapshotDoc): SnapshotDoc => ({ ...d, refreshed: false });
  return async (req) => {
    if (req.refresh) {
      const doc = await load(req);
      forgetOthers(doc.sign_in);
      kept = [...kept.filter((k) => !sameProject(k.project, doc.project)), doc];
      return doc;
    }
    try {
      const doc = await load(req);
      forgetOthers(doc.sign_in);
      const mine = kept.find((k) => sameProject(k.project, doc.project));
      return mine && mine.fetched_at > doc.fetched_at ? asKept(mine) : doc;
    } catch (e) {
      const project = req.project;
      const noCache = e instanceof ToolError && e.message.includes('[not_found]') && /cache/i.test(e.message);
      if (noCache) forgetOthers(e.signIn);
      const mine = noCache && project !== undefined ? kept.find((k) => names(project, k.project)) : undefined;
      if (mine) return asKept(mine);
      throw e;
    }
  };
}

export type HistoryLoader = (project: string, req: HistoryRequest) => Promise<HistoryResult>;

// Deduplicates adomap-cli history calls across the tool and its chart. Falls back from id to name
// when a refresh learnt the server GUID but the app still tracks a provisional id.
export function historyOf(
  load: HistoryLoader,
  project: SnapshotDoc['project'],
): (req: HistoryRequest) => Promise<HistoryResult> {
  const answers = new Map<string, Promise<HistoryResult>>();
  const byIdOrName = async (req: HistoryRequest): Promise<HistoryResult> => {
    try {
      return await load(project.id, req);
    } catch (e) {
      const untracked =
        e instanceof ToolError && e.message.includes('[not_found]') && /no tracked project/i.test(e.message);
      if (!untracked || project.name === project.id) throw e;
      return load(project.name, req);
    }
  };
  return (req) => {
    const key = JSON.stringify([req.iteration, req.instants]);
    let answer = answers.get(key);
    if (!answer) {
      answer = byIdOrName(req);
      answers.set(key, answer);
    }
    return answer;
  };
}

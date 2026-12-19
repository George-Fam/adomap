import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import type { SnapshotDoc, SnapshotRequest } from './cli';
import { ToolError } from './cli';

export type Loader = (req: SnapshotRequest) => Promise<SnapshotDoc>;

/** Prefix of a project id the app has not learnt yet (docs/cli.md): a refresh learns the real one. */
const PROVISIONAL = 'local-';

/**
 * Same project: same id; or, while one of the ids is still provisional (the cache has `local-…`,
 * a refresh prints the GUID it learnt for its own run), same name in any case.
 */
function sameProject(a: SnapshotDoc['project'], b: SnapshotDoc['project']): boolean {
  if (a.id === b.id) return true;
  const provisional = a.id.startsWith(PROVISIONAL) || b.id.startsWith(PROVISIONAL);
  return provisional && a.name.toLowerCase() === b.name.toLowerCase();
}

/** The `project` argument names this project: its id, or its name in any case. */
function names(project: string, p: SnapshotDoc['project']): boolean {
  return project === p.id || project.toLowerCase() === p.name.toLowerCase();
}

/**
 * adomap-cli never writes the app cache, so after `refresh: true` a plain read would go back to
 * older data. This keeps each project's last refreshed snapshot in memory (never on disk), by the
 * project it holds, and answers with it while the app's cache of that same project is older. When
 * the app has no cached data at all, it answers with it only for an explicit `project` argument:
 * without one, the project the app shows may have changed since.
 */
export function rememberRefreshes(load: Loader): Loader {
  let kept: SnapshotDoc[] = [];
  const asKept = (d: SnapshotDoc): SnapshotDoc => ({ ...d, refreshed: false });
  return async (req) => {
    if (req.refresh) {
      const doc = await load(req);
      kept = [...kept.filter((k) => !sameProject(k.project, doc.project)), doc];
      return doc;
    }
    try {
      const doc = await load(req);
      const mine = kept.find((k) => sameProject(k.project, doc.project));
      return mine && mine.fetched_at > doc.fetched_at ? asKept(mine) : doc;
    } catch (e) {
      const project = req.project;
      const noCache = e instanceof ToolError && e.message.includes('[not_found]') && /cache/i.test(e.message);
      const mine = noCache && project !== undefined ? kept.find((k) => names(project, k.project)) : undefined;
      if (mine) return asKept(mine);
      throw e;
    }
  };
}

/** `adomap-cli history` for a project (its id). */
export type HistoryLoader = (project: string, req: HistoryRequest) => Promise<HistoryResult>;

/**
 * The history of one project for one tool call: each request runs adomap-cli once, however many
 * times the tool and its chart ask for it (as the Sprint view's `sharedHistory`). The project is
 * named by its id; when the app does not track that id (a GUID only a `refresh: true` learnt, while
 * the app still has the project's provisional id), by its name.
 */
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

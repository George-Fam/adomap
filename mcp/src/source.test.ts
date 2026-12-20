import { describe, expect, it } from 'vitest';
import { ToolError, type SnapshotDoc, type SnapshotRequest } from './cli';
import { historyOf, rememberRefreshes } from './source';

const doc = (id: string, name: string, fetched_at: number, refreshed = false): SnapshotDoc =>
  ({ format: 1, project: { id, name, team: '' }, fetched_at, refreshed }) as SnapshotDoc;

const noCache = (name: string) =>
  new ToolError(`adomap-cli: No cached data for project '${name}' yet: run with --refresh. [not_found].`);

/** A fake adomap-cli: answers from `app` (the active project and each project's cache) or `server`. */
function fakeCli(app: { active: string; cache: Record<string, SnapshotDoc> }, server: Record<string, SnapshotDoc>) {
  return async (req: SnapshotRequest): Promise<SnapshotDoc> => {
    const name = req.project ?? app.active;
    if (req.refresh) return { ...(server[name] as SnapshotDoc), refreshed: true };
    const cached = app.cache[name];
    if (!cached) throw noCache(name);
    return cached;
  };
}

describe('rememberRefreshes', () => {
  it('keeps a refreshed snapshot for its own project only, even after the app switches project', async () => {
    const app = { active: 'A', cache: { A: doc('a', 'A', 100), B: doc('b', 'B', 100) } as Record<string, SnapshotDoc> };
    const load = rememberRefreshes(fakeCli(app, { A: doc('a', 'A', 200) }));
    expect((await load({ refresh: true })).fetched_at).toBe(200);
    expect(await load({})).toMatchObject({ project: { id: 'a' }, fetched_at: 200, refreshed: false });
    // Another spelling of the same project (its id) finds it too.
    expect((await load({ project: 'a' })).fetched_at).toBe(200);
    app.active = 'B';
    expect(await load({})).toMatchObject({ project: { id: 'b' }, fetched_at: 100 });
  });

  it('matches a provisional cached id to the id a refresh learnt, by name', async () => {
    const app = { active: 'A', cache: { A: doc('local-a', 'A', 100) } as Record<string, SnapshotDoc> };
    const load = rememberRefreshes(fakeCli(app, { A: doc('guid-a', 'A', 200) }));
    await load({ refresh: true });
    expect((await load({})).fetched_at).toBe(200);
  });

  it('falls back on a refreshed snapshot without cached data only when the project is named', async () => {
    const app = { active: 'A', cache: {} as Record<string, SnapshotDoc> };
    const load = rememberRefreshes(fakeCli(app, { A: doc('a', 'A', 200) }));
    await load({ project: 'A', refresh: true });
    expect((await load({ project: 'a' })).fetched_at).toBe(200);
    await expect(load({})).rejects.toThrow(/No cached data/);
    // Not for another error, such as an unknown project.
    const unknown = rememberRefreshes(async (req) => {
      if (req.refresh) return doc('a', 'A', 200, true);
      throw new ToolError("adomap-cli: No tracked project named or with id 'A'. [not_found].");
    });
    await unknown({ project: 'A', refresh: true });
    await expect(unknown({ project: 'A' })).rejects.toThrow(/No tracked project/);
  });
});

describe('historyOf', () => {
  const answer = { snapshots: [], future: [], warnings: [] };
  const req = { instants: ['2026-01-05T00:00:00Z'], iteration: null };

  it('asks by id, once per request, and by name when the app does not track that id', async () => {
    const asked: string[] = [];
    const load = async (project: string) => {
      asked.push(project);
      if (project === 'guid-a')
        throw new ToolError("adomap-cli: No tracked project named or with id 'guid-a'. [not_found].");
      return answer;
    };
    const history = historyOf(load, { id: 'guid-a', name: 'A', team: '' });
    expect(await history(req)).toBe(answer);
    expect(await history(req)).toBe(answer);
    expect(asked).toEqual(['guid-a', 'A']);
  });

  it('passes on any other error', async () => {
    const load = async (): Promise<never> => {
      throw new ToolError('adomap-cli: No access token saved for this server. [no_token].');
    };
    await expect(historyOf(load, { id: 'a', name: 'A', team: '' })(req)).rejects.toThrow(/no_token/);
  });
});

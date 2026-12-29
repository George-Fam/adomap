import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { SaveScope } from '../../api/generated/SaveScope';
import { partsOf } from '../../domain/dates';
import { hashScope } from '../../domain/hash';
import { activeProject, isProvisional } from '../../domain/settings';
import { createCheckMemory, createRedetectMemory, type KeyValueStorage } from '../../state/projectPrefs';
import type { Store } from '../../state/store';
import {
  askedScope,
  processQuestions,
  savedProfile,
  settle,
  type Answers,
  type CheckedProcess,
  type Question,
  type Questions,
} from './processQuestions';
import { hidesEverything } from './projectLevels';

const LATER_KEY = 'adomap.processLater';

/** `no_level`: nothing was saved, because the project would show no level. */
export type SaveOutcome = 'saved' | 'refused' | 'no_level';

export interface ProcessCheck {
  /** What this person can answer now. Null: nothing. The same object until something changes. */
  questions(): Questions | null;
  /** This person is not asked again. The others are. */
  later(asked: readonly Question[]): void;
  /** `scope`: a project can also answer for itself only. What has no answer stays open for everybody. */
  save(answers: Answers, scope?: SaveScope): Promise<SaveOutcome>;
  /**
   * After a refused save, before `questions()` is read again: checks again if somebody else changed the starting point.
   * False: that is not known, so no questions does not mean that nothing is open.
   */
  renew(): Promise<boolean>;
  subscribe(listener: () => void): () => void;
}

// More than the windows and people of a day.
const MAX_STARTS = 20;
const withStart = (list: readonly string[], start: string): string[] =>
  [...list.filter((x) => x !== start), start].slice(-MAX_STARTS);

const today = (): string => {
  const { y, m, d } = partsOf(new Date());
  return [y, m, d].join('-');
};

const startOf = (snap: AppSnapshot): string => hashScope(JSON.stringify(savedProfile(snap)?.starting_point ?? null));

// A state or a level can be one question for several types, and those can change.
const keysOf = (q: Question): string[] => (q.kind === 'line' ? q.line.differences.map((d) => d.key) : [q.key]);

/**
 * Compares the process with the saved profile after a refresh, at most once a day per project and process, and once more
 * when somebody else changed the starting point. A failure counts too and shows nothing. Nothing shared is written until a person answers.
 */
export function createProcessCheck(store: Store, storage?: KeyValueStorage | null, day = today): ProcessCheck {
  const memory = createCheckMemory(storage);
  const closed = createRedetectMemory(storage, LATER_KEY);
  const listeners = new Set<() => void>();
  let last: { snap: AppSnapshot; asked: Questions | null } | null = null;

  function changed(): void {
    last = null;
    for (const l of [...listeners]) l();
  }

  function all(snap: AppSnapshot): Questions | null {
    const project = activeProject(snap.settings);
    const record = project && memory.recall(project.id);
    // Somebody else can have reviewed a newer process since: its new states would look gone.
    if (!record?.found || record.process !== project?.process_template_id || !record.starts.includes(startOf(snap)))
      return null;
    try {
      return processQuestions(snap, record.found as CheckedProcess);
    } catch {
      // Kept by another version of adomap.
      return null;
    }
  }

  // The project whose process can be checked now, with what is known about it.
  function subject() {
    const snap = store.get().snapshot;
    const project = activeProject(snap?.settings);
    if (!snap || !project || isProvisional(project.id) || !askedScope(snap)) return null;
    const [id, process] = [project.id, project.process_template_id];
    const old = memory.recall(id);
    return { snap, id, process, start: startOf(snap), known: old?.process === process ? old : null };
  }

  async function check(at: NonNullable<ReturnType<typeof subject>>): Promise<void> {
    const { id, process, start, known } = at;
    const now = day();
    const tried = withStart(known?.day === now ? known.tried : [], start);
    // Before the requests: another window can be open, and a failure is not tried again after the next refresh.
    memory.remember(id, { starts: [], ...known, day: now, process, tried });
    const found = await store.checkProcess();
    if (!('profile' in found)) return;
    const after = subject();
    // A starting point from after the request can be newer than the answer.
    if (after?.id !== id || after.process !== process || !after.known || after.start !== start) return;
    const { profile, server_fields, team_hidden_types, link_names, process_per_project } = found;
    const kept: CheckedProcess = { profile, server_fields, team_hidden_types, link_names, process_per_project };
    const asked = processQuestions(after.snap, kept);
    // Without loaded items nobody can tell yet.
    const ask = !asked || asked.list.length > 0;
    const { tried: allTried, starts } = after.known;
    const record = { day: now, process, tried: allTried, starts: withStart(starts, start) };
    memory.remember(id, { ...record, ...(ask && { found: kept }) });
    changed();
  }

  // One at a time: the second waits, and then may have nothing left to do.
  let running: Promise<unknown> = Promise.resolve();
  function next<T>(work: () => Promise<T>): Promise<T> {
    const done = running.then(work);
    running = done.catch(() => undefined);
    return done;
  }

  const isKnown = (at: ReturnType<typeof subject>): boolean => !!at?.known?.starts.includes(at.start);

  store.onRefreshed(() => {
    void next(async () => {
      const at = subject();
      if (at && !(at.known?.day === day() && at.known.tried.includes(at.start))) await check(at);
    }).catch(() => undefined);
  });

  return {
    questions() {
      const { snapshot: snap } = store.get();
      if (!snap) return null;
      if (last?.snap === snap) return last.asked;
      const id = activeProject(snap.settings)?.id ?? '';
      const asked = all(snap);
      const list = asked?.list.filter((q) => !keysOf(q).every((k) => closed.isDismissed(id, k))) ?? [];
      last = { snap, asked: asked && list.length > 0 ? { ...asked, list } : null };
      return last.asked;
    },
    later(asked) {
      const id = activeProject(store.get().snapshot?.settings)?.id;
      if (!id) return;
      for (const k of asked.flatMap(keysOf)) closed.dismiss(id, k);
      changed();
    },
    async save(answers, scope) {
      const { snapshot: snap, busy } = store.get();
      const asked = snap && all(snap);
      if (!asked || busy) return 'refused';
      const project = activeProject(snap.settings);
      const next = settle(snap, asked, answers, scope);
      if (hidesEverything(snap, next)) return 'no_level';
      if (next.overlay && !(await store.saveOverlay(next.overlay, next.shown))) return 'refused';
      if (next.profile && !(await store.saveProfile(next.profile, next.scope))) return 'refused';
      const now = store.get().snapshot;
      const record = project && memory.recall(project.id);
      // What is still open is asked about without another check.
      if (now && record) {
        const start = startOf(now);
        memory.remember(project.id, {
          ...record,
          starts: withStart(record.starts, start),
          tried: withStart(record.tried, start),
        });
      }
      changed();
      return 'saved';
    },
    async renew() {
      await next(async () => {
        const at = subject();
        if (at && !isKnown(at)) await check(at);
      }).catch(() => undefined);
      const { snapshot } = store.get();
      return !!snapshot?.data && (!askedScope(snapshot) || isKnown(subject()));
    },
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

const checks = new WeakMap<Store, ProcessCheck>();

/** The one check of a page. The first call starts it. */
export function processCheck(store: Store): ProcessCheck {
  const check = checks.get(store) ?? createProcessCheck(store);
  checks.set(store, check);
  return check;
}

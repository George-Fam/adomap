import { expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { SaveScope } from '../../api/generated/SaveScope';
import { planSave, processReach, profileRole, resolveProfile, withProcessProfile } from '../../domain/profileRules';
import { DEFAULT_SETTINGS, projectEntry } from '../../domain/settings';
import {
  canMove,
  firstSetupTargets,
  moveDraft,
  profileTargets,
  saveRequest,
  shownDraft,
  targetsWithDrafts,
  withDetected,
  withoutTeamHidden,
  withTeamHidden,
  type Editing,
} from './profileTarget';
import { afterWait, isEmpty, placeOf, saveAll } from './saving';

const base = shared.base.profile as unknown as Profile;

const TEAM = base.levels[0]!.types;

const FOREIGN = 'not for this process';

function randomNumbers(seed: number): (below: number) => number {
  let a = seed;
  return (below) => {
    a = (Math.imul(a, 1103515245) + 12345) & 0x7fffffff;
    return (a >>> 8) % below;
  };
}

// The profiles as the host stores them, with the rules that the host uses. Project A is open.
function createHost(pins: Array<string | null>, process: string | null, foreign: boolean) {
  const profiles = new Map<string, Profile>();
  const previous = new Map<string, Profile>();
  let settings = {
    ...DEFAULT_SETTINGS,
    projects: ['a', 'b', 'c'].map((id, i) =>
      projectEntry(id, id.toUpperCase(), { profile_id: pins[i] ?? null, process_template_id: 't' }),
    ),
    active_project: 'a',
    process_defaults: (process ? { t: process } : {}) as Record<string, string>,
    // Made for another process.
    default_profile_id: (foreign ? 'foreign' : null) as string | null,
  };
  // Only the one of the process is made for it.
  for (const id of ['p', 'g', 'own', 'foreign']) {
    const marks = id === 'p' ? [] : [FOREIGN];
    profiles.set(id, { ...base, id, name: id, hidden_types: marks });
    previous.set(id, { ...base, id, name: id, hidden_types: [...marks, 'before'] });
  }
  const exists = (id: string) => profiles.has(id);
  const used = (i: number) => {
    const project = settings.projects[i];
    return project ? (resolveProfile(settings, project, exists)?.profileId ?? null) : null;
  };
  const mark = (id: string | null) => profiles.get(id ?? '')?.hidden_types ?? [];
  return {
    marksOf: (i: number) => mark(used(i)),
    processMarks: (template: string) => mark(settings.process_defaults[template] ?? null),
    // Project A moves to another process, with a profile or without one.
    move(filled: boolean) {
      if (filled) profiles.set('q', { ...base, id: 'q', name: 'q', hidden_types: ['other process'] });
      const projects = settings.projects.map((p) => (p.id === 'a' ? { ...p, process_template_id: 't2' } : p));
      const process_defaults = { ...settings.process_defaults, ...(filled && { t2: 'q' }) };
      settings = { ...settings, projects, process_defaults };
    },
    pin(i: number, id: string | null) {
      settings = { ...settings, projects: settings.projects.map((p, k) => (k === i ? { ...p, profile_id: id } : p)) };
    },
    write(id: string, mark: string) {
      const p = profiles.get(id);
      if (!p) return;
      previous.set(id, p);
      profiles.set(id, { ...p, hidden_types: [...p.hidden_types, mark] });
    },
    read(): AppSnapshot {
      const a = settings.projects[0]!;
      const role = profileRole(settings, settings.projects, a, exists);
      return {
        settings,
        has_token: true,
        profile: profiles.get(used(0) ?? '') ?? null,
        profile_source: null,
        ...(role && { profile_role: role }),
        process_projects: processReach(settings, settings.projects, a, exists),
        profiles: [...profiles.values()].map((profile) => ({
          id: profile.id,
          name: profile.name,
          process_template_id: 't',
          projects: settings.projects.filter((_, i) => used(i) === profile.id).map((p) => p.id),
          current: { profile },
          ...(previous.has(profile.id) && { previous: { profile: previous.get(profile.id)! } }),
        })),
        data: null,
        fetched_at: null,
        warnings: [],
      };
    },
    overlay: () => settings.projects[0]!.overlay,
    setOverlay(overlay: ProjectOverlay) {
      const [a, ...others] = settings.projects;
      settings = { ...settings, projects: [{ ...a!, overlay }, ...others] };
    },
    // False: refused.
    save(profile: Profile, scope: SaveScope) {
      const a = settings.projects[0]!;
      let plan;
      try {
        plan = planSave(settings, settings.projects, a, scope, exists);
      } catch {
        return false;
      }
      const id = plan.target ?? `new-${profiles.size}`;
      const old = profiles.get(id);
      if (old) previous.set(id, old);
      profiles.set(id, { ...profile, id });
      if (plan.point) settings = { ...settings, ...withProcessProfile(settings, a, id) };
      if (plan.pin) this.pin(0, id);
      return true;
    },
  };
}

async function play(seed: number, count: Record<string, number>): Promise<void> {
  const random = randomNumbers(seed);
  const anyPin = () => [null, null, 'g', 'g', 'own'][random(5)] ?? null;
  const host = createHost([anyPin(), anyPin(), anyPin()], random(3) > 0 ? 'p' : null, random(3) > 0);
  let snap = host.read();
  let editing: Editing = { scope: 'project', drafts: {}, overlay: null };
  // Every edit adds a mark, and here stands for whom it was made.
  let made: Array<{ mark: string; scope: SaveScope }> = [];
  // Targets whose draft is a loaded version, or was edited after one.
  let loaded = new Set<SaveScope>();
  // What somebody else changed since the page read it: the profiles, or the filter.
  let conflict = false;
  let filtered = false;
  // Only what was made for a profile that the project keeps is still there after a move.
  const dropMade = (found: Editing['found']) => {
    const pinned = snap.profile_role === 'own' || snap.profile_role === 'shared';
    const stays = (s: SaveScope) => pinned && s !== 'process' && !(s === 'project' && found?.scope === 'project');
    made = made.filter((m) => stays(m.scope));
    loaded = new Set([...loaded].filter(stays));
    if (!pinned) expect(editing.drafts, `seed ${seed}`).toEqual({});
    expect(editing.drafts.process, `seed ${seed}`).toBeUndefined();
  };
  for (let step = 0; step < 14; step++) {
    const at = `seed ${seed}, step ${step}`;
    const targets = firstSetupTargets(snap, targetsWithDrafts(profileTargets(snap), editing.drafts), editing);
    const { scope } = editing;
    const target = targets.find((t) => t.scope === scope);
    const draft = shownDraft(target, editing.drafts);
    const action = random(12);
    const process = targets.find((t) => t.scope === 'process');
    const { template } = placeOf(snap);
    if (action === 8 && template === 't' && random(6) === 0) {
      // The project moves while a detection runs: its answer is for the old process, and is not used.
      const { found } = editing;
      const start = snap;
      host.move(random(2) === 0);
      snap = host.read();
      const waited = afterWait(start, snap, editing);
      expect(waited.change, at).toBe('process');
      editing = waited.left;
      dropMade(found);
      count.movedInDetection = (count.movedInDetection ?? 0) + 1;
    } else if (action <= 1 && (draft || !snap.profile)) {
      const mark = `edit-${step}`;
      const next = { ...(draft ?? base), hidden_types: [...(draft ?? { hidden_types: [] }).hidden_types, mark] };
      editing = { ...editing, drafts: { ...editing.drafts, [scope]: next } };
      made.push({ mark, scope });
    } else if (action === 2) {
      const next = targets[random(targets.length)]!.scope;
      // As in the dialog: one draft while nothing is saved.
      if (!snap.profile && draft) {
        editing = moveDraft(editing, scope, next);
        made = made.map((m) => ({ ...m, scope: next }));
      }
      editing = { ...editing, scope: next };
    } else if (action === 3 && target?.start) {
      // The person takes the changes back by hand.
      editing = { ...editing, drafts: { ...editing.drafts, [scope]: { ...target.start } } };
      made = made.filter((m) => m.scope !== scope);
      loaded.delete(scope);
    } else if (action === 4) {
      const from = targets.find((t) => target && canMove(targets, editing, t, target));
      if (from) {
        editing = moveDraft(editing, from.scope, scope);
        made = made.map((m) => (m.scope === from.scope ? { ...m, scope } : m));
        if (loaded.delete(from.scope)) loaded.add(scope);
        count.moved = (count.moved ?? 0) + 1;
      }
    } else if (action === 5) {
      // Somebody else: a new version of a profile refuses the next save, another pin does not.
      if (random(4) === 0) {
        host.setOverlay({ ...host.overlay(), wiql_filter: `other-${step}` });
        filtered = true;
      } else if (random(2)) {
        host.write(['p', 'g', 'own'][random(3)]!, `other-${step}`);
        conflict = true;
      } else host.pin(1 + random(2), anyPin());
    } else if (action === 6 && snap.profile) {
      const overlay = editing.overlay ?? snap.settings!.projects[0]!.overlay;
      editing = { ...editing, overlay: { ...overlay, wiql_filter: `filter-${step}` } };
    } else if (action === 7 && target?.previous) {
      const before = { draft: editing.drafts[scope], made, loaded };
      loaded = new Set([...loaded, scope]);
      const { found } = editing;
      editing = { ...editing, drafts: { ...editing.drafts, [scope]: target.previous.profile } };
      if (found?.scope === scope) delete editing.found;
      // The person replaces the draft. Undo brings it back.
      made = made.filter((m) => m.scope !== scope);
      if (random(2)) {
        editing = { ...editing, drafts: { ...editing.drafts, [scope]: before.draft }, ...(found && { found }) };
        made = before.made;
        loaded = before.loaded;
        count.undone = (count.undone ?? 0) + 1;
      }
    } else if (action === 8) {
      // A detection is for the process while that has no profile.
      if (process?.start) continue;
      const mark = `detected-${step}`;
      made = made.filter((m) => m.scope !== 'process' && !!snap.profile);
      made.push({ mark, scope: 'process' });
      const saved = snap.settings!.projects[0]!.overlay;
      editing = withDetected(withoutTeamHidden(editing, saved), { ...base, hidden_types: [mark] }, !snap.profile);
      // The team hides a level.
      const uses = !snap.profile || snap.profile_role === 'fallback';
      if (uses) editing = withTeamHidden(editing, saved, TEAM);
      count.detected = (count.detected ?? 0) + 1;
      const [mine] = targets;
      const taken = !!mine && !!process && (!snap.profile || canMove(targets, editing, process, mine));
      if (taken && random(2)) {
        // The person takes it for the project, and changes it, maybe back to the profile in use.
        editing = moveDraft(editing, 'process', 'project');
        const back = random(4) === 0 && mine.start;
        const edited = back ? { ...back } : { ...base, hidden_types: random(2) ? [mark, `own-${step}`] : [mark] };
        editing = { ...editing, scope: 'project', drafts: { ...editing.drafts, project: edited } };
        made = made.filter((m) => m.mark !== mark && m.scope !== 'project');
        if (!back) made.push(...edited.hidden_types.map((m) => ({ mark: m, scope: 'project' as const })));
        loaded.delete('project');
      }
    } else if (action >= 9) {
      const request = saveRequest(snap, targets, editing);
      const mine = made.filter((m) => m.scope === scope).map((m) => m.mark);
      const { overlay: filter } = editing;
      const shared = scope === 'project' && request?.scope === 'process';
      // A draft without an edit is no change: saving it could undo what somebody else saved.
      if (target?.base && mine.length === 0 && !loaded.has(scope) && !request?.first && !shared)
        expect(request?.profile ?? null, at).toBeNull();
      if (!request) {
        if (mine.length > 0) expect(target?.gone, at).toBe(true);
        continue;
      }
      if (mine.length > 0) expect(request.profile, at).not.toBeNull();
      const others = [host.marksOf(1), host.marksOf(2)];
      const detected = editing.found?.profile.hidden_types;
      // The project's draft came from a detection for the process: that gets it without the project's changes.
      if (request.first || shared) expect((request.first ?? request.profile)?.hidden_types, at).toEqual(detected);
      const moveAt = template === 't' && random(6) === 0 ? 1 + random(2) : 0;
      let writes = 0;
      const { found } = editing;
      const write = async (saves: () => boolean) => {
        // The draft was made for the process before.
        expect(placeOf(snap).template, `${at}: written after the move`).toBe(template);
        const done = saves();
        if (++writes === moveAt) host.move(random(2) === 0);
        snap = host.read();
        return done;
      };
      const r = await saveAll(
        {
          snapshot: () => snap,
          saveOverlay: (o) =>
            write(() => {
              if (!filtered) host.setOverlay(o);
              return !filtered;
            }),
          saveProfile: (p, to, o) =>
            write(() => {
              // The second of the two saves can fail alone.
              if (conflict || (request.first && p !== request.first && random(4) === 0)) return false;
              const done = host.save(p, to);
              if (done && o) host.setOverlay(o);
              return done;
            }),
        },
        targets,
        editing,
        request,
      );
      const { ok: kept, first: begun, settings: half } = r;
      if (r.change) count.movedInSave = (count.movedInSave ?? 0) + 1;
      if (begun) {
        expect([host.processMarks(template), process?.saved], at).toEqual([detected, null]);
        count[kept ? 'both' : 'begun'] = (count[kept ? 'both' : 'begun'] ?? 0) + 1;
      }
      if (kept && shared) count.follows = (count.follows ?? 0) + 1;
      const filterLeft = half || (kept && request.overlay) ? null : filter;
      // A process never gets a profile that was not detected or edited for it.
      expect(host.processMarks(template), at).not.toContain(FOREIGN);
      if (kept && request.profile) {
        const now = scope === 'process' || (shared && r.change) ? host.processMarks(template) : host.marksOf(0);
        // What the team hides goes with the detection, into the settings of the project only.
        if (scope === found?.scope && found.hidden && !process?.saved) {
          expect(host.overlay().hidden_types, at).toEqual(TEAM);
          count.team = (count.team ?? 0) + 1;
        }
        expect([host.processMarks(template), host.marksOf(0)].flat(), at).not.toContain(TEAM[0]);
        if (scope === 'process' && !process?.saved) count.first = (count.first ?? 0) + 1;
        expect(now, at).toEqual(expect.arrayContaining(mine));
        // Another project changes only when its process gets its first profile, and only to that one.
        if (scope === 'project')
          [host.marksOf(1), host.marksOf(2)].forEach((marks, i) => {
            if (!(begun || shared) || marks !== host.processMarks(template)) expect(marks, at).toEqual(others[i]);
          });
        loaded.delete(scope);
        for (const m of made) if (m.scope !== scope) expect(now, at).not.toContain(m.mark);
        made = made.filter((m) => m.scope !== scope);
      }
      editing = r.left;
      // After a move, what the detection hid goes, and the rest of the settings stays.
      const filterOf = (o: ProjectOverlay | null) => (o ?? host.overlay()).wiql_filter;
      if (r.change) expect(filterOf(r.left.overlay), at).toBe(filterOf(filterLeft));
      else expect(r.left.overlay, at).toBe(filterLeft);
      if (r.change) dropMade(found);
      if (kept) {
        if (isEmpty(r.left)) {
          expect(made, at).toEqual([]);
          return;
        }
        count.saved = (count.saved ?? 0) + 1;
      } else {
        // It stays a change, whatever the profile in use is.
        if (editing.found && editing.drafts[editing.found.scope]) loaded.add(editing.found.scope);
        if (begun && !r.change) {
          const now = targetsWithDrafts(profileTargets(snap), editing.drafts);
          // Also a draft that equals the profile from before: the project follows the new one by now.
          expect(shownDraft(now[0], editing.drafts)?.hidden_types, at).toEqual(draft?.hidden_types);
          // The process has it.
          made = made.filter((m) => !detected?.includes(m.mark));
        }
        const what = half ? 'half' : 'refused';
        count[what] = (count[what] ?? 0) + 1;
      }
      filtered = false;
      conflict = false;
    }
    // What is not saved is still there, under a target that the dialog shows.
    const shown = targetsWithDrafts(profileTargets(snap), editing.drafts);
    for (const { mark, scope: of } of made) {
      const there = shown.find((t) => t.scope === of);
      expect(shownDraft(there, editing.drafts)?.hidden_types, `${at}: ${mark} for ${of}`).toContain(mark);
      if (there?.gone) count.gone = (count.gone ?? 0) + 1;
    }
  }
}

it('saves an edit for the target it was made for, or keeps it in sight, in any order of actions', async () => {
  const count: Record<string, number> = {};
  for (let seed = 1; seed <= 10_000; seed++) await play(seed, count);
  // The sequences reach every case.
  for (const what of [
    'saved',
    'half',
    'refused',
    'moved',
    'gone',
    'undone',
    'detected',
    'first',
    'both',
    'begun',
    'follows',
    'movedInDetection',
    'movedInSave',
    'team',
  ])
    expect(count[what], what).toBeGreaterThan(50);
}, 30_000);

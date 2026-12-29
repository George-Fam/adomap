import { expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { SaveScope } from '../../api/generated/SaveScope';
import { planSave, processReach, profileRole, resolveProfile, withProcessProfile } from '../../domain/profileRules';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY, projectEntry } from '../../domain/settings';
import {
  afterRefusal,
  afterSave,
  canMove,
  moveDraft,
  profileTargets,
  saveRequest,
  shownDraft,
  targetsWithDrafts,
  type Editing,
} from './profileTarget';

const base = shared.base.profile as unknown as Profile;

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
    processMarks: () => mark(settings.process_defaults.t ?? null),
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
    setFilter(wiql_filter: string) {
      const [a, ...others] = settings.projects;
      settings = { ...settings, projects: [{ ...a!, overlay: { ...EMPTY_OVERLAY, wiql_filter } }, ...others] };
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

function play(seed: number, count: Record<string, number>): void {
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
  for (let step = 0; step < 14; step++) {
    const at = `seed ${seed}, step ${step}`;
    const targets = targetsWithDrafts(profileTargets(snap), editing.drafts);
    const { scope } = editing;
    const target = targets.find((t) => t.scope === scope);
    const draft = shownDraft(target, editing.drafts);
    const action = random(12);
    const process = targets.find((t) => t.scope === 'process');
    if (action <= 1 && (draft || !snap.profile)) {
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
        host.setFilter(`other-${step}`);
        filtered = true;
      } else if (random(2)) {
        host.write(['p', 'g', 'own'][random(3)]!, `other-${step}`);
        conflict = true;
      } else host.pin(1 + random(2), anyPin());
    } else if (action === 6 && snap.profile) {
      editing = { ...editing, overlay: { ...EMPTY_OVERLAY, wiql_filter: `filter-${step}` } };
    } else if (action === 7 && target?.previous) {
      const before = { draft: editing.drafts[scope], made, loaded };
      loaded = new Set([...loaded, scope]);
      editing = { ...editing, drafts: { ...editing.drafts, [scope]: target.previous.profile } };
      // The person replaces the draft. Undo brings it back.
      made = made.filter((m) => m.scope !== scope);
      if (random(2)) {
        editing = { ...editing, drafts: { ...editing.drafts, [scope]: before.draft } };
        made = before.made;
        loaded = before.loaded;
        count.undone = (count.undone ?? 0) + 1;
      }
    } else if (action === 8) {
      // A detection is for the process while that has no profile.
      if (process?.start) continue;
      const mark = `detected-${step}`;
      // As in the dialog: one draft while nothing is saved.
      const others = snap.profile ? editing.drafts : {};
      made = made.filter((m) => m.scope !== 'process' && !!snap.profile);
      made.push({ mark, scope: 'process' });
      const next = { ...base, hidden_types: [mark] };
      editing = { ...editing, scope: 'process', drafts: { ...others, process: next } };
      count.detected = (count.detected ?? 0) + 1;
    } else if (action >= 9) {
      const request = saveRequest(snap, targets, editing);
      const mine = made.filter((m) => m.scope === scope).map((m) => m.mark);
      const { overlay: filter } = editing;
      // A draft without an edit is no change: saving it could undo what somebody else saved.
      if (target?.base && mine.length === 0 && !loaded.has(scope)) expect(request?.profile ?? null, at).toBeNull();
      if (!request) {
        if (mine.length > 0) expect(target?.gone, at).toBe(true);
        continue;
      }
      if (mine.length > 0) expect(request.profile, at).not.toBeNull();
      const others = [host.marksOf(1), host.marksOf(2)];
      // As in the dialog: the project settings first, and a new project saves both at once.
      const apart = !!snap.profile;
      const settled = !request.overlay || !apart || !filtered;
      const kept = settled && (!request.profile || (!conflict && host.save(request.profile, scope)));
      if (request.overlay && settled && (apart || kept)) host.setFilter(request.overlay.wiql_filter);
      const filterLeft = request.overlay ? null : filter;
      if (kept && request.profile) {
        const now = scope === 'process' ? host.processMarks() : host.marksOf(0);
        // A process never gets a profile that was not detected or edited for it.
        expect(host.processMarks(), at).not.toContain(FOREIGN);
        if (scope === 'process' && !process?.saved) count.first = (count.first ?? 0) + 1;
        expect(now, at).toEqual(expect.arrayContaining(mine));
        if (scope === 'project') expect([host.marksOf(1), host.marksOf(2)], at).toEqual(others);
        loaded.delete(scope);
        for (const m of made) if (m.scope !== scope) expect(now, at).not.toContain(m.mark);
        made = made.filter((m) => m.scope !== scope);
      }
      if (kept) {
        const left = afterSave(targets, editing, filterLeft);
        if (!left) {
          expect([made, filterLeft], at).toEqual([[], null]);
          return;
        }
        expect(left.overlay, at).toBe(filterLeft);
        editing = left;
        count.saved = (count.saved ?? 0) + 1;
      } else {
        const half = apart && settled && !!request.overlay;
        editing = afterRefusal(targets, half ? { ...editing, overlay: null } : editing);
        const what = half ? 'half' : 'refused';
        count[what] = (count[what] ?? 0) + 1;
      }
      filtered = false;
      conflict = false;
      snap = host.read();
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

it('saves an edit for the target it was made for, or keeps it in sight, in any order of actions', () => {
  const count: Record<string, number> = {};
  for (let seed = 1; seed <= 8000; seed++) play(seed, count);
  // The sequences reach every case.
  for (const what of ['saved', 'half', 'refused', 'moved', 'gone', 'undone', 'detected', 'first'])
    expect(count[what], what).toBeGreaterThan(50);
}, 30_000);

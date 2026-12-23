import { columnIndex, mapColumns } from '../mapModel';
import { columnEnd, columnStart, currentIndex, isCurrent, localDayStart, time } from '../sprints';
import { recentAverage, sprintIndices, summarize, velocities, type Summary } from '../sprintReview';
import type { PaceInput } from './input';
import { teamInput } from './teamPace';
import { unitOf, type BurndownUnit } from './unit';

export const VELOCITY_SPRINTS = 8;

export interface VelocityEntry {
  index: number;
  name: string;
  value: number;
  running: boolean;
  finish?: string | null;
}

export interface VelocityData {
  entries: VelocityEntry[];
  average: { value: number; n: number } | null;
}

export function sprintSummaries(input: PaceInput): Map<number, Summary> {
  const { model, profile } = input;
  const perSprint = new Map<number, Summary>();
  for (const i of sprintIndices(model.columns)) {
    const items = model.groups.flatMap((g) => g.cells[i] ?? []).filter((it) => input.visible(it.id));
    perSprint.set(i, summarize(items, model.columns[i]?.finish ?? null, profile));
  }
  return perSprint;
}

export function velocityData(input: PaceInput, last = VELOCITY_SPRINTS, unit = unitOf(input)): VelocityData {
  const { model, asOf } = input;
  const perSprint = sprintSummaries(input);
  const all = velocities(model.columns, perSprint, asOf, input.sprint, unit === 'points');
  const before = all.filter((v) => v.index < input.sprint).map((v) => v.value);
  const value = recentAverage(before);
  const average = value === null ? null : { value, n: Math.min(3, before.length) };
  const done = all.slice(-last).map((v): VelocityEntry => ({ ...v, running: false }));
  // With two sprints running, work done in either counts.
  model.columns.forEach((col, index) => {
    if (!isCurrent(col, asOf)) return;
    const d = perSprint.get(index)?.done;
    done.push({ index, name: col.name, value: d ? (unit === 'points' ? d.points : d.count) : 0, running: true });
  });
  return { entries: done, average };
}

export interface TeamVelocity {
  team: string;
  isDefault: boolean;
  unit: BurndownUnit;
  data: VelocityData;
}

// Each team's own view: the same items re-bucketed into its own sprints, as its chart is drawn.
function teamInputs(input: PaceInput): { team: string; isDefault: boolean; own: PaceInput }[] | null {
  const ft = input.teams;
  if (!ft) return null;
  const owner = (id: number): string => ft.owner.get(id) ?? ft.fallback;
  const out: { team: string; isDefault: boolean; own: PaceInput }[] = [];
  for (const t of ft.teams) {
    const isDefault = t.team === ft.fallback;
    const own = teamInput(input, t, (id) => owner(id) === t.team);
    if (!isDefault && !own.model.groups.some((g) => g.cells.some((c) => c.length > 0))) continue;
    out.push({ team: t.team, isDefault, own });
  }
  return out;
}

export function teamVelocities(input: PaceInput, last = VELOCITY_SPRINTS, only?: BurndownUnit): TeamVelocity[] | null {
  const teams = teamInputs(input);
  if (!teams) return null;
  const at = columnIndex(input.model.columns);
  const out: TeamVelocity[] = [];
  for (const { team, isDefault, own } of teams) {
    const unit = only ?? unitOf(own);
    const data = velocityData(own, last, unit);
    const entries = data.entries.map((e) => {
      const col = own.model.columns[e.index];
      return { ...e, index: at.get(col?.path ?? '') ?? -1, finish: col?.finish ?? null };
    });
    out.push({ team, isDefault, unit, data: { ...data, entries } });
  }
  return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

// True when the sprints the chart draws (its entries, per team) hold visible items and none has points; with no charted sprint or no item the chart keeps its own empty state.
export function noPointedItems(input: PaceInput, last = VELOCITY_SPRINTS): boolean {
  const teams = teamInputs(input);
  const inputs = teams && teams.length > 0 ? teams.map((t) => t.own) : [input];
  let any = false;
  for (const own of inputs) {
    for (const e of velocityData(own, last).entries) {
      for (const g of own.model.groups) {
        for (const it of g.cells[e.index] ?? []) {
          if (!own.visible(it.id) || it.state_category === 'removed') continue;
          if (it.points) return false;
          any = true;
        }
      }
    }
  }
  return any;
}

export interface AllTeamsEntry extends VelocityEntry {
  parts: { team: string; value: number }[];
}

export interface AllTeamsVelocity {
  team: string;
  entries: AllTeamsEntry[];
  average: { value: number; n: number } | null;
}

export function allTeamsVelocity(input: PaceInput, last = VELOCITY_SPRINTS): AllTeamsVelocity | null {
  const ft = input.teams;
  const own = ft?.teams.find((t) => t.team === ft.fallback)?.iterations ?? [];
  const cols = mapColumns([...own]).filter((c) => c.path !== null && columnStart(c) !== null && columnEnd(c) !== null);
  if (!ft || cols.length === 0) return null;
  const at = columnIndex(input.model.columns);
  const now = time(input.asOf) ?? 0;
  const current = currentIndex(cols, input.asOf);
  const buckets = new Map<number, AllTeamsEntry>();
  for (const t of teamVelocities(input, last, unitOf(input)) ?? []) {
    for (const e of t.data.entries) {
      const fin = localDayStart(e.finish);
      if (fin === null) continue;
      // Work in a running sprint is done now, also when that sprint ends after the current one of the default team.
      let best = e.running ? current : -1;
      let gap = best >= 0 ? 0 : Infinity;
      cols.forEach((c, i) => {
        const s = columnStart(c) ?? 0;
        const end = columnEnd(c) ?? 0;
        if (s > now) return;
        const d = fin >= s && fin < end ? 0 : fin < s ? s - fin : fin - end + 1;
        if (d < gap) {
          gap = d;
          best = i;
        }
      });
      const col = cols[best];
      if (!col) continue;
      const b = buckets.get(best) ?? {
        index: at.get(col.path ?? '') ?? -1,
        name: col.name,
        value: 0,
        running: false,
        finish: col.finish,
        parts: [],
      };
      b.value += e.value;
      b.running ||= e.running;
      const part = b.parts.find((p) => p.team === t.team);
      if (part) part.value += e.value;
      else b.parts.push({ team: t.team, value: e.value });
      buckets.set(best, b);
    }
  }
  const all = [...buckets]
    .sort(([a], [b]) => a - b)
    .map(([i, b]) => {
      const col = cols[i];
      return { ...b, running: b.running || (col !== undefined && isCurrent(col, input.asOf)) };
    });
  const finished = all.filter((e) => !e.running);
  const entries = [...finished.slice(-last), ...all.filter((e) => e.running)];
  if (entries.length === 0) return null;
  const before = finished.filter((e) => e.index < input.sprint).map((e) => e.value);
  const value = recentAverage(before);
  return { team: ft.fallback, entries, average: value === null ? null : { value, n: Math.min(3, before.length) } };
}

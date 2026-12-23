import { expect, it, vi } from 'vitest';
import type { Profile } from '../../src/api/generated/Profile';
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { isRisk } from '../../src/domain/due';
import { cardRows } from '../../src/domain/workspace';
import { workItem } from '../../src/testing/workItem';
import { buildAttention } from '../../src/views/attention/rank';
import { viewContext } from '../../src/views/context';
import { linkDetails } from '../../src/views/panel/linkDetails';
import { linkText, targetText } from '../../src/views/shared/dueText';
import type { SnapshotDoc } from './cli';
import { runTool, TOOLS } from './tools';

vi.stubEnv('TZ', 'UTC');

const profile = {
  name: 'Synthetic',
  levels: [
    { name: 'Features', types: ['Feature'] },
    { name: 'Stories', types: ['Story'] },
  ],
  hidden_types: ['Task'],
  hidden_states: [],
  blocked_states: [],
  dependency_types: [],
  fields: { target_date: 't' },
} as unknown as Profile;

// Mulberry32: the same data for a seed on every machine, so a failure can be run again.
function randomOf(seed: number): (n: number) => number {
  let a = seed;
  return (n) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const day = (n: number): string => new Date(Date.UTC(2026, 0, 5 + n)).toISOString();

function randomDoc(seed: number): SnapshotDoc {
  const r = randomOf(seed);
  const sprints = [0, 1, 2, 3].map((i) => ({
    path: `P\\S${i}`,
    name: `S${i}`,
    start: r(5) === 0 ? null : day(i * 14),
    finish: r(5) === 0 ? null : day(i * 14 + 11),
  }));
  const paths = ['P', 'P\\Other\\T1', ...sprints.map((s) => s.path)];
  const items: WorkItem[] = Array.from({ length: 24 }, (_, i) => {
    const type = i < 4 ? 'Feature' : i < 16 ? 'Story' : 'Task';
    return workItem(i + 1, {
      item_type: type,
      parent: type === 'Feature' ? null : type === 'Story' ? 1 + r(4) : 5 + r(12),
      iteration: paths[r(paths.length)] as string,
      target: r(3) === 0 ? day(r(70)) : null,
      state_category: (['proposed', 'in_progress', 'completed', 'removed', 'proposed'] as const)[r(5)],
    });
  });
  const dependencies = Array.from({ length: 20 }, () => ({ predecessor: 1 + r(24), successor: 1 + r(24) })).filter(
    (d) => d.predecessor !== d.successor,
  );
  return {
    format: 1,
    app_version: '0.0.0',
    project: { id: 'p1', name: 'Demo', team: '' },
    profile,
    profile_source: 'pinned',
    overlay: { wiql_filter: '', area_path: '', hidden_types: [], hidden_states: [] },
    fetched_at: Date.parse(day(30)) / 1000,
    refreshed: false,
    snapshot: {
      items,
      dependencies,
      iterations: sprints,
      warnings: [],
      calendar: null,
      teams: [],
      outside_dependencies: [],
      default_team: null,
      forecast_teams: [],
    },
  };
}

async function call<T>(name: string, doc: SnapshotDoc, args: Record<string, unknown>): Promise<T> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(name);
  return (await runTool(tool, doc, args)) as T;
}

interface ItemOut {
  assessed_target: { date: string | null; days_late?: number; cannot_assess?: string } | null;
  late: boolean;
  link_dates: Array<{
    predecessor: number;
    successor: number;
    days_after_needed_by: number | null;
    dependency_risk: boolean;
    text: string | null;
  }>;
}

it('gives the same targets, risks and reasons on the page and through MCP, for random projects', async () => {
  const seen = { field: 0, sprint: 0, unknown: 0, risk: 0, undated: 0 };
  for (let seed = 1; seed <= 60; seed++) {
    const doc = randomDoc(seed);
    const ctx = viewContext(doc.snapshot, profile, doc.fetched_at, { groupLevel: 0, cardLevel: 1 }, true);
    const cards = new Set(cardRows(ctx.model).map((r) => r.item.id));
    for (const item of [...ctx.byId.values(), ...ctx.linkItems.values()]) {
      const where = `seed ${seed}, #${item.id}`;
      const out = await call<ItemOut>('get_item', doc, { id: item.id, card_level: 'Stories' });

      const page = targetText(item, ctx.sprints, ctx.asOf);
      expect(out.assessed_target === null, where).toBe(page === null);
      expect(out.assessed_target?.cannot_assess, where).toBe(page?.day.why ? page.source : undefined);
      expect(out.assessed_target?.date ?? null, where).toBe(page?.day.date?.slice(0, 10) ?? null);
      expect(out.assessed_target?.days_late ?? 0, where).toBe(page?.late?.days ?? 0);
      expect(out.late, where).toBe(!!page?.late);
      if (page) seen[page.day.why ? 'unknown' : page.day.sprint === null ? 'field' : 'sprint'] += 1;

      const mcp = new Map(out.link_dates.map((l) => [`${l.predecessor}>${l.successor}`, l]));
      const { before, after } = linkDetails(ctx, item.id);
      const details = [...before.values(), ...after.values()];
      for (const d of details.flatMap((x) => x.dates)) {
        const l = mcp.get(`${d.pred}>${d.succ}`);
        expect(l?.days_after_needed_by, where).toBe(d.days);
        expect(l?.text, where).toBe(linkText(d, `#${d.pred}'s`));
        seen[isRisk(d) ? 'risk' : 'undated'] += 1;
      }
      // For a card, MCP also lists links to an item without a card (a Feature here), which its panel does not show.
      const between = new Set(ctx.model.openLinks.flatMap((l) => l.items.map((p) => p.join('>'))));
      const listed = out.link_dates.filter(
        (l) => !cards.has(item.id) || between.has(`${l.predecessor}>${l.successor}`),
      );
      const risks = details.reduce((n, d) => n + d.dates.filter(isRisk).length + d.moreRisks, 0);
      expect(listed.filter((l) => l.dependency_risk).length, where).toBe(risks);
    }
    const attention = await call<{ to_review: { items: Array<{ id: number; reasons: string[] }> } }>(
      'get_attention',
      doc,
      { card_level: 'Stories', limit: 200 },
    );
    const rows = buildAttention(ctx, 14).rows.map((r) => ({ id: r.item.id, reasons: r.reasons.map((x) => x.text) }));
    expect(attention.to_review.items.map(({ id, reasons }) => ({ id, reasons }))).toEqual(rows);
  }
  // The data must reach every case, or the comparison above proves little.
  for (const [name, n] of Object.entries(seen)) expect(n, name).toBeGreaterThan(20);
});

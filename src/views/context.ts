import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import { buildMap, highestLevelWithCards, visibleLevels, type MapOptions } from '../domain/mapModel';
import { forecastTeams, snapshotTeam } from '../domain/pace/teamPace';
import { asOfDate, cardRows, isReady, links } from '../domain/workspace';
import type { ViewContext } from './contract';

/**
 * The levels to draw with when the user chose some (`opts`, a `levelOptions` result) or none:
 * without a Cards choice, the highest level under the rows that has cards (#140), not an empty grid.
 */
export function mapOptionsFor(snapshot: Snapshot, profile: Profile, opts: MapOptions = {}): MapOptions {
  if (opts.cardLevel !== undefined) return opts;
  const group = opts.groupLevel ?? visibleLevels(profile)[0] ?? 0;
  const card = highestLevelWithCards(snapshot, profile, group);
  return card === null ? opts : { ...opts, cardLevel: card };
}

/** The context the views get, from a snapshot drawn with `profile` and the levels in `options`. */
export function viewContext(
  snapshot: Snapshot,
  profile: Profile,
  fetchedAt: number | null,
  options: MapOptions,
): ViewContext {
  const model = buildMap(snapshot, profile, options);
  const byId = new Map(snapshot.items.map((it) => [it.id, it]));
  const l = links(model);
  const cards = cardRows(model).map((r) => r.item);
  return {
    model,
    profile,
    byId,
    links: l,
    ready: new Set(cards.filter((c) => isReady(c.id, l, byId)).map((c) => c.id)),
    asOf: asOfDate(snapshot.items, fetchedAt),
    // Absent from a snapshot cached by an older version (the extension's, say).
    calendar: snapshot.calendar ?? null,
    forecastTeams: forecastTeams(snapshot) ?? undefined,
    team: snapshotTeam(snapshot),
  };
}

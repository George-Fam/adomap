import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import { snapshotSprints } from '../domain/due';
import { openItemLinks, splitItems } from '../domain/linkItems';
import { buildMap, highestLevelWithCards, visibleLevels, type MapOptions } from '../domain/mapModel';
import { forecastTeams, snapshotTeam } from '../domain/pace/teamPace';
import { paceUnits, type TeamUnits } from '../domain/pace/teamUnit';
import { asOfDate, cardRows, isReady, links } from '../domain/workspace';
import { listedBy } from '../domain/teams';
import type { ViewContext } from './contract';

export function mapOptionsFor(snapshot: Snapshot, profile: Profile, opts: MapOptions = {}): MapOptions {
  if (opts.cardLevel !== undefined) return opts;
  const group = opts.groupLevel ?? visibleLevels(profile)[0] ?? 0;
  const card = highestLevelWithCards(snapshot, profile, group);
  return card === null ? opts : { ...opts, cardLevel: card };
}

export function viewContext(
  snapshot: Snapshot,
  profile: Profile,
  fetchedAt: number | null,
  options: MapOptions,
  wholeProject: boolean,
  teamUnits?: TeamUnits,
): ViewContext {
  const model = buildMap(snapshot, profile, options);
  const isOwn = listedBy(snapshot, wholeProject);
  const { counted, linkItems } = splitItems(snapshot.items, profile);
  const byId = new Map(counted.map((it) => [it.id, it]));
  const l = links(model);
  const asOf = asOfDate(counted, fetchedAt);
  const cards = cardRows(model).map((r) => r.item);
  return {
    model,
    profile,
    byId,
    linkItems,
    links: l,
    openItemLinks: openItemLinks(snapshot.dependencies, { byId, linkItems }),
    ready: new Set(cards.filter((c) => isReady(c.id, l)).map((c) => c.id)),
    isOwn,
    sprints: snapshotSprints(model.columns, snapshot),
    asOf,
    // Absent from a snapshot cached by an older version (the extension's, say).
    calendar: snapshot.calendar ?? null,
    forecastTeams: forecastTeams(snapshot) ?? undefined,
    team: snapshotTeam(snapshot),
    units: paceUnits({ ...snapshot, items: snapshot.items.filter(isOwn) }, profile, asOf, teamUnits),
  };
}

import type { AppError } from '../api/generated/AppError';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistoryResult } from '../api/generated/HistoryResult';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { TeamCalendar } from '../api/generated/TeamCalendar';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapModel } from '../domain/mapModel';
import type { ForecastTeams } from '../domain/pace/teamPace';
import type { Links } from '../domain/workspace';
import type { ProjectMemory } from '../state/projectPrefs';

/**
 * What the workspace hands to each content view and to the detail panel.
 * Built once per data / profile / level change by `views/workspace`.
 */
export interface ViewContext {
  model: MapModel;
  profile: Profile;
  /** Every fetched item by id (cards, groups, and items below the card level). */
  byId: Map<number, WorkItem>;
  /** Direct predecessors / successors between cards (rolled-up edges). */
  links: Links;
  /** Card ids with no open direct predecessor. */
  ready: Set<number>;
  /**
   * Reference time for "stale" / "late" / "current sprint": the fetch time when known (or the
   * newest `changed` date if later), else the newest `changed` date, else the clock. ISO 8601.
   */
  asOf: string;
  /**
   * The team's working days and days off (`Snapshot.calendar`). Null when the server gave none:
   * then every day counts as a working day.
   */
  calendar: TeamCalendar | null;
  /**
   * Team lanes (#153), when the snapshot holds more than the primary team: the Roadmap draws one
   * lane per team. Then `model` and `byId` hold every team's items. Absent otherwise.
   */
  lanes?: { snapshot: Snapshot; wholeProject: boolean };
  /**
   * The whole project's teams (`Snapshot.forecast_teams`): the forecasts run each team at its own
   * pace. Absent for a team's snapshot and for one cached without them.
   */
  forecastTeams?: ForecastTeams;
  /** The named team of a team's snapshot (`snapshotTeam`): the forecast's seed. Absent for the whole project. */
  team?: string;
  /** The active project's name, for file names (the exports). Absent when unknown. */
  projectName?: string;
}

export interface ViewActions {
  /** Select a card (opens the detail panel) or clear the selection with null. */
  select(id: number | null): void;
  /** Open the item in the system browser (server page). */
  openItem(id: number): void;
  /** Set Cards to another level (an index into `profile.levels`), as the toolbar's Cards choice does. */
  setCardLevel(level: number): void;
  /** Collapse or expand a map row. `null` is the "Ungrouped" row. */
  toggleGroup(groupId: number | null): void;
  /**
   * History snapshots of the active project (`Client.history`), or the failure. Never rejects. The
   * host caches past instants, so asking again is cheap.
   */
  loadHistory(request: HistoryRequest): Promise<HistoryResult | AppError>;
  /** Reset the toolbar filters (search, status, ready only, priority) to none, for an empty state's "Clear filters". */
  clearFilters?: () => void;
  /**
   * Keep a Sprint view choice for the active project (#58): the selected sprint, the Pace panel's
   * open state, overlays and "Working days only". Merged part by part into what it remembers.
   */
  remember?: (patch: SprintViewState) => void;
}

/** A rendered content view. Filtering and selection must not rebuild the DOM. */
export interface ContentView {
  /** Show only the cards for which `visible(id)` is true; update any "n of m" count the view owns. */
  setFilter(visible: (id: number) => boolean): void;
  /** Mark the selected card (null for none) and scroll it into view if hidden off-screen. */
  setSelected(id: number | null): void;
  /** Remove listeners and observers. The container is emptied by the next render. */
  destroy(): void;
}

/**
 * Sprint-only state the active project remembers (#58), handed to the Sprint view when it renders.
 * An absent part takes the view's default; a sprint that no longer exists is ignored.
 */
export type SprintViewState = Pick<ProjectMemory, 'sprint' | 'pace'>;

/** Map-only state kept by the workspace. */
export interface MapViewState {
  /** Row keys (group item id, or null for "Ungrouped") shown as a thin collapsed band. */
  collapsed: ReadonlySet<number | null>;
}

/** A filter of the cards a content view shows. */
export type Visible = (id: number) => boolean;

/**
 * The props of a React content view (`XView`). The workspace
 * renders it again with a new `visible` or `selected` only; keep the heavy parts memoised on `ctx`
 * so filtering and selection do not rebuild them. `selected` is a new object on every selection,
 * of the same card again too: an effect on it scrolls the card into view again. A view with more
 * inputs (the Overview's `open`, the Map's rows, the Sprint view's memory) adds its own props.
 */
export interface ContentViewProps {
  ctx: ViewContext;
  actions: ViewActions;
  visible: Visible;
  selected: { id: number | null };
}

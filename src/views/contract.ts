import type { AppError } from '../api/generated/AppError';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistoryResult } from '../api/generated/HistoryResult';
import type { Profile } from '../api/generated/Profile';
import type { TeamCalendar } from '../api/generated/TeamCalendar';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapModel } from '../domain/mapModel';
import type { Links } from '../domain/workspace';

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

/** Map-only state kept by the workspace. */
export interface MapViewState {
  /** Row keys (group item id, or null for "Ungrouped") shown as a thin collapsed band. */
  collapsed: ReadonlySet<number | null>;
}

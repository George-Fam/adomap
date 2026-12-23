import type { AppError } from '../api/generated/AppError';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistoryResult } from '../api/generated/HistoryResult';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { TeamCalendar } from '../api/generated/TeamCalendar';
import type { WorkItem } from '../api/generated/WorkItem';
import type { ItemLinks } from '../domain/linkItems';
import type { MapColumn, MapModel } from '../domain/mapModel';
import type { ForecastTeams } from '../domain/pace/teamPace';
import type { PaceUnits } from '../domain/pace/teamUnit';
import type { BurndownUnit } from '../domain/pace/unit';
import type { Links } from '../domain/workspace';
import type { ProjectMemory } from '../state/projectPrefs';

export interface ViewContext {
  model: MapModel;
  profile: Profile;
  byId: Map<number, WorkItem>;
  linkItems: Map<number, WorkItem>;
  links: Links;
  openItemLinks: ItemLinks;
  ready: Set<number>;
  isOwn: (item: WorkItem) => boolean;
  sprints: ReadonlyMap<string, MapColumn>;
  asOf: string;
  calendar: TeamCalendar | null;
  lanes?: { snapshot: Snapshot; wholeProject: boolean };
  forecastTeams?: ForecastTeams;
  team?: string;
  units?: PaceUnits;
  projectName?: string;
}

export type GroupKey = number | null;

export interface ViewActions {
  select(id: number | null): void;
  openItem(id: number): void;
  setCardLevel(level: number): void;
  setTeamUnit?(team: string, unit: BurndownUnit | null): void;
  toggleGroup(key: GroupKey): void;
  setGroupsOpen(keys: readonly GroupKey[], open: boolean): void;
  loadHistory(request: HistoryRequest): Promise<HistoryResult | AppError>;
  clearFilters?: () => void;
  remember?: (patch: SprintViewState & AttentionViewState & WavesViewState) => void;
}

export type AttentionViewState = Pick<ProjectMemory, 'snoozes'>;
export type WavesViewState = Pick<ProjectMemory, 'focus'>;
export type SprintViewState = Pick<ProjectMemory, 'sprint' | 'pace'>;

export interface MapViewState {
  collapsed: ReadonlySet<GroupKey>;
}

export type Visible = (id: number) => boolean;

// Memoise heavy work on ctx so visible and selected updates do not rebuild it.
// selected is a fresh object on every selection (even of the same card) so effects re-run to scroll it into view.
export interface ContentViewProps {
  ctx: ViewContext;
  actions: ViewActions;
  visible: Visible;
  selected: { id: number | null };
}

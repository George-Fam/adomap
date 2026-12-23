import type { ReactNode } from 'react';
import { DEFAULT_VIEW, type ViewMode } from '../../domain/workspace';
import { createProjectMemory, type ProjectMemory } from '../../state/projectPrefs';
// Keep view stylesheets in the initial bundle so lazy chunks cannot append CSS after Fluent's styles and override them.
import '../../styles/attention.css';
import '../../styles/blockers.css';
import '../../styles/map.css';
import '../../styles/overview.css';
import '../../styles/panel.css';
import '../../styles/chart.css';
import '../../styles/roadmap.css';
import '../../styles/lanes.css';
import '../../styles/rollup.css';
import '../../styles/sprint.css';
import '../../styles/burndown.css';
import '../../styles/table.css';
import '../../styles/waves.css';
import { DIALOG_PARTS } from '../app/openDialogs';
import { createPart, type Part } from '../app/part';
import type { ContentViewProps, MapViewState } from '../contract';

export interface ViewInput {
  props: ContentViewProps;
  // Same as props, but across all fetched teams for views with team lanes.
  full: ContentViewProps;
  map: MapViewState;
  filter: string | undefined;
  openView: (view: ViewMode, filter?: string) => void;
  recall: () => ProjectMemory;
}

type DrawView = (input: ViewInput) => ReactNode;

export const VIEW_PARTS: Record<ViewMode, Part<DrawView>> = {
  overview: createPart(async () => {
    const { OverviewView } = await import('../overview');
    return ({ props, openView, recall }) => (
      <OverviewView {...props} open={openView} workingOnly={recall().pace?.workingOnly ?? false} />
    );
  }),
  sprint: createPart(async () => {
    const { SprintView } = await import('../sprint');
    return ({ props, recall }) => <SprintView {...props} memory={recall()} />;
  }),
  rollup: createPart(async () => {
    const { RollupView } = await import('../rollup');
    return ({ props }) => <RollupView {...props} />;
  }),
  roadmap: createPart(async () => {
    const [{ RoadmapView }, { LanesView }] = await Promise.all([import('../roadmap'), import('../roadmap/lanesView')]);
    return ({ full, map }) =>
      full.ctx.lanes ? (
        <LanesView {...full} state={map} input={full.ctx.lanes} />
      ) : (
        <RoadmapView {...full} state={map} />
      );
  }),
  map: createPart(async () => {
    const { MapView } = await import('../map');
    return ({ props, map }) => <MapView {...props} state={map} />;
  }),
  waves: createPart(async () => {
    const { WavesView } = await import('../waves');
    return ({ props }) => <WavesView {...props} />;
  }),
  attention: createPart(async () => {
    const { AttentionView } = await import('../attention');
    return ({ props, filter, recall }) => <AttentionView {...props} open={filter} memory={recall()} />;
  }),
  blockers: createPart(async () => {
    const { BlockersView } = await import('../blockers');
    return ({ full }) => <BlockersView {...full} />;
  }),
  table: createPart(async () => {
    const { TableView } = await import('../table');
    return ({ props }) => <TableView {...props} />;
  }),
};

export const PANEL_PART = createPart(() => import('../panel').then((m) => m.DetailPanel));

export const ALL_PARTS: ReadonlyArray<Part<unknown>> = [...Object.values(VIEW_PARTS), PANEL_PART, ...DIALOG_PARTS];

export function loadRememberedView(projectId: string | undefined): void {
  const view = projectId === undefined ? undefined : createProjectMemory().recall(projectId).view;
  void VIEW_PARTS[view ?? DEFAULT_VIEW].load();
}

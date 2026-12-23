import type { ReactNode, Ref } from 'react';
import { openedView, type StatusFilter, type ViewMode } from '../../domain/workspace';
import { createProjectMemory, type ProjectMemory } from '../../state/projectPrefs';
// Keep view stylesheets in the initial bundle so lazy chunks cannot append CSS after Fluent's styles and override them.
import '../../styles/attention.css';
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
import type { MarkPlace } from '../overview/reading';

export interface ViewInput {
  props: ContentViewProps;
  // Same as props, but across all fetched teams for views with team lanes.
  full: ContentViewProps;
  map: MapViewState;
  filter: string | undefined;
  status: StatusFilter;
  team: string | null;
  openView: (view: ViewMode, filter?: string) => void;
  recall: () => ProjectMemory;
  // Same text for data about the same project, team, filter and profile; a refresh does not change it.
  subject: string;
  marks: MarkPlace | undefined;
  focusCard: Ref<(id: number) => void>;
}

type DrawView = (input: ViewInput) => ReactNode;

export const VIEW_PARTS: Record<ViewMode, Part<DrawView>> = {
  overview: createPart(async () => {
    const { OverviewView } = await import('../overview');
    return ({ props, team, subject, openView, recall, marks }) => {
      const { pace, snoozes } = recall();
      return (
        <OverviewView
          {...props}
          team={team}
          open={openView}
          workingOnly={pace?.workingOnly ?? false}
          snoozes={snoozes}
          subject={subject}
          marks={marks}
        />
      );
    };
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
    return ({ full, map, status }) =>
      full.ctx.lanes ? (
        <LanesView {...full} state={map} status={status} input={full.ctx.lanes} />
      ) : (
        <RoadmapView {...full} state={map} status={status} />
      );
  }),
  waves: createPart(async () => {
    const { WavesView } = await import('../waves');
    return ({ props, status, focusCard, recall }) => (
      <WavesView {...props} status={status} focusCard={focusCard} memory={recall()} />
    );
  }),
  attention: createPart(async () => {
    const { AttentionView } = await import('../attention');
    return ({ props, filter, team, recall }) => (
      <AttentionView {...props} team={team} open={filter} memory={recall()} />
    );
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
  void VIEW_PARTS[openedView(view).view].load();
}

import { Accordion, AccordionHeader, AccordionItem, AccordionPanel } from '@fluentui/react-components';
import { shareHistory } from '../../../domain/pace/share';
import { ChartRegion } from '../../shared/chart/region';
import type { PaceChart, PaceContext } from './types';
import { burndown } from './burndown';
import { criticalPath } from './critical-path';
import { cumulativeFlow } from './cumulative-flow';
import { forecast } from './forecast';
import { velocity } from './velocity';

export const CHARTS: readonly PaceChart[] = [burndown, cumulativeFlow, velocity, forecast, criticalPath];

export { shareHistory as sharedHistory };

function PaceCharts({ ctx, charts }: { ctx: PaceContext; charts: readonly PaceChart[] }) {
  if (charts.length === 0) return <p className="pace-empty sprint-muted">No pace charts yet.</p>;
  return (
    <>
      {charts.map((chart) => (
        <ChartRegion
          key={chart.id}
          id={`pace-${chart.id}`}
          title={chart.title}
          className={chart.wide ? 'pace-wide' : undefined}
          hostClass={chart.hostClass}
        >
          <chart.View ctx={ctx} />
        </ChartRegion>
      ))}
    </>
  );
}

export function PacePanel(props: {
  ctx: PaceContext;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  charts?: readonly PaceChart[];
}) {
  const { ctx, open, charts = CHARTS } = props;
  return (
    <Accordion
      className="pace"
      collapsible
      openItems={open ? ['pace'] : []}
      onToggle={(_, data) => {
        props.onOpenChange(data.openItems.includes('pace'));
      }}
    >
      <AccordionItem value="pace">
        <AccordionHeader as="h3" className="pace-summary">
          Sprint charts
        </AccordionHeader>
        <AccordionPanel className="pace-body">
          <PaceCharts ctx={ctx} charts={charts} />
        </AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
}

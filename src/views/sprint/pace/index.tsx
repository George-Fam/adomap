import { Accordion, AccordionHeader, AccordionItem, AccordionPanel } from '@fluentui/react-components';
import { Fragment, useState } from 'react';
import { shareHistory } from '../../../domain/pace/share';
import { ChartRegion } from '../../shared/chart/region';
import { PointsBanner, pointsAt } from './points-note';
import type { PaceChart, PaceContext } from './types';
import { burndown } from './burndown';
import { criticalPath } from './critical-path';
import { cumulativeFlow } from './cumulative-flow';
import { forecast } from './forecast';
import { SharedUnits } from './unit-line';
import { velocity } from './velocity';

export const CHARTS: readonly PaceChart[] = [burndown, cumulativeFlow, velocity, forecast, criticalPath];

export { shareHistory as sharedHistory };

function PaceCharts({ ctx, charts }: { ctx: PaceContext; charts: readonly PaceChart[] }) {
  if (charts.length === 0) return <p className="pace-empty sprint-muted">No pace charts yet.</p>;
  const elsewhere = pointsAt(ctx).kind !== 'here';
  return (
    <>
      <PointsBanner ctx={ctx} />
      {charts
        .filter((chart) => !(elsewhere && chart.points))
        .map((chart) => (
          <Fragment key={chart.id}>
            {chart.id === 'velocity' && <SharedUnits ctx={ctx} />}
            <ChartRegion
              id={`pace-${chart.id}`}
              title={chart.title}
              className={chart.wide ? 'pace-wide' : undefined}
              hostClass={chart.hostClass}
            >
              <chart.View ctx={ctx} />
            </ChartRegion>
          </Fragment>
        ))}
    </>
  );
}

export function PacePanel({ ctx, charts = CHARTS }: { ctx: PaceContext; charts?: readonly PaceChart[] }) {
  const [open, setOpen] = useState(ctx.prefs?.open ?? false);
  return (
    <Accordion
      className="pace"
      collapsible
      openItems={open ? ['pace'] : []}
      onToggle={(_, data) => {
        const now = data.openItems.includes('pace');
        setOpen(now);
        ctx.prefs?.onOpenChange(now);
      }}
    >
      <AccordionItem value="pace">
        <AccordionHeader as="h3" className="pace-summary">
          Pace
        </AccordionHeader>
        <AccordionPanel className="pace-body">
          <PaceCharts ctx={ctx} charts={charts} />
        </AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
}

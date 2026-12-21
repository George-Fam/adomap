import { Accordion, AccordionHeader, AccordionItem, AccordionPanel } from '@fluentui/react-components';
import { useEffect, useRef, useState } from 'react';
import { shareHistory } from '../../../domain/pace/share';
import { ChartRegion } from '../../shared/chart/region';
import { PointsBanner, pointsAt } from './points-note';
import type { PaceChart, PaceContext } from './types';
import { burndown } from './burndown';
import { criticalPath } from './critical-path';
import { cumulativeFlow } from './cumulative-flow';
import { forecast } from './forecast';
import { velocity } from './velocity';

/**
 * The charts of the Pace panel, in display order. To add one: a file `pace/<name>.ts` exporting a
 * `PaceChart`, and one line here.
 */
export const CHARTS: readonly PaceChart[] = [burndown, cumulativeFlow, velocity, forecast, criticalPath];

export { shareHistory as sharedHistory };

/** Transition only: a chart not converted to React yet, drawn by its `render` into an element React leaves empty. */
function LegacyChart({ chart, ctx }: { chart: PaceChart; ctx: PaceContext }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    const view = chart.render?.(host, ctx);
    return () => {
      view?.destroy();
      host.replaceChildren();
    };
  }, [chart, ctx]);
  return <div ref={ref} />;
}

/** The charts, drawn while the panel is open. With the points on another level: the note once, and only the charts that do not count points. */
function PaceCharts({ ctx, charts }: { ctx: PaceContext; charts: readonly PaceChart[] }) {
  if (charts.length === 0) return <p className="pace-empty sprint-muted">No pace charts yet.</p>;
  const elsewhere = pointsAt(ctx).kind !== 'here';
  return (
    <>
      <PointsBanner ctx={ctx} />
      {charts
        .filter((chart) => !(elsewhere && chart.points))
        .map((chart) => (
          <ChartRegion
            key={chart.id}
            id={`pace-${chart.id}`}
            title={chart.title}
            className={chart.wide ? 'pace-wide' : undefined}
            hostClass={chart.hostClass}
          >
            {chart.View ? <chart.View ctx={ctx} /> : <LegacyChart chart={chart} ctx={ctx} />}
          </ChartRegion>
        ))}
    </>
  );
}

/**
 * The collapsible "Pace" panel of the Sprint view: one titled region per chart of `CHARTS`. The
 * charts are drawn only while the panel is open (they may load history).
 */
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

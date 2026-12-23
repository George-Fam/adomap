import { chartSvg, type Composed, type RenderInto } from '../shared/chart/still';
import type { Overlay } from '../sprint/pace/overlays';
import { burndown } from '../sprint/pace/burndown';
import { forecast } from '../sprint/pace/forecast';
import { velocity } from '../sprint/pace/velocity';
import type { Report } from './data';
import { CHART_WIDTH } from './definition';
import { dateRange } from './text';

export interface ChartChoices {
  workingOnly: boolean;
  overlays: ReadonlySet<Overlay>;
}

// pdfmake ignores paint-order and would draw the light outline of a label over the label itself.
function withoutHalos(chart: Composed): Composed {
  const svg = chart.svg.replace(/style="([^"]*paint-order[^"]*)"/g, (_, style: string) => {
    const kept = style.split(';').filter((d) => !/^(paint-order|stroke[\w-]*):/.test(d));
    return `style="${kept.join(';')}"`;
  });
  return { ...chart, svg };
}

// The charts of the Pace panel, always in light colours. Bars per day are left out: they have no legend outside the page.
export async function reportCharts(
  { data, missing, pace, counted }: Report,
  scope: string,
  { workingOnly, overlays }: ChartChoices,
  render: RenderInto,
): Promise<Composed[]> {
  if (!pace || !counted) return [];
  const sprint = pace.view.model.columns[pace.sprint];
  const dates = sprint ? dateRange(sprint.start, sprint.finish) : '';
  const basis = [scope, data.forecast.note].filter(Boolean).join(', ');
  // Without its history a chart would be a line of text that asks to refresh; page 1 says what is missing.
  const jobs = [
    ...(missing?.sprint
      ? []
      : [{ chart: burndown, ctx: pace, subtitle: `${sprint?.name ?? ''}${dates ? `, ${dates}` : ''}` }]),
    ...(missing?.forecast ? [] : [{ chart: forecast, ctx: counted, subtitle: basis, plain: true }]),
    { chart: velocity, ctx: counted, subtitle: basis },
  ];
  const kept = [...overlays].filter((o) => o !== 'per_day');
  const out: Composed[] = [];
  for (const job of jobs)
    out.push(withoutHalos(await chartSvg({ ...job, workingOnly, overlays: kept }, CHART_WIDTH, 'light', render)));
  return out;
}

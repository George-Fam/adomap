import type { MapColumn } from '../domain/mapModel';
import type { ForecastPlan } from '../domain/pace/forecast';

const col = (n: number, start: string, finish: string): MapColumn => ({
  path: `P\\Sprint ${n}`,
  name: `Sprint ${n}`,
  start,
  finish,
});

export const FORECAST_COLUMNS: MapColumn[] = [
  col(1, '2026-01-05', '2026-01-16'),
  col(2, '2026-01-19', '2026-01-30'),
  col(3, '2026-02-02', '2026-02-13'),
  col(4, '2026-02-16', '2026-02-27'),
];

// Between sprint 2 and sprint 3 so there is no running sprint and the first forecast sprint is whole.
export const FORECAST_AS_OF = '2026-01-31T12:00:00Z';

// Constant 10 pts per sprint so the forecast percentiles are deterministic.
export const TEN_A_SPRINT: ForecastPlan = {
  boundaries: [
    {
      label: 'Start of Sprint 2',
      at: Date.parse('2026-01-19T00:00:00Z'),
      instant: '2026-01-19T00:00:00Z',
      sprint: 1,
    },
    { label: 'Now', at: Date.parse(FORECAST_AS_OF), instant: FORECAST_AS_OF, sprint: null },
  ],
  sample: [0, 1, 2].map((i) => ({ index: i, name: `Sprint ${i + 1}`, value: 10 })),
};

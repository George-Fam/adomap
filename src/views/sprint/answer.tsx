import { Button } from '@fluentui/react-components';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { isAppError } from '../../api/client';
import { workingDaysBetween } from '../../domain/calendar';
import { shownSprint } from '../../domain/currentSprint';
import type { MapColumn } from '../../domain/mapModel';
import { sprintPace, type SprintPace } from '../../domain/overview/pace';
import { burndownPlan } from '../../domain/pace/burndown';
import { cycleUnit } from '../../domain/pace/cycleTime';
import { USUAL_LABEL, usualDetail } from '../../domain/pace/usual';
import { calendarDays, columnEnd, columnStart, isFinished, time } from '../../domain/sprints';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';
import { useBurndownUnit, useWorkingOnly } from './pace/day-axis';
import { forecastToday } from './pace/forecast';
import { Cautions, How } from './pace/how';
import { countedPace, paceInput, type PaceContext } from './pace/types';
import { UnitLine } from './pace/unit-line';

function timeLeft(col: MapColumn, { asOf, calendar }: ViewContext): string | null {
  const [start, end, now] = [columnStart(col), columnEnd(col), time(asOf)];
  if (start === null || end === null || now === null || now < start || isFinished(col, asOf)) return null;
  return plural(calendar ? workingDaysBetween(calendar, now, end) : calendarDays(now, end), cycleUnit(calendar));
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="sprint-answer-row">
    <dt>{label}</dt>
    <dd>{children}</dd>
  </div>
);

// The comparison needs the history of the sprint and of the six before it. The sprint Overview compares is asked for
// at once: it is the same request, and hosts keep the past days. For another sprint the reader asks, or opens the
// charts. The unit is the one of the burndown, so the two never differ.
function PaceRow({ ctx, charts }: { ctx: PaceContext; charts: boolean }) {
  const { view, sprint, history } = ctx;
  const workingOnly = useWorkingOnly(ctx);
  const unit = useBurndownUnit(ctx);
  const [asked, setAsked] = useState(false);
  const wanted = asked || charts || sprint === shownSprint(view);
  const possible = useMemo(() => !('note' in burndownPlan(countedPace(ctx), 'count')), [ctx]);
  const key = useMemo(() => ({ ctx, workingOnly, unit }), [ctx, workingOnly, unit]);
  const [loaded, setLoaded] = useState<{ key: typeof key; pace: SprintPace } | null>(null);
  useEffect(() => {
    if (!wanted || !possible) return;
    let dead = false;
    void sprintPace(
      paceInput(ctx),
      view.byId.values(),
      (request) => history(request).then((r) => (isAppError(r) ? null : r.snapshots)),
      workingOnly,
      unit,
    ).then((pace) => !dead && setLoaded({ key, pace }));
    return () => {
      dead = true;
    };
  }, [wanted, possible, ctx, view, history, workingOnly, unit, key]);
  if (!possible) return null;
  const pace = loaded?.key === key ? loaded.pace : null;
  return (
    <Row label="Pace">
      {!wanted ? (
        <Button size="small" onClick={() => setAsked(true)}>
          Check usual pace
        </Button>
      ) : (
        <span role="status" aria-busy={pace === null}>
          {pace === null ? (
            <span className="sprint-muted">Checking usual pace…</span>
          ) : pace.kind === 'none' ? (
            <span className="sprint-muted">{pace.note}</span>
          ) : (
            <span className={`burndown-usual-${pace.status.pace}`}>
              <strong className="chip pace-verdict-label">{USUAL_LABEL[pace.status.pace]}</strong>
              {` ${usualDetail(pace.status, pace.unit, pace.sprints)}`}
            </span>
          )}
        </span>
      )}
    </Row>
  );
}

export function Answer({ ctx, charts }: { ctx: PaceContext; charts: boolean }) {
  const { view, sprint } = ctx;
  const col = view.model.columns[sprint];
  const left = col ? timeLeft(col, view) : null;
  const over = col !== undefined && isFinished(col, view.asOf);
  const forecast = useMemo(() => (over ? null : forecastToday(ctx)), [ctx, over]);
  return (
    <>
      <dl className="sprint-answer">
        {left && <Row label="Time left">{left}</Row>}
        <PaceRow key={col?.path ?? sprint} ctx={ctx} charts={charts} />
        {forecast && (
          <Row label={forecast.filtered ? 'Backlog forecast (filtered)' : 'Backlog forecast'}>
            {forecast.text}
            <Cautions list={forecast.cautions} />
          </Row>
        )}
      </dl>
      {view.units && (
        <How text="Units and counting" about="Sprint">
          <UnitLine ctx={ctx} />
        </How>
      )}
    </>
  );
}

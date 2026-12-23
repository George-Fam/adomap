import { Badge, Body1Strong } from '@fluentui/react-components';
import { unitWhy, whyText } from '../../../domain/pace/teamUnit';
import type { BurndownUnit } from '../../../domain/pace/unit';
import { paceUnit, type PaceContext } from './types';

function Row({ team, unit, why }: { team: string; unit: BurndownUnit; why: string }) {
  return (
    <li className="pace-unit">
      {team && <b>{team}</b>}
      <Badge appearance="tint" color="informative">
        {unit === 'points' ? 'Points' : 'Count'}
      </Badge>
      <span className="sprint-muted pace-unit-why">{why}</span>
    </li>
  );
}

// At panel widths of at least 1000px, sprint.css shows one list above the two side-by-side charts.
// Below that width, it hides this list and each chart shows its own.
export function SharedUnits({ ctx }: { ctx: PaceContext }) {
  if (!ctx.view.units || ctx.view.units.teams.length < 2) return null;
  return (
    <section className="pace-wide pace-units-shared" aria-label="Units for velocity and full burndown and forecast">
      <Body1Strong as="h4" className="chart-title">
        Units for velocity and full burndown and forecast
      </Body1Strong>
      <UnitLine ctx={ctx} teams />
    </section>
  );
}

export function UnitLine(props: { ctx: PaceContext; teams?: boolean; unit?: BurndownUnit; why?: string | null }) {
  const { ctx } = props;
  const { units } = ctx.view;
  if (ctx.headless || !units) return null;
  const unit = props.unit ?? paceUnit(ctx);
  const only = units.teams.length === 1 ? units.teams[0] : undefined;
  const each = props.teams && !only ? units.teams : [];
  return (
    <ul className={each.length > 0 ? 'pace-units pace-units-teams' : 'pace-units'} aria-label="Unit">
      {each.map((t) => (
        <Row key={t.team} team={t.team} unit={t.unit} why={whyText(t)} />
      ))}
      <Row team={only ? only.team : 'All teams'} unit={unit} why={props.why ?? unitWhy(units)} />
    </ul>
  );
}

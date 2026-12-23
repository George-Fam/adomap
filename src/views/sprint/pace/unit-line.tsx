import {
  Badge,
  Body1Strong,
  Button,
  Menu,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '@fluentui/react-components';
import { otherLevelText } from '../../../domain/pace/points';
import { unitWhy, whyText, type TeamUnit } from '../../../domain/pace/teamUnit';
import { parseUnit, type BurndownUnit } from '../../../domain/pace/unit';
import { useAppState } from '../../app/hooks';
import { paceUnit, type PaceContext } from './types';

const NAME = { points: 'Points', count: 'Count' } as const;

type Save = NonNullable<PaceContext['actions']['setTeamUnit']>;

function Change({ ctx, of }: { ctx: PaceContext; of: TeamUnit }) {
  const save = ctx.actions.setTeamUnit;
  if (!save || of.why.kind === 'no-field' || of.why.kind === 'no-points') return null;
  return <ChangeMenu ctx={ctx} of={of} save={save} />;
}

function ChangeMenu({ ctx, of, save }: { ctx: PaceContext; of: TeamUnit; save: Save }) {
  const busy = useAppState((s) => s.busy);
  return (
    <Menu
      checkedValues={{ unit: [of.why.kind === 'chosen' ? of.unit : 'auto'] }}
      onCheckedValueChange={(_, d) => {
        ctx.prefs?.setUnit(null);
        save(of.team, parseUnit(d.checkedItems[0]) ?? null);
      }}
    >
      <MenuTrigger disableButtonEnhancement>
        <Button
          disabledFocusable={busy}
          size="small"
          appearance="transparent"
          className="pace-unit-change"
          aria-label={`Change ${of.team}`}
        >
          Change
        </Button>
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItemRadio disabled={busy} name="unit" value="auto">{`Automatic (${of.auto})`}</MenuItemRadio>
          <MenuItemRadio disabled={busy} name="unit" value="points">
            {NAME.points}
          </MenuItemRadio>
          <MenuItemRadio disabled={busy} name="unit" value="count">
            {NAME.count}
          </MenuItemRadio>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

function Row(props: { ctx: PaceContext; team: string; unit: BurndownUnit; why: string; of?: TeamUnit }) {
  const { ctx, team, unit, why, of } = props;
  return (
    <li className="pace-unit">
      {team && <b>{team}</b>}
      <Badge appearance="tint" color="informative">
        {NAME[unit]}
      </Badge>
      <span className="sprint-muted pace-unit-why">
        {why}
        {of && <Change ctx={ctx} of={of} />}
      </span>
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

// `cards`: the chart is about the cards shown, not about the counted level.
export function UnitLine(props: {
  ctx: PaceContext;
  teams?: boolean;
  unit?: BurndownUnit;
  why?: string | null;
  cards?: boolean;
}) {
  const { ctx } = props;
  const { units } = ctx.view;
  if (ctx.headless || !units) return null;
  const unit = props.unit ?? paceUnit(ctx);
  const only = units.teams.length === 1 ? units.teams[0] : undefined;
  const level = props.cards ? null : otherLevelText(ctx.view);
  const why = [(props.why ?? unitWhy(units)).replace(/\.$/, ''), ...(level ? [level] : [])].join('. ');
  const each = props.teams && !only ? units.teams : [];
  return (
    <ul className={each.length > 0 ? 'pace-units pace-units-teams' : 'pace-units'} aria-label="Unit">
      {each.map((t) => (
        <Row key={t.team} ctx={ctx} of={t} team={t.team} unit={t.unit} why={whyText(t)} />
      ))}
      <Row ctx={ctx} of={only} team={only ? only.team : 'All teams'} unit={unit} why={why} />
    </ul>
  );
}

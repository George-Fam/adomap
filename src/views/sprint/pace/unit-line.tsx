import { Badge, Button, Menu, MenuItemRadio, MenuList, MenuPopover, MenuTrigger } from '@fluentui/react-components';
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

// The unit of one chart. Why it is this one, and the choice for each team, are in one place at the top of the tab.
// `cards`: the chart is about the cards shown, not about the counted level.
// `teams`: the unit of each team where the chart shows them apart; named when one is not that of the whole chart.
export function UnitNote(props: {
  ctx: PaceContext;
  unit?: BurndownUnit | null;
  why?: string | null;
  cards?: boolean;
  teams?: readonly { team: string; unit: BurndownUnit }[];
}) {
  const { ctx, why, teams = [] } = props;
  const unit = props.unit === undefined ? paceUnit(ctx) : props.unit;
  const apart = teams.some((t) => t.unit !== unit);
  const level = props.cards ? null : otherLevelText(ctx.view);
  const parts = [
    ...(unit ? [`Unit: ${NAME[unit]}`] : []),
    ...(apart ? [`By team: ${teams.map((t) => `${t.team} ${NAME[t.unit]}`).join(', ')}`] : []),
    ...(why ? [why] : []),
    ...(level ? [level] : []),
  ];
  return <p className="sprint-muted pace-note">{`${parts.join('. ')}.`}</p>;
}

export function UnitLine({ ctx }: { ctx: PaceContext }) {
  const { units } = ctx.view;
  if (ctx.headless || !units) return null;
  const only = units.teams.length === 1 ? units.teams[0] : undefined;
  const level = otherLevelText(ctx.view);
  const why = [unitWhy(units).replace(/\.$/, ''), ...(level ? [level] : [])].join('. ');
  return (
    <ul className="pace-units" aria-label="Unit">
      {!only &&
        units.teams.map((t) => <Row key={t.team} ctx={ctx} of={t} team={t.team} unit={t.unit} why={whyText(t)} />)}
      <Row ctx={ctx} of={only} team={only ? only.team : 'All teams'} unit={paceUnit(ctx)} why={why} />
    </ul>
  );
}

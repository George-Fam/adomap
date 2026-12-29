import { Badge, Body1, Button, Caption1, Tooltip } from '@fluentui/react-components';
import { ArrowDownloadRegular, CopyRegular } from '@fluentui/react-icons';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { toCsv, type CsvTable } from '../../domain/export/csv';
import { toTsv } from '../../domain/export/files';
import { highestLevelWithCards } from '../../domain/mapModel';
import '../../styles/emptyState.css';
import type { ViewActions, ViewContext } from '../contract';
import { canDownload, copyText, saveText } from './exportActions';
import { stateClasses } from './helpers';
import { notify } from './toast';

export function EmptyState({
  text,
  action,
  hidden,
  className,
}: {
  text: string;
  action?: { label: string; run: () => void };
  hidden?: boolean;
  className?: string;
}) {
  return (
    <div className={className ? `es ${className}` : 'es'} role="status" hidden={hidden}>
      <Body1 as="p" className="es-text">
        {text}
      </Body1>
      {action && <Button onClick={action.run}>{action.label}</Button>}
    </div>
  );
}

export function NoMatch({
  actions,
  hidden,
  className,
}: {
  actions: ViewActions;
  hidden?: boolean;
  className?: string;
}) {
  const clear = actions.clearFilters;
  return (
    <EmptyState
      text="No cards match the filters."
      action={clear ? { label: 'Clear filters', run: () => clear() } : undefined}
      hidden={hidden}
      className={className}
    />
  );
}

const ONE_TEAM = {
  before: 'Listed and counted items are from',
  after: '. Whole project in Scope covers all teams.',
};

export function TeamNote({ team }: { team: string | null }) {
  if (team === null) return null;
  return (
    <Caption1 as="p" className="team-note">
      {ONE_TEAM.before}{' '}
      <span className="team-note-name" title={team}>
        {team}
      </span>
      {ONE_TEAM.after}
    </Caption1>
  );
}

export function NoCards({ ctx, actions }: { ctx: ViewContext; actions: ViewActions }) {
  const { text, other } = noCardsHint(ctx);
  return (
    <EmptyState
      text={text}
      action={other && { label: `Show ${other.name}`, run: () => actions.setCardLevel(other.level) }}
    />
  );
}

export const allHidden = (project: string): string =>
  `All levels in ${project} are hidden, so there is nothing to show. Open Profile to show a level under Levels, or its types under Types.`;

export const NO_ITEMS = 'No work items were found for this team or project.';

export function noCardsHint(ctx: ViewContext): { text: string; other?: { level: number; name: string } } {
  const { profile, model, byId } = ctx;
  const here = profile.levels[model.cardLevel]?.name;
  const items = [...byId.values()];
  if (items.length === 0) return { text: NO_ITEMS };
  // Prefer a level at or below Rows to keep the rows; otherwise fall back to the nearest level above.
  // Pass iterations: [] so a planned Rows level does not win over a lower level whose cards are all unplanned.
  let other: number | null = null;
  for (let rows = model.groupLevel; rows >= 0 && other === null; rows--)
    other = highestLevelWithCards({ items, iterations: [] }, profile, rows);
  const text = here ? `No ${here} items to show.` : 'No cards to show at these levels.';
  if (other === null) return { text: `${text} Check the levels in Profile.` };
  return { text, other: { level: other, name: profile.levels[other]?.name ?? 'another level' } };
}

export function StateBadge({
  item,
  profile,
  className,
  inTip = false,
}: {
  item: WorkItem;
  profile: Profile;
  className?: string;
  // The badge has a native title with the full state name; with an arranged card
  // tooltip, inTip leaves it out so no second tooltip opens on top.
  inTip?: boolean;
}) {
  const cls = ['state-badge', ...stateClasses(item, profile), className].filter(Boolean).join(' ');
  return (
    <Badge appearance="tint" shape="rounded" className={cls} title={inTip ? undefined : item.state}>
      <span className="state-badge-text">{item.state}</span>
    </Badge>
  );
}

// Includes a UTF-8 BOM in exported CSV so Excel opens it with the right encoding.
export function ExportButtons({ table, fileName }: { table: () => CsvTable; fileName: () => string }) {
  return (
    <span className="export-actions">
      {canDownload() && (
        <Button
          size="small"
          icon={<ArrowDownloadRegular />}
          onClick={() =>
            void saveText(fileName(), 'text/csv;charset=utf-8', toCsv(table(), { bom: true })).then((r) =>
              notify(r.line, r.failed ? 'error' : 'success'),
            )
          }
        >
          Export CSV
        </Button>
      )}
      <Tooltip content="Copy table as tab-separated values" relationship="description">
        <Button
          size="small"
          icon={<CopyRegular />}
          onClick={() =>
            void copyText(toTsv(table())).then((ok) =>
              notify(ok ? 'Copied.' : 'Could not copy to clipboard.', ok ? 'success' : 'error'),
            )
          }
        >
          Copy
        </Button>
      </Tooltip>
    </span>
  );
}

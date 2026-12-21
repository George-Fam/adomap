import { Badge, Body1, Button, Tooltip } from '@fluentui/react-components';
import { ArrowDownloadRegular, CopyRegular } from '@fluentui/react-icons';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { toCsv, type CsvTable } from '../../domain/export/csv';
import { toTsv } from '../../domain/export/files';
import '../../styles/emptyState.css';
import type { ViewActions, ViewContext } from '../contract';
import { canDownload, copyText, saveText } from './exportActions';
import { stateClasses } from './helpers';
import { notify } from './toast';

/** One line saying why a view is empty, and at most one action. */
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

/**
 * "No card matches the filters" with a Clear filters action when the workspace offers one.
 */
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
      text="No card matches the filters."
      action={clear ? { label: 'Clear filters', run: () => clear() } : undefined}
      hidden={hidden}
      className={className}
    />
  );
}

/**
 * The view has no cards at the chosen levels: names the level and offers the highest other level
 * that has items (from the profile's levels and the loaded items).
 */
export function NoCards({ ctx, actions }: { ctx: ViewContext; actions: ViewActions }) {
  const { text, other } = noCardsHint(ctx);
  return (
    <EmptyState
      text={text}
      action={other && { label: `Show ${other.name}`, run: () => actions.setCardLevel(other.level) }}
    />
  );
}

/** What a view with no cards at the chosen levels says, and the other level it offers, if any. */
export function noCardsHint(ctx: ViewContext): { text: string; other?: { level: number; name: string } } {
  const { profile, model, byId } = ctx;
  const here = profile.levels[model.cardLevel]?.name;
  const typeLevel = new Map<string, number>();
  profile.levels.forEach((l, i) => l.types.forEach((t) => typeLevel.set(t, i)));
  const has = new Set<number>();
  for (const it of byId.values()) {
    const i = typeLevel.get(it.item_type);
    if (i !== undefined) has.add(i);
  }
  has.delete(model.cardLevel);
  const other = [...has].sort((a, b) => a - b)[0];
  const text = here ? `No ${here} items to show.` : 'No cards to show at these levels.';
  if (other === undefined) return { text: `${text} Check the levels in Profile.` };
  return { text, other: { level: other, name: profile.levels[other]?.name ?? 'another level' } };
}

/**
 * An item's state as a tint `Badge`, coloured by its state category in the profile (`s-<category>`,
 * `is-blocked` over it), as the legacy state chips.
 */
export function StateBadge({ item, profile, className }: { item: WorkItem; profile: Profile; className?: string }) {
  const cls = ['state-badge', ...stateClasses(item, profile), className].filter(Boolean).join(' ');
  return (
    <Badge appearance="tint" shape="rounded" className={cls}>
      {item.state}
    </Badge>
  );
}

/**
 * "Export CSV" (a file with a byte order mark, for Excel) and "Copy" (tab-separated, for a
 * spreadsheet) of `table`, both read at click time; the outcome in a toast. Without a way to offer
 * a file only "Copy".
 */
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
      <Tooltip content="Copy the table to the clipboard, tab-separated" relationship="description">
        <Button
          size="small"
          icon={<CopyRegular />}
          onClick={() =>
            void copyText(toTsv(table())).then((ok) =>
              notify(ok ? 'Copied.' : 'Could not copy.', ok ? 'success' : 'error'),
            )
          }
        >
          Copy
        </Button>
      </Tooltip>
    </span>
  );
}

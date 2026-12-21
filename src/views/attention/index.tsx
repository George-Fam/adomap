import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Body1Strong,
  Button,
  Caption1,
  CounterBadge,
  List,
  ListItem,
  Toolbar,
  ToolbarRadioButton,
  ToolbarRadioGroup,
  type AccordionToggleEventHandler,
} from '@fluentui/react-components';
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ContentViewProps, ViewActions, ViewContext } from '../contract';
import '../../styles/attention.css';
import { cardRows } from '../../domain/workspace';
import { DEFAULT_STALE_DAYS, runRules, type Hit as RuleHit } from './model';
import { EmptyState, NoMatch, StateBadge } from '../shared/ui';

const THRESHOLDS = [7, 14, 30] as const;

/** One hit: drawn again only when its selection changes. */
const Hit = memo(function Hit({
  hit,
  ctx,
  actions,
  selected,
}: {
  hit: RuleHit;
  ctx: ViewContext;
  actions: ViewActions;
  selected: boolean;
}) {
  const it = ctx.byId.get(hit.id);
  if (!it) return null;
  return (
    <ListItem
      className={`att-row${selected ? ' selected' : ''}`}
      data-id={String(hit.id)}
      aria-current={selected ? 'true' : undefined}
      aria-label={`#${it.id} ${it.title}, ${it.item_type}, ${it.state}: ${hit.detail}`}
      onAction={() => actions.select(hit.id)}
      onKeyDown={(e) => {
        // Handled here: the drawer takes the focus at once, and the key's default action would press its first button.
        if (e.key !== 'Enter' || e.target !== e.currentTarget) return;
        e.preventDefault();
        actions.select(hit.id);
      }}
    >
      <span className="att-id">{`#${it.id}`}</span>
      <span className="att-item-title">{it.title}</span>
      <span className="att-type">{it.item_type}</span>
      <span className="att-state">
        <StateBadge item={it} profile={ctx.profile} />
      </span>
      <span className="att-detail">{hit.detail}</span>
    </ListItem>
  );
});

/** "What needs my action this week?": rule hits grouped by rule. */
export function AttentionView({ ctx, actions, visible, selected }: ContentViewProps) {
  const [staleDays, setStaleDays] = useState<number>(DEFAULT_STALE_DAYS);
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const body = useRef<HTMLDivElement>(null);
  /** The rule whose section a chip asked to show, scrolled to once it is open. */
  /** A section opened from its chip: scrolled to once drawn open (a new object each time). */
  const [scrollTo, setScrollTo] = useState<{ key: string } | null>(null);

  const cards = useMemo(
    () => cardRows(ctx.model).map((r) => ({ item: r.item, column: r.column, grouped: r.group !== null })),
    [ctx.model],
  );
  const results = useMemo(
    () =>
      runRules({
        items: [...ctx.byId.values()],
        cards,
        columns: ctx.model.columns,
        profile: ctx.profile,
        asOf: ctx.asOf,
        ready: ctx.ready,
        staleDays,
      }),
    [ctx.byId, ctx.model.columns, ctx.profile, ctx.asOf, ctx.ready, cards, staleDays],
  );

  useLayoutEffect(() => {
    if (scrollTo) body.current?.querySelector(`#att-${scrollTo.key}`)?.scrollIntoView({ block: 'start' });
  }, [scrollTo]);

  // On `selected`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected.id === null) return;
    for (const row of body.current?.querySelectorAll<HTMLElement>('.att-row.selected') ?? [])
      if (row.offsetParent !== null) {
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      }
  }, [selected]);

  const shown = useMemo(
    () =>
      results
        .filter((r) => r.off === null)
        .map((r) => ({ r, hits: r.hits.filter((hit) => !hit.card || visible(hit.id)) })),
    [results, visible],
  );
  const sum = shown.reduce((n, s) => n + s.hits.length, 0);
  const filtered = cards.some((c) => !visible(c.item.id));
  const off = results.filter((r) => r.off !== null);
  const openItems = useMemo(() => shown.map((s) => s.r.key).filter((k) => !collapsed.has(k)), [shown, collapsed]);

  const setOpen = (key: string, open: boolean): void =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (open) next.delete(key);
      else next.add(key);
      return next;
    });
  const onToggle: AccordionToggleEventHandler<string> = (_, data) => setOpen(data.value, collapsed.has(data.value));

  return (
    <div className="att">
      <div className="att-head">
        <Body1Strong className="att-total">{`${sum} to look at`}</Body1Strong>
        <div className="att-chips">
          {shown.map(({ r, hits }) => (
            <Button
              key={r.key}
              size="small"
              appearance={hits.length === 0 ? 'outline' : 'secondary'}
              onClick={() => {
                if (collapsed.has(r.key)) {
                  setScrollTo({ key: r.key });
                  setOpen(r.key, true);
                } else body.current?.querySelector(`#att-${r.key}`)?.scrollIntoView({ block: 'start' });
              }}
            >
              {`${r.title} ${hits.length}`}
            </Button>
          ))}
        </div>
        <Toolbar
          size="small"
          aria-label="Stale after"
          checkedValues={{ stale: [String(staleDays)] }}
          onCheckedValueChange={(_, data) => setStaleDays(Number(data.checkedItems[0] ?? DEFAULT_STALE_DAYS))}
        >
          <Caption1 className="att-thr-label">Stale after</Caption1>
          <ToolbarRadioGroup>
            {THRESHOLDS.map((d) => (
              <ToolbarRadioButton key={d} name="stale" value={String(d)} appearance="subtle">
                {`${d} d`}
              </ToolbarRadioButton>
            ))}
          </ToolbarRadioGroup>
        </Toolbar>
      </div>
      <div className="att-body" ref={body}>
        {sum === 0 && results.some((r) => r.off === null) ? (
          filtered ? (
            <NoMatch actions={actions} />
          ) : (
            <EmptyState text="Nothing needs attention right now." />
          )
        ) : (
          <Accordion multiple collapsible openItems={openItems} onToggle={onToggle}>
            {shown.map(({ r, hits }) => (
              <AccordionItem key={r.key} value={r.key} id={`att-${r.key}`} className="att-group">
                <AccordionHeader className="att-group-head" size="small">
                  <span className="att-title">{r.title}</span>
                  <CounterBadge
                    className="att-count"
                    count={hits.length}
                    showZero
                    overflowCount={999}
                    appearance="ghost"
                    color="informative"
                  />
                </AccordionHeader>
                <AccordionPanel className="att-panel">
                  {hits.length === 0 ? (
                    <Caption1 as="p" className="att-none">
                      Nothing here.
                    </Caption1>
                  ) : (
                    <List navigationMode="items" aria-label={r.title}>
                      {hits.map((hit) => (
                        <Hit key={hit.id} hit={hit} ctx={ctx} actions={actions} selected={hit.id === selected.id} />
                      ))}
                    </List>
                  )}
                </AccordionPanel>
              </AccordionItem>
            ))}
          </Accordion>
        )}
      </div>
      {off.length > 0 && (
        <Caption1 as="p" className="att-foot">
          {`Not checked: ${off.map((r) => `${r.title} (${r.off})`).join(', ')} (field not set in profile).`}
        </Caption1>
      )}
    </div>
  );
}

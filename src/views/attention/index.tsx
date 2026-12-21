import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/attention.css';
import { cardRows } from '../../domain/workspace';
import { DEFAULT_STALE_DAYS, runRules } from './model';
import { mountContent, StateChip, useViewHandle, type ViewHandle } from '../shared/preact';
import { Empty, NoMatch } from '../shared/emptyState';

const THRESHOLDS = [7, 14, 30] as const;

interface Props {
  ctx: ViewContext;
  actions: ViewActions;
  handle: ViewHandle;
}

function AttentionView({ ctx, actions, handle }: Props) {
  const { visible, sel } = useViewHandle(handle);
  const selected = sel.id;
  const [staleDays, setStaleDays] = useState<number>(DEFAULT_STALE_DAYS);
  const [collapsed, setCollapsed] = useState(() => new Set<string>());
  const body = useRef<HTMLDivElement>(null);
  /** The rule whose section a chip asked to show, scrolled to once it is open. */
  const scrollTo = useRef<string | null>(null);

  const cards = useMemo(
    () => cardRows(ctx.model).map((r) => ({ item: r.item, column: r.column, grouped: r.group !== null })),
    [ctx],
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
    [ctx, cards, staleDays],
  );

  useLayoutEffect(() => {
    const key = scrollTo.current;
    if (key === null) return;
    scrollTo.current = null;
    body.current?.querySelector(`#att-${key}`)?.scrollIntoView({ block: 'start' });
  });

  // On `sel`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected === null) return;
    for (const row of body.current?.querySelectorAll<HTMLElement>('.att-row.selected') ?? [])
      if (!row.closest('[hidden]')) {
        row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        return;
      }
  }, [sel]);

  const isShown = (card: boolean, id: number): boolean => !card || visible(id);
  const setOpen = (key: string, open: boolean): void =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (open) next.delete(key);
      else next.add(key);
      return next;
    });

  let sum = 0;
  const shown = results
    .filter((r) => r.off === null)
    .map((r) => {
      const hits = r.hits.filter((hit) => isShown(hit.card, hit.id));
      sum += hits.length;
      return { r, hits };
    });
  const filtered = cards.some((c) => !visible(c.item.id));
  const off = results.filter((r) => r.off !== null);

  return (
    <div class="att">
      <div class="att-head">
        <strong class="att-total">{`${sum} to look at`}</strong>
        <div class="att-chips">
          {shown.map(({ r, hits }) => (
            <button
              key={r.key}
              type="button"
              class={`att-chip${hits.length === 0 ? ' zero' : ''}`}
              onClick={() => {
                if (collapsed.has(r.key)) {
                  scrollTo.current = r.key;
                  setOpen(r.key, true);
                } else body.current?.querySelector(`#att-${r.key}`)?.scrollIntoView({ block: 'start' });
              }}
            >
              {`${r.title} ${hits.length}`}
            </button>
          ))}
        </div>
        <div class="att-thr">
          <span class="muted">Stale after</span>
          {THRESHOLDS.map((d) => (
            <button
              key={d}
              type="button"
              class="att-thr-btn"
              aria-pressed={d === staleDays ? 'true' : 'false'}
              onClick={() => setStaleDays(d)}
            >
              {`${d} d`}
            </button>
          ))}
        </div>
      </div>
      <div class="att-body" ref={body}>
        {sum === 0 && results.some((r) => r.off === null) ? (
          filtered ? (
            <NoMatch actions={actions} />
          ) : (
            <Empty text="Nothing needs attention right now." />
          )
        ) : (
          shown.map(({ r, hits }) => {
            const isCollapsed = collapsed.has(r.key);
            return (
              <section key={r.key} class="att-group" id={`att-${r.key}`}>
                <button
                  type="button"
                  class="att-group-head"
                  aria-expanded={isCollapsed ? 'false' : 'true'}
                  onClick={() => setOpen(r.key, isCollapsed)}
                >
                  <span class="att-caret">{isCollapsed ? '▸' : '▾'}</span>
                  <span class="att-title">{r.title}</span>
                  <span class="att-count">{String(hits.length)}</span>
                </button>
                <div class="att-list" hidden={isCollapsed}>
                  {hits.map((hit) => {
                    const it = ctx.byId.get(hit.id);
                    if (!it) return null;
                    return (
                      <button
                        key={hit.id}
                        type="button"
                        class={`att-row${hit.id === selected ? ' selected' : ''}`}
                        data-id={String(hit.id)}
                        onClick={() => actions.select(hit.id)}
                      >
                        <span class="att-id">{`#${it.id}`}</span>
                        <span class="att-item-title">{it.title}</span>
                        <span class="att-type muted">{it.item_type}</span>
                        <StateChip item={it} profile={ctx.profile} base="att-state" />
                        <span class="att-detail">{hit.detail}</span>
                      </button>
                    );
                  })}
                  {hits.length === 0 && <p class="att-none muted">Nothing here.</p>}
                </div>
              </section>
            );
          })
        )}
      </div>
      <p class="att-foot muted" hidden={off.length === 0}>
        {off.length === 0
          ? ''
          : `Not checked: ${off.map((r) => `${r.title} (${r.off})`).join(', ')} (field not set in profile).`}
      </p>
    </div>
  );
}

/** "What needs my action this week?": rule hits grouped by rule. */
export function renderAttention(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  return mountContent(container, (handle) => <AttentionView ctx={ctx} actions={actions} handle={handle} />);
}

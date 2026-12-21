import { useEffect, useRef } from 'react';
import type { ContentView, Visible } from '../contract';

/**
 * Transition only: a content view not converted to React yet (`renderX(host, ...)`), drawn into an
 * element React leaves empty. Drawn again when `render` changes (memoise it); `visible` and
 * `selected` reach it without a new drawing.
 */
export function LegacyContent({
  render,
  visible,
  selected,
}: {
  render: (host: HTMLElement) => ContentView;
  visible: Visible;
  selected: { id: number | null };
}) {
  const ref = useRef<HTMLDivElement>(null);
  const view = useRef<ContentView | null>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    const drawn = render(host);
    view.current = drawn;
    return () => {
      drawn.destroy();
      view.current = null;
      host.replaceChildren();
    };
  }, [render]);
  useEffect(() => view.current?.setFilter(visible), [render, visible]);
  useEffect(() => view.current?.setSelected(selected.id), [render, selected]);
  return <div ref={ref} className="ws-view" />;
}

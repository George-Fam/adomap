export const SATISFIED_NOTE =
  'Dotted arrows show satisfied links: either linked item is done, so the link no longer blocks.';

export const SVG_NS = 'http://www.w3.org/2000/svg';

export function arrowMarker(id: string, tipClass?: string): SVGMarkerElement {
  const marker = document.createElementNS(SVG_NS, 'marker');
  marker.setAttribute('id', id);
  marker.setAttribute('viewBox', '0 0 8 8');
  marker.setAttribute('refX', '7');
  marker.setAttribute('refY', '4');
  marker.setAttribute('markerWidth', '7');
  marker.setAttribute('markerHeight', '7');
  marker.setAttribute('orient', 'auto');
  const tip = document.createElementNS(SVG_NS, 'path');
  tip.setAttribute('d', 'M0 0 L8 4 L0 8 z');
  if (tipClass) tip.setAttribute('class', tipClass);
  else tip.setAttribute('fill', 'context-stroke');
  marker.append(tip);
  return marker;
}

export interface Arrow {
  path: SVGPathElement;
  edge: readonly [number, number];
}

export function highlightChain(
  board: HTMLElement,
  cards: ReadonlyMap<number, HTMLElement>,
  arrows: readonly Arrow[],
  chain: ReadonlySet<number> | null,
  arrowClass: string,
  onArrow?: (path: SVGPathElement, on: boolean) => void,
): void {
  board.classList.toggle('has-chain', chain !== null);
  for (const [id, card] of cards) card.classList.toggle('in-chain', chain?.has(id) ?? false);
  for (const { path, edge } of arrows) {
    const on = chain !== null && chain.has(edge[0]) && chain.has(edge[1]);
    path.classList.toggle(arrowClass, on);
    onArrow?.(path, on);
  }
}

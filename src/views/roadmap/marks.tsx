import { s as svg } from '../shared/chart/svg';

/** The blocked mark of a bar: a small stop sign in the app's critical colour, labelled for screen readers. */
export function BlockedMark() {
  return (
    <svg className="rm-blocked-icon" viewBox="0 0 12 12" width={14} height={14} role="img" aria-label="blocked">
      <polygon
        className="rm-blocked-sign"
        points="3.5,0.5 8.5,0.5 11.5,3.5 11.5,8.5 8.5,11.5 3.5,11.5 0.5,8.5 0.5,3.5"
      />
      <rect className="rm-blocked-bar" x={3} y={5} width={6} height={2} rx={0.5} />
    </svg>
  );
}

/** Transition only: the same mark for the imperative team lanes. */
export function blockedMark(): SVGSVGElement {
  return svg(
    'svg',
    { class: 'rm-blocked-icon', viewBox: '0 0 12 12', width: 14, height: 14, role: 'img', 'aria-label': 'blocked' },
    svg('polygon', {
      class: 'rm-blocked-sign',
      points: '3.5,0.5 8.5,0.5 11.5,3.5 11.5,8.5 8.5,11.5 3.5,11.5 0.5,8.5 0.5,3.5',
    }),
    svg('rect', { class: 'rm-blocked-bar', x: 3, y: 5, width: 6, height: 2, rx: 0.5 }),
  );
}

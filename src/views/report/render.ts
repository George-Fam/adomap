import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import type { RenderInto } from '../shared/chart/still';

// Beside the page's own root: the chart is read once and never shown.
export const renderOffPage: RenderInto = (chart, className) => {
  const box = document.createElement('div');
  box.className = className;
  const root = createRoot(box);
  flushSync(() => root.render(chart));
  const drawn = box.cloneNode(true) as Element;
  root.unmount();
  return drawn;
};

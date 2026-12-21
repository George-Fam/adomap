import type { Theme } from '../api/generated/Theme';

// WCAG relative luminance threshold (0.179) where black and white text have equal contrast.
export function themeFromColor(value: string): 'light' | 'dark' | undefined {
  const rgb = parseColor(value.trim());
  if (!rgb) return undefined;
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance < 0.179 ? 'dark' : 'light';
}

function parseColor(v: string): [number, number, number] | undefined {
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+[\d.]+%?)?\s*\)$/i.exec(v);
  if (fn) {
    const parts = [fn[1], fn[2], fn[3]].map(Number);
    if (parts.every((n) => Number.isFinite(n) && n >= 0 && n <= 255)) return parts as [number, number, number];
    return undefined;
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v)?.[1];
  if (!hex) return undefined;
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

export interface ThemeEnv {
  root: { dataset: DOMStringMap };
  backgroundColor(): string;
  on(event: string, cb: () => void): () => void;
  observeTheme(cb: () => void): () => void;
}

export function browserThemeEnv(): ThemeEnv {
  const root = document.documentElement;
  return {
    root,
    backgroundColor: () => getComputedStyle(root).getPropertyValue('--background-color'),
    on(event, cb) {
      window.addEventListener(event, cb);
      return () => window.removeEventListener(event, cb);
    },
    observeTheme(cb) {
      const obs = new MutationObserver(cb);
      obs.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
      return () => obs.disconnect();
    },
  };
}

// The shared shell's applyTheme('system') removes data-theme; observeTheme restores the host-derived value.
export function followHostTheme(env: ThemeEnv, userTheme: () => Theme): () => void {
  function sync(): void {
    if (userTheme() !== 'system') {
      delete env.root.dataset.host;
      return;
    }
    const derived = themeFromColor(env.backgroundColor());
    // Writing the same value again would only wake the observer: skip it.
    if (derived && env.root.dataset.theme !== derived) env.root.dataset.theme = derived;
    // data-host='ado' activates the Fluent ADO theme when following the host.
    if (derived) env.root.dataset.host = 'ado';
    else delete env.root.dataset.host;
  }
  // `themeApplied` is dispatched by the SDK after it has written the new variables.
  const offs = [env.on('themeChanged', sync), env.on('themeApplied', sync), env.observeTheme(sync)];
  sync();
  return () => offs.forEach((off) => off());
}

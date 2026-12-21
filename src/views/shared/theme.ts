import { webDarkTheme, webLightTheme, type Theme } from '@fluentui/react-components';
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { HostMode } from '../app/host';

/** `ado`: Fluent's tokens taken from the Azure DevOps host theme (extension); `stock`: Fluent's web themes (desktop). */
export type FluentVariant = 'stock' | 'ado';

/** Fluent's web theme for light or dark. */
export function stockTheme(dark: boolean): Theme {
  return dark ? webDarkTheme : webLightTheme;
}

/** The desktop's theme: Fluent's web theme with the system UI font first. */
function desktopTheme(dark: boolean): Theme {
  const base = stockTheme(dark);
  return { ...base, fontFamilyBase: `system-ui, ${base.fontFamilyBase}` };
}

const mix = (c: string, pct: number, over: string): string => `color-mix(in srgb, ${c} ${pct}%, ${over})`;

/**
 * Fluent's tokens from the Azure DevOps theme variables the SDK writes on `:root`. Each falls back to the stock token when the
 * host does not set the variable. Status, palette and shadow tokens stay stock.
 */
export function adoTheme(dark: boolean): Theme {
  const base = stockTheme(dark);
  const host = (name: string, fallback: string): string => `var(--${name}, ${fallback})`;
  const neutral = (n: number, fallback: string): string => `rgb(var(--palette-neutral-${n}, ${fallback}))`;
  const over = dark ? '#ffffff' : '#000000';
  const surface = host('background-color', base.colorNeutralBackground1);
  const fg = host('text-primary-color', base.colorNeutralForeground1);
  const muted = host('text-secondary-color', base.colorNeutralForeground3);
  const line = host('border-subtle-color', base.colorNeutralStroke2);
  const brand = host('communication-background', base.colorBrandBackground);
  const brandFg = host('communication-foreground', base.colorBrandForeground1);
  const onBrand = host('text-on-communication-background', base.colorNeutralForegroundOnBrand);
  const rgbOf = (stock: string): string => {
    const hex = /^#([0-9a-f]{6})$/i.exec(stock)?.[1];
    if (!hex) return '128, 128, 128';
    return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ');
  };
  return {
    ...base,
    colorNeutralForeground1: fg,
    colorNeutralForeground1Hover: fg,
    colorNeutralForeground1Pressed: fg,
    colorNeutralForeground1Selected: fg,
    colorNeutralForeground2: fg,
    colorNeutralForeground2Hover: fg,
    colorNeutralForeground2Pressed: fg,
    colorNeutralForeground2Selected: fg,
    colorNeutralForeground3: muted,
    colorNeutralForeground4: muted,
    colorNeutralForegroundOnBrand: onBrand,
    colorNeutralBackground1: surface,
    colorNeutralBackground1Hover: mix(over, 5, surface),
    colorNeutralBackground1Pressed: mix(over, 10, surface),
    colorNeutralBackground1Selected: mix(over, 8, surface),
    colorNeutralBackground2: neutral(2, rgbOf(base.colorNeutralBackground2)),
    colorNeutralBackground3: neutral(4, rgbOf(base.colorNeutralBackground3)),
    colorNeutralBackground4: neutral(6, rgbOf(base.colorNeutralBackground4)),
    colorNeutralBackground5: neutral(8, rgbOf(base.colorNeutralBackground5)),
    colorNeutralStroke2: line,
    colorBrandBackground: brand,
    colorBrandBackgroundHover: mix(brand, 88, over),
    colorBrandBackgroundPressed: mix(brand, 76, over),
    colorBrandBackgroundSelected: brand,
    colorCompoundBrandBackground: brand,
    colorCompoundBrandBackgroundHover: mix(brand, 88, over),
    colorCompoundBrandBackgroundPressed: mix(brand, 76, over),
    colorCompoundBrandStroke: brand,
    colorCompoundBrandStrokeHover: mix(brand, 88, over),
    colorCompoundBrandStrokePressed: mix(brand, 76, over),
    colorBrandForeground1: brandFg,
    colorBrandForeground2: brandFg,
    colorBrandForegroundLink: brandFg,
    colorBrandForegroundLinkHover: mix(brandFg, 88, over),
    colorBrandForegroundLinkPressed: mix(brandFg, 76, over),
    colorCompoundBrandForeground1: brandFg,
    colorCompoundBrandForeground1Hover: mix(brandFg, 88, over),
    colorCompoundBrandForeground1Pressed: mix(brandFg, 76, over),
    colorBrandStroke1: brandFg,
    colorStrokeFocus2: brandFg,
  };
}

/** The page palette: `data-theme` on `<html>` (the shell, the host theme), else the OS preference. */
function readPage(): { dark: boolean; host: boolean } {
  const root = document.documentElement;
  const forced = root.dataset.theme;
  const dark = forced === 'dark' || (forced !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  return { dark, host: root.dataset.host === 'ado' };
}

/**
 * The Fluent theme of the page, following light and dark (`data-theme`, the OS) and, in the
 * extension, the host theme when one is detected (`data-host='ado'`, set by `src/ext/theme.ts`).
 */
export function useFluentTheme(mode: HostMode): { theme: Theme; variant: FluentVariant } {
  const [page, setPage] = useState(readPage);
  useEffect(() => {
    const sync = (): void => {
      const next = readPage();
      setPage((cur) => (cur.dark === next.dark && cur.host === next.host ? cur : next));
    };
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-host'] });
    const mq = matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', sync);
    return () => {
      obs.disconnect();
      mq.removeEventListener('change', sync);
    };
  }, []);
  const variant: FluentVariant = mode === 'extension' && page.host ? 'ado' : 'stock';
  const theme = useMemo(
    () =>
      variant === 'ado' ? adoTheme(page.dark) : mode === 'desktop' ? desktopTheme(page.dark) : stockTheme(page.dark),
    [variant, mode, page.dark],
  );
  return { theme, variant };
}

/**
 * Writes `theme`'s tokens as CSS variables on `<html>` (`--colorBrandBackground`, ...) and marks it
 * `data-fluent`, so `src/styles/fluent.css` points our own variables (`--fg`, `--accent`, ...) at
 * them: the page outside Fluent components (charts, boards, the body) follows the same theme.
 */
export function useThemeVariables(theme: Theme, variant: FluentVariant): void {
  useLayoutEffect(() => {
    const root = document.documentElement;
    for (const [k, v] of Object.entries(theme)) root.style.setProperty(`--${k}`, String(v));
    root.dataset.fluent = variant;
  }, [theme, variant]);
}

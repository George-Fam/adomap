# 0001: React 19 and Fluent UI v9 for the page

Status: Accepted
Date: 2026-12-21

## Context

Hand-built DOM code rebuilt whole views on each change, which lost focus and scroll position. The interface needed a more professional look. Accessible controls (menus, dialogs, popovers, and focus management) required too much custom code.

## Decision

The page in `src/` uses React 19 and Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`), with one React root per page under `StrictMode` and Vite with no React plugin. Controls use Fluent components. Charts and boards stay our own SVG and layout, coloured through CSS variables mapped onto Fluent tokens in `src/styles/fluent.css`.

The Table view uses a virtualized Fluent `DataGrid` (`@fluentui-contrib/react-data-grid-react-window`). The desktop app uses Fluent's stock theme (`webLightTheme` and `webDarkTheme`) with the system UI font first. The web extension uses Fluent tokens mapped to the Azure DevOps host theme (`src/views/shared/theme.ts`, its only theme), except that Rollup rows keep the lighter row background of Fluent's stock theme.

## Alternatives considered

- Preact with our own CSS: lighter, but no component library and the look stays ours to build.
- Fluent UI on Preact through `preact/compat`: Fluent does not support it and needed workarounds such as id prefixes and casts.
- `azure-devops-ui`: native Azure DevOps look, but built for React 16, broke under Preact, meant two frameworks, and brought heavy fonts and polyfills.
- HeroUI: needs Tailwind, which was ruled out, and patches to private React Aria internals.
- Fluent's look reproduced in plain CSS: no runtime cost, but no Fluent behaviour such as dropdown lists, popovers, and focus management.

## Consequences

- Good: idiomatic accessible controls, focus and scroll kept across updates, MCP chart images unchanged (rendered with `react-dom/server`), and ESLint `react-hooks` rules enforced.
- Bad: larger bundles (hub about 126 KB to 413 KB gzipped, each display widget about 76 KB to 228 KB) and slower first load (hub about +320 ms at 4x CPU slowdown in the benchmark), tracked in issue #216.
- Bad: Fluent needs inline styles in the desktop CSP (see [0002: Allow inline styles in the desktop CSP](0002-inline-styles-in-the-desktop-csp.md)).

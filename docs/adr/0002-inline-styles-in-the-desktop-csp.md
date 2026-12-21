# 0002: Allow inline styles in the desktop CSP

Status: Accepted
Date: 2026-12-21

## Context

Fluent UI's style engine (Griffel) injects `<style>` elements at runtime. Tauri adds hashes or nonces to `style-src` for bundled assets. When a CSP directive contains a hash or nonce, browsers ignore `'unsafe-inline'`, so Tauri must leave `style-src` alone.

The extension hosts (Azure DevOps Server and Services) send no CSP on the extension's files, so the web extension needs no CSP change.

## Decision

The desktop CSP in `src-tauri/tauri.conf.json` allows `style-src 'self' 'unsafe-inline'` and sets `dangerousDisableAssetCspModification` to `["style-src"]`. `script-src` stays `'self'`.

## Alternatives considered

- A per-load nonce passed to Griffel: desktop only (a static extension file cannot carry a real nonce), two setups and more code, and inline `style` attributes set through `setAttribute` stay blocked.
- Keep `style-src 'self'`: Fluent renders unstyled.

## Consequences

- Good: Fluent styles work in the desktop app without diverging from the web extension, and `script-src` stays strict.
- Bad: `dangerousDisableAssetCspModification: ["style-src"]` must stay in `src-tauri/tauri.conf.json`.
- Neutral: injected CSS would be possible only if markup could be injected first; the page never renders raw HTML, and `img-src`, `font-src`, and `connect-src` still block remote requests from CSS.

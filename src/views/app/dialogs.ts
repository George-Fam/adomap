import { dialogSurfaceClassNames } from '@fluentui/react-components';

/**
 * Whether a modal dialog is open: a legacy `<dialog open>` or a Fluent `Dialog` surface. The shell
 * hides its error banner, auto-refresh skips a tick and Escape keeps the selection while one is.
 */
export function isDialogOpen(): boolean {
  return document.querySelector(`dialog[open], .${dialogSurfaceClassNames.root}`) !== null;
}

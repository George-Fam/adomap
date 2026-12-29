/**
 * Closing a notice removes the button that has the keyboard focus: move on to what stands below it, the tab in use, or
 * without data to Refresh.
 */
export function focusBelow(): void {
  const tab = document.querySelector<HTMLElement>('#map-root:not([hidden]) [role="tab"][aria-selected="true"]');
  (tab ?? document.querySelector<HTMLElement>('.bar-refresh'))?.focus();
}

export function focusIfLost(): void {
  if (document.activeElement === null || document.activeElement === document.body) focusBelow();
}

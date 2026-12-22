import { dialogSurfaceClassNames } from '@fluentui/react-components';
import { appSlotsOpen } from './outlet';

// Check app slots too: a lazy-loaded dialog has a slot before its surface mounts.
export function isDialogOpen(): boolean {
  return appSlotsOpen() || document.querySelector(`dialog[open], .${dialogSurfaceClassNames.root}`) !== null;
}

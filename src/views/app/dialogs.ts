import { dialogSurfaceClassNames } from '@fluentui/react-components';

export function isDialogOpen(): boolean {
  return document.querySelector(`dialog[open], .${dialogSurfaceClassNames.root}`) !== null;
}

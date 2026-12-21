import type { AppHost } from '../app/host';
import { mountWorkspace, type Workspace } from '../workspace';
import { mountShell, onMapData } from './shell';

/** Transition only: the imperative shell and workspace, drawn into `root` once. */
export function mountLegacyShell(root: HTMLElement, host: AppHost): void {
  mountShell(root, host);
  let workspace: Workspace | null = null;
  onMapData((snapshot, profile) => {
    const container = document.getElementById('map-root');
    if (!container || !snapshot.data) return;
    workspace ??= mountWorkspace(container, host.store);
    workspace.update(snapshot.data, profile, snapshot.fetched_at);
  });
}

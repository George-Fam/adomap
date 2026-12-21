import type { Store } from '../../state/store';
import type { SavedInfo } from '../profile/profileView';

export type HostMode = 'desktop' | 'extension';

export interface AppHost {
  store: Store;
  mode?: HostMode;
  profileMeta?: () => SavedInfo | null;
  cacheState?: () => { cached: boolean; stale: boolean };
}

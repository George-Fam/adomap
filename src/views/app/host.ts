import type { Store } from '../../state/store';
import type { SavedInfo } from '../profile/profileView';

/**
 * Where the page runs. `desktop`: the Tauri app, which owns the connection and the token.
 * `extension`: the Azure DevOps web extension, whose host provides the connection and the
 * token, so the connection and token controls (server URL, PAT, CA certificate, ...) are
 * hidden. Refresh, Profile and the theme work the same in both. An extension `Client` reports
 * `has_token: true` while the host can issue a token.
 */
export type HostMode = 'desktop' | 'extension';

export interface AppHost {
  /** The store over the host's `Client`. */
  store: Store;
  /** Default `desktop`. */
  mode?: HostMode;
  /**
   * Who saved the profile last, for the profile editor ("Last saved by ..."). The web
   * extension passes its shared profile's author; the desktop leaves it unset.
   */
  profileMeta?: () => SavedInfo | null;
  /**
   * Whether the data shown is a cached snapshot (marked "(cached)" next to the fetch time), and
   * whether it is old enough to refresh at once on start. The web extension passes its client's.
   */
  cacheState?: () => { cached: boolean; stale: boolean };
}

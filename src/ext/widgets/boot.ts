/**
 * The dashboard widgets and their configuration page: the host handshake, the wasm bridge and a
 * read-only client, as in the hub (`ext/boot.ts`), then the dashboard's widget contract.
 *
 * Data: the shared profile is read from extension data, never written. The snapshot comes from the
 * IndexedDB cache when it is fresh (`CACHE_FRESH_SECS`), else from the server; one widget fetches at
 * a time (`SNAPSHOT_LOCK`), so the others then find it in the cache. History is fetched one request
 * at a time across all the widgets (`HISTORY_LOCK`). Each widget's settings are kept by the
 * dashboard (`customSettings`); a widget writes nothing.
 */
import { appError, isAppError, toAppError } from '../../api/client';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import { bridgeError, type WasmBridge } from '../bridge';
import type { ExtClient, ExtClientDeps } from '../extClient';
import { redact } from '../safety';
import { connectHost, type ExtSdk, type HostContext } from '../sdk';
import { CACHE_FRESH_SECS } from '../snapshotCache';
import { browserThemeEnv, followHostTheme } from '../theme';
import type { SharedLock } from './lock';
import type { WidgetKind } from './settings';

/** The SDK calls a widget needs on top of the hub's. */
export interface WidgetSdk extends ExtSdk {
  register(instanceId: string, instance: unknown): void;
  getContributionId(): string;
  /** The dashboard's team. Throws where the page has no team context. */
  getTeamContext(): { id: string; name: string };
  /** Asks the host to fit the frame to the page (the configuration panel). */
  resize?(width?: number, height?: number): void;
}

/** Lock names: one snapshot fetch, and one history request, at a time across the widgets. */
export const SNAPSHOT_LOCK = 'adomap.snapshot';
export const HISTORY_LOCK = 'adomap.history';

/** The widget's and the configuration's contribution ids, without the `publisher.extension.` part. */
export const widgetContribution = (kind: WidgetKind): string => `adomap-widget-${kind}`;
export const CONFIG_CONTRIBUTION = 'adomap-widget-config';

export interface WidgetBootOptions {
  sdk: WidgetSdk;
  loadBridge: () => Promise<WasmBridge>;
  root: HTMLElement;
  client?: Pick<ExtClientDeps, 'now' | 'pageProtocol' | 'cache'>;
  lock?: SharedLock;
}

export type WidgetData =
  { kind: 'setup' } | { kind: 'ready'; snapshot: Snapshot; profile: Profile; fetchedAt: number; warnings: string[] };

/**
 * The widget's data: the shared profile, then the snapshot from the cache when fresh, else
 * fetched. All under `SNAPSHOT_LOCK`: a widget waiting for it finds the snapshot the one before
 * it fetched, in the cache. `{ kind: 'setup' }` when there is no shared profile yet.
 */
export function loadWidgetData(client: ExtClient, lock: SharedLock, now: () => number): Promise<WidgetData> {
  return lock.run(SNAPSHOT_LOCK, async () => {
    const st = await client.getState();
    const fresh = st.fetched_at !== null && Math.floor(now() / 1000) - st.fetched_at < CACHE_FRESH_SECS;
    if (st.profile && st.data && st.fetched_at !== null && fresh) {
      return { kind: 'ready', snapshot: st.data, profile: st.profile, fetchedAt: st.fetched_at, warnings: [] };
    }
    try {
      // Without a profile this throws: `no_profile`, or why the profile could not be read.
      const r = await client.refresh();
      const profile = r.profile ?? st.profile;
      if (!profile) return { kind: 'setup' };
      return { kind: 'ready', snapshot: r.data, profile, fetchedAt: r.fetched_at, warnings: r.data.warnings };
    } catch (e) {
      if (isAppError(e) && e.code === 'no_profile') return { kind: 'setup' };
      throw e;
    }
  });
}

/** Text of a failure, safe to show. */
export function failureText(e: unknown): string {
  return redact(toAppError(e).message);
}

export interface Started {
  host: HostContext;
  bridge: WasmBridge;
}

/**
 * Handshake and bridge, once per page. `beforeLoaded` registers the page's object under its full
 * contribution id as well (the short id is registered before the handshake): which one the
 * dashboard asks for is not documented for SDK 5.
 */
export function start(opts: WidgetBootOptions, shortId: string, instance: object): Promise<Started> {
  const { sdk } = opts;
  sdk.register(shortId, instance);
  const bridgeLoad = opts.loadBridge();
  bridgeLoad.catch(() => undefined);
  return (async () => {
    const host = await connectHost(sdk, () => {
      try {
        const full = sdk.getContributionId();
        if (full && full !== shortId) sdk.register(full, instance);
      } catch {
        /* no contribution id: the short one stays */
      }
    });
    followHostTheme(browserThemeEnv(), () => 'system');
    let bridge: WasmBridge;
    try {
      bridge = await bridgeLoad;
    } catch (e) {
      const err = bridgeError(e);
      throw appError(err.code, `adomap could not load its module: ${err.message}`);
    }
    return { host, bridge };
  })();
}

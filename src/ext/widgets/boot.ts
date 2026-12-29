import { appError, isAppError, toAppError } from '../../api/client';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { TeamUnits } from '../../domain/pace/teamUnit';
import { shownProfile } from '../../domain/projectView';
import { activeProject, defaultProfileUse } from '../../domain/settings';
import { bridgeError, type WasmBridge } from '../bridge';
import type { ExtClient, ExtClientDeps } from '../extClient';
import { redact } from '../safety';
import { connectHost, type ExtSdk, type HostContext } from '../sdk';
import { CACHE_FRESH_SECS } from '../snapshotCache';
import { browserThemeEnv, followHostTheme } from '../theme';
import type { SharedLock } from './lock';
import type { WidgetKind } from './settings';

export interface WidgetSdk extends ExtSdk {
  register(instanceId: string, instance: unknown): void;
  getContributionId(): string;
  // Throws when the page has no team context.
  getTeamContext(): { id: string; name: string };
  resize?(width?: number, height?: number): void;
}

// Shared across widget frames to serialize snapshot fetches and history requests.
export const SNAPSHOT_LOCK = 'adomap.snapshot';
export const HISTORY_LOCK = 'adomap.history';

export const widgetContribution = (kind: WidgetKind): string => `adomap-widget-${kind}`;
export const CONFIG_CONTRIBUTION = 'adomap-widget-config';
export const BURNDOWN_CONFIG_CONTRIBUTION = 'adomap-widget-config-burndown';

export interface WidgetBootOptions {
  sdk: WidgetSdk;
  loadBridge: () => Promise<WasmBridge>;
  root: HTMLElement;
  client?: Pick<ExtClientDeps, 'now' | 'pageProtocol' | 'cache'>;
  lock?: SharedLock;
}

export type WidgetData =
  | { kind: 'setup' }
  | {
      kind: 'ready';
      snapshot: Snapshot;
      profile: Profile;
      fetchedAt: number;
      warnings: string[];
      teamUnits: TeamUnits;
      defaultProfile: string | null;
    };

export function loadWidgetData(client: ExtClient, lock: SharedLock, now: () => number): Promise<WidgetData> {
  return lock.run(SNAPSHOT_LOCK, async () => {
    const st = await client.getState();
    const project = activeProject(st.settings);
    const teamUnits = project?.team_units ?? {};
    const defaultProfile = defaultProfileUse(st)?.name ?? null;
    const fresh = st.fetched_at !== null && Math.floor(now() / 1000) - st.fetched_at < CACHE_FRESH_SECS;
    if (st.profile && st.data && st.fetched_at !== null && fresh) {
      return {
        kind: 'ready',
        snapshot: st.data,
        profile: shownProfile(st.profile, project?.overlay),
        fetchedAt: st.fetched_at,
        warnings: [],
        teamUnits,
        defaultProfile,
      };
    }
    try {
      const r = await client.refresh();
      const profile = r.profile ?? st.profile;
      if (!profile) return { kind: 'setup' };
      return {
        kind: 'ready',
        snapshot: r.data,
        profile: shownProfile(profile, project?.overlay),
        fetchedAt: r.fetched_at,
        warnings: r.data.warnings,
        teamUnits,
        defaultProfile,
      };
    } catch (e) {
      if (isAppError(e) && e.code === 'no_profile') return { kind: 'setup' };
      throw e;
    }
  });
}

export function failureText(e: unknown): string {
  return redact(toAppError(e).message);
}

export interface Started {
  host: HostContext;
  bridge: WasmBridge;
}

// Registers both short and full contribution ids because SDK 5 does not document which one the dashboard looks up.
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

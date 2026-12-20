import { appError, toAppError, type Client } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Detection } from '../api/generated/Detection';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistoryResult } from '../api/generated/HistoryResult';
import type { HistorySnapshot } from '../api/generated/HistorySnapshot';
import type { Profile } from '../api/generated/Profile';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { Refreshed } from '../api/generated/Refreshed';
import type { Settings } from '../api/generated/Settings';
import type { TeamInfo } from '../api/generated/TeamInfo';
import type { SettingsForm } from '../api/generated/SettingsForm';
import type { Snapshot } from '../api/generated/Snapshot';
import type { Theme } from '../api/generated/Theme';
import {
  bridgeError,
  isDetection,
  isHistoryResult,
  isProfileFill,
  isProfileList,
  isProjectList,
  isSnapshot,
  isTeamList,
  parseBridgeJson,
  type GetToken,
  type WasmBridge,
} from './bridge';
import {
  createProfileStore,
  type CollectionDefaults,
  type ProfileMeta,
  type ProfileView,
  type StoredProfile,
} from './profileStore';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY, projectEntry, servicesOrganization } from '../domain/settings';
import { redact, withTimeout } from './safety';
import {
  CACHE_FRESH_SECS,
  createHistoryCache,
  createSnapshotCache,
  hashScope,
  hashText,
  indexedDbStorage,
  type CacheStorage,
  type SnapshotCache,
} from './snapshotCache';
import {
  SERVICE,
  type ExtSdk,
  type HostContext,
  type IHostNavigationService,
  type IWorkItemFormNavigationService,
} from './sdk';

/** Local key of the theme choice. Never a token. */
export const THEME_KEY = 'adomap.ext.theme';
/**
 * Local key prefix of a project's scope, then the project id: the team the user picked, by name,
 * for this browser only (never written to the server). Absent or empty: the whole project.
 */
export const TEAM_KEY_PREFIX = 'adomap.ext.team.';
/**
 * Local key prefix of a project's lane teams (#153), then the project id: the other teams the
 * user picked, a JSON array of names, for this browser only. Absent: none.
 */
export const LANES_KEY_PREFIX = 'adomap.ext.lanes.';
/** Both navigation services are looked up at once, so a click waits at most this long. */
const NAV_SERVICE_TIMEOUT_MS = 5_000;
/** How many history scopes (team, overlay, profile) keep their past snapshots for the page load. */
const HISTORY_SCOPES = 4;

type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>;

export interface ExtClientDeps {
  sdk: ExtSdk;
  bridge: WasmBridge;
  /** From `connectHost`. */
  host: HostContext;
  /** Where the theme choice is kept. Default `localStorage`; null keeps it for the session only. */
  themeStorage?: ThemeStorage | null;
  /** Milliseconds since the epoch. */
  now?: () => number;
  /** Protocol of the page itself (`location.protocol`), for `allow_http`. */
  pageProtocol?: string;
  /**
   * The host project's process template id, '' when unknown. Default: from `listProjects`
   * (once per page load), else '' when that fails.
   */
  projectProcess?: () => Promise<string>;
  /**
   * Where the last snapshot is cached across page loads. Default IndexedDB; null (or no
   * IndexedDB) keeps no cache.
   */
  cache?: CacheStorage | null;
  /**
   * Read only (the dashboard widgets): the shared profile is read and never written (no set-up of
   * the project, no fill of new fields on a refresh), and every save or delete is refused.
   */
  readOnly?: boolean;
  /**
   * The team to fetch, by name ('' for the whole project), instead of the one this browser keeps
   * for the project; then the kept one is neither read nor written.
   */
  team?: string;
}

/** The web extension `Client`, plus what the extension entry and views need on top. */
export interface ExtClient extends Client {
  /** Who saved the shared profile last and when; null if unknown. */
  profileMeta(): ProfileMeta | null;
  /** The theme the user chose, for `followHostTheme`. */
  theme(): Theme;
  /**
   * Whether the data shown came from the cache (until a fetch lands), and whether it is old
   * enough that the page should refresh it at once (`CACHE_FRESH_SECS`).
   */
  cacheState(): { cached: boolean; stale: boolean };
}

const THEMES: readonly Theme[] = ['system', 'light', 'dark'];

/**
 * `Settings` from the host context: one project, the host's, active, with its pin, process and
 * overlay, and the collection defaults, from `view` (extension data), and `team`, the scope this
 * user picked ('' for the whole project), with `lanes`, the other teams fetched with it. The location service gives the collection URL
 * (`https://<server>[/<vdir>]/<Collection>/`): its last path segment is the collection, the
 * rest is the server root. On Azure DevOps Services it is `https://dev.azure.com/<org>/`, or
 * `https://<org>.visualstudio.com/` for a legacy organization (no collection segment): both give
 * server `https://dev.azure.com` and collection `<org>` (`servicesOrganization`). Plain HTTP is
 * allowed only when both the page and the collection URL are plain HTTP, i.e. the host itself is
 * served that way.
 */
export function settingsFromHost(
  host: HostContext,
  theme: Theme,
  pageProtocol: string,
  view?: Pick<ProfileView, 'project' | 'defaults'>,
  team = '',
  lanes: readonly string[] = [],
): Settings {
  let url: URL;
  try {
    url = new URL(host.collectionUrl);
  } catch {
    throw appError('invalid_input', 'The collection URL from the host is not a valid URL.');
  }
  const services = servicesOrganization(host.collectionUrl);
  let serverUrl: string;
  let collection: string;
  if (services) {
    serverUrl = services.server_url;
    collection = services.collection;
  } else {
    const segments = url.pathname.split('/').filter((s) => s !== '');
    const last = segments.pop();
    if (!last) throw appError('invalid_input', 'The collection URL from the host has no collection.');
    try {
      collection = decodeURIComponent(last);
    } catch {
      throw appError('invalid_input', 'The collection name in the host URL is not valid.');
    }
    serverUrl = `${url.origin}${segments.length ? `/${segments.join('/')}` : ''}`;
  }
  return {
    ...DEFAULT_SETTINGS,
    connection: {
      ...DEFAULT_SETTINGS.connection,
      server_url: serverUrl,
      collection,
      // Ignored by the bridge, which sends the host's Bearer token; `pat` is the default value.
      auth: 'pat',
      allow_http: pageProtocol === 'http:' && url.protocol === 'http:',
    },
    projects: [
      projectEntry(host.projectId, host.projectName, {
        team,
        lane_teams: [...lanes],
        profile_id: view?.project.profile_id ?? null,
        process_template_id: view?.project.process_template_id ?? '',
        overlay: view?.project.overlay ?? EMPTY_OVERLAY,
      }),
    ],
    active_project: host.projectId,
    process_defaults: { ...view?.defaults.process_defaults },
    default_profile_id: view?.defaults.default_profile_id ?? null,
    theme,
  };
}

/**
 * A history instant as the core keys it (`canonical_instant`): fractional seconds dropped. Any
 * other text is kept as it is, for the bridge to refuse.
 */
function canonicalInstant(instant: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/.exec(instant);
  return m ? `${m[1]}Z` : instant;
}

function defaultStorage(): ThemeStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function defaultProtocol(): string {
  return typeof location === 'undefined' ? '' : location.protocol;
}

/**
 * The extension host's `Client`: the wasm bridge for Azure DevOps requests, the SDK for the
 * context, the token, profile storage and the work item dialog.
 *
 * - The last snapshot is cached in IndexedDB (`snapshotCache.ts`, #57), by collection, project,
 *   team, profile and overlay: `getState` returns it once per page load, marked cached. The past
 *   history snapshots are kept in memory and in IndexedDB too (#150), so the widget frames of a
 *   dashboard fetch each past instant once.
 * - The token is asked for on each use (`sdk.getAccessToken()`) and handed to the bridge or the
 *   extension data service; it is never stored, returned or logged. Error messages from the
 *   bridge, the SDK and extension data are redacted.
 * - If the profile cannot be loaded, `getState` still resolves (with `profile: null`) so the hub
 *   is usable; the load error is reported by the next Refresh, and a save first checks whether a
 *   document exists.
 */
export function createExtClient(deps: ExtClientDeps): ExtClient {
  const { sdk, bridge, host } = deps;
  const now = deps.now ?? Date.now;
  const storage = deps.themeStorage === undefined ? defaultStorage() : deps.themeStorage;
  const pageProtocol = deps.pageProtocol ?? defaultProtocol();
  let process: Promise<string> | null = null;
  /** Asked once per page load; never rejects. */
  const projectProcess = (): Promise<string> =>
    (process ??= (deps.projectProcess ?? processFromList)().catch(() => ''));
  const profiles = createProfileStore(
    sdk,
    host.extensionId,
    { id: host.projectId, name: host.projectName },
    projectProcess,
    () => ({ saved_by: host.userName, saved_at: Math.floor(now() / 1000) }),
    deps.readOnly ?? false,
  );
  const getToken: GetToken = () => sdk.getAccessToken();
  const cacheStorage = ((): CacheStorage | null => {
    try {
      return deps.cache === undefined ? indexedDbStorage() : deps.cache;
    } catch {
      return null;
    }
  })();
  const cache: SnapshotCache | null = cacheStorage ? createSnapshotCache(cacheStorage, now, isSnapshot) : null;
  const historyCache = cacheStorage ? createHistoryCache(cacheStorage, now) : null;
  let cached = false;
  let cacheRead = false;

  let theme: Theme = readTheme();
  const teamKey = `${TEAM_KEY_PREFIX}${host.projectId}`;
  let team: string = deps.team ?? readTeam();
  const lanesKey = `${LANES_KEY_PREFIX}${host.projectId}`;
  // A widget (a team given) draws one team: no lanes, and the kept ones are neither read nor written.
  let lanes: string[] = deps.team !== undefined ? [] : readLanes();
  let data: Snapshot | null = null;
  let fetchedAt: number | null = null;
  /** Why the last profile load failed; null after a good load. */
  let loadError: AppError | null = null;
  /**
   * The collection defaults in the last snapshot returned: the page's settings echo them back,
   * so a change is what differs from them, not from what the store learnt since.
   */
  let shownDefaults: CollectionDefaults = { default_profile_id: null, process_defaults: {} };
  /**
   * Past history snapshots for this page load: by the scope they were drawn with (connection,
   * project entry with its team and overlay, and profile), then by `[iteration, instant]`.
   * Switching the team and back asks again only for what the other scope lacks (#159). The last
   * `HISTORY_SCOPES` scopes used are kept. In front of `historyCache` (IndexedDB, same scope
   * keys, #150). Snapshots only: no token or header.
   */
  const pastHistory = new Map<string, Map<string, HistorySnapshot>>();
  /** The project's field references by process, read this page load by `fillProfile`, so asked once. */
  const fieldLists = new Map<string, string[]>();

  function readTheme(): Theme {
    try {
      const t = storage?.getItem(THEME_KEY);
      return THEMES.includes(t as Theme) ? (t as Theme) : 'system';
    } catch {
      return 'system';
    }
  }

  function readTeam(): string {
    try {
      return storage?.getItem(teamKey)?.trim() ?? '';
    } catch {
      return '';
    }
  }

  function readLanes(): string[] {
    try {
      const v: unknown = JSON.parse(storage?.getItem(lanesKey) ?? '[]');
      return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && t.trim() !== '') : [];
    } catch {
      return [];
    }
  }

  /** Keeps the user's lane teams for the host project in this browser. Empty: none. */
  function writeLanes(next: string[]): void {
    lanes = next;
    if (deps.team !== undefined) return;
    try {
      if (next.length) storage?.setItem(lanesKey, JSON.stringify(next));
      else if (storage?.removeItem) storage.removeItem(lanesKey);
      else storage?.setItem(lanesKey, '[]');
    } catch {
      /* storage unavailable: the choice holds for this session */
    }
  }

  /** Keeps the user's scope for the host project in this browser. Empty: the whole project. */
  function writeTeam(next: string): void {
    team = next;
    if (deps.team !== undefined) return;
    try {
      if (next) storage?.setItem(teamKey, next);
      else if (storage?.removeItem) storage.removeItem(teamKey);
      else storage?.setItem(teamKey, '');
    } catch {
      /* storage unavailable: the choice holds for this session */
    }
  }

  /** The host project's process from the collection's project list (`listProjects`). */
  async function processFromList(): Promise<string> {
    const id = host.projectId.toLowerCase();
    const list = await client.listProjects();
    return list.find((p) => p.id.toLowerCase() === id)?.process_template_id ?? '';
  }

  /** Collection, project, team and lane teams: what a cache entry is for. */
  function cacheScope(): string {
    const c = settings().connection;
    // Without lanes, the key of the versions before them, so their cache still reads.
    const scope = [c.server_url, c.collection, host.projectId, team];
    return JSON.stringify(lanes.length ? [...scope, lanes] : scope);
  }

  /** The scope plus the profile and the project overlay it was drawn with. */
  function cacheKey(profile: Profile): string {
    const overlay = settings().projects[0]?.overlay ?? EMPTY_OVERLAY;
    return `${cacheScope()}|${hashText(JSON.stringify([profile, overlay]))}`;
  }

  /** Once per page load, after the profile loaded: takes the cached snapshot for this key, if any. */
  async function loadCache(): Promise<void> {
    if (cacheRead || !cache) return;
    const profile = profiles.current()?.profile;
    if (!profile) return;
    cacheRead = true;
    const entry = await cache.read(cacheKey(profile));
    if (!entry || data) return;
    data = entry.snapshot;
    fetchedAt = entry.fetched_at;
    cached = true;
  }

  function settings(): Settings {
    return settingsFromHost(host, theme, pageProtocol, profiles.view(), team, lanes);
  }

  function snapshot(): AppSnapshot {
    const view = profiles.view();
    shownDefaults = { ...view.defaults, process_defaults: { ...view.defaults.process_defaults } };
    return {
      settings: settingsFromHost(host, theme, pageProtocol, view, team, lanes),
      // The host issues a token on demand while the page is open.
      has_token: true,
      profile: view.stored?.profile ?? null,
      profile_source: view.source,
      profiles: view.summaries,
      data,
      fetched_at: fetchedAt,
      warnings: view.warnings,
    };
  }

  async function loadProfile(): Promise<void> {
    try {
      await profiles.load();
      loadError = null;
    } catch (e) {
      const err = toAppError(e);
      loadError = appError(err.code, redact(err.message));
    }
  }

  /**
   * As the desktop's refresh (`AppService::fill_profile`): the new optional fields the shared
   * profile has unset are filled from the project's field list (read only while one is unset,
   * once per process), and the profile is saved to its own document. A set field is never
   * changed. Best effort: on a failure the profile stays as it is. The legacy profile in use (no
   * id) is left to the user, as saving it moves it.
   */
  async function fillProfile(stored: StoredProfile, s: string): Promise<{ profile: Profile; notice: string | null }> {
    const { profile } = stored;
    if (!profile.id || deps.readOnly) return { profile, notice: null };
    const key = settings().projects[0]?.process_template_id || host.projectId;
    try {
      const known = JSON.stringify(fieldLists.get(key) ?? null);
      const p = JSON.stringify(profile);
      const fill = await bridgeCall(
        () => bridge.fill_profile_fields(s, p, known, getToken),
        isProfileFill,
        'profile fill',
      );
      if (fill.fields) fieldLists.set(key, fill.fields);
      if (!fill.profile) return { profile, notice: null };
      await profiles.save(fill.profile, null);
      return { profile: fill.profile, notice: fill.notice };
    } catch {
      return { profile, notice: null };
    }
  }

  async function bridgeCall<T>(fn: () => Promise<string>, check: (v: unknown) => v is T, what: string): Promise<T> {
    let json: string;
    try {
      json = await fn();
    } catch (e) {
      throw bridgeError(e);
    }
    return parseBridgeJson(json, check, what);
  }

  /** A host service, or undefined if it is missing, fails or does not answer in time. */
  function service<T>(id: string): Promise<T | undefined> {
    return withTimeout(sdk.getService<T>(id), NAV_SERVICE_TIMEOUT_MS, () => appError('unexpected', 'timeout')).catch(
      () => undefined,
    );
  }

  function itemUrl(id: number): string {
    // The project id (a GUID) needs no encoding and is valid in the route like the name.
    return `${host.collectionUrl}${encodeURIComponent(host.projectId)}/_workitems/edit/${id}`;
  }

  const client: ExtClient = {
    async getState() {
      await loadProfile();
      await loadCache();
      return snapshot();
    },

    async refresh(): Promise<Refreshed> {
      if (!profiles.current() && loadError) {
        await loadProfile();
        if (loadError) throw loadError;
        // The page holds no profile yet: it learns of the loaded one on its next load.
        if (profiles.current())
          throw appError('storage', 'The shared profile is available now. Reload the hub to use it.');
      }
      const stored = profiles.current();
      if (!stored) throw appError('no_profile', 'No process profile yet.');
      const s = JSON.stringify(settings());
      const { profile, notice } = await fillProfile(stored, s);
      const p = JSON.stringify(profile);
      const snap = await bridgeCall(() => bridge.fetch_snapshot(s, p, getToken), isSnapshot, 'snapshot');
      data = snap;
      fetchedAt = Math.floor(now() / 1000);
      cached = false;
      cacheRead = true;
      // Keyed by the profile the fetch used, as the next load will see it.
      await cache?.write({ key: cacheKey(profile), scope: cacheScope(), snapshot: snap, fetched_at: fetchedAt });
      return { data: snap, fetched_at: fetchedAt, profile: notice ? profile : null, notice };
    },

    // As the desktop (`AppService::history`): past snapshots are kept, keyed by the request's
    // iteration and the instant, and only the other instants go to the bridge. The bridge checks
    // and splits the instants (`domain::history::plan`); an instant it never saw is not cached.
    async history(request: HistoryRequest): Promise<HistoryResult> {
      const stored = profiles.current();
      if (!stored) throw appError('no_profile', 'No process profile yet.');
      const current = settings();
      const s = JSON.stringify(current);
      const p = JSON.stringify(stored.profile);
      // The profile, the overlay and the team (the active entry) the snapshots were drawn with.
      const scope = JSON.stringify([current.connection, current.projects, p]);
      const past = pastHistory.get(scope) ?? new Map<string, HistorySnapshot>();
      // Most recently used last; the oldest scope goes beyond the bound.
      pastHistory.delete(scope);
      pastHistory.set(scope, past);
      for (const old of pastHistory.keys()) {
        if (pastHistory.size <= HISTORY_SCOPES) break;
        pastHistory.delete(old);
      }
      // The core's check (`plan`) runs for every request, also when the cache holds all of it.
      try {
        bridge.check_history_request(JSON.stringify(request));
      } catch (e) {
        throw bridgeError(e);
      }
      const key = (instant: string) => JSON.stringify([request.iteration ?? null, canonicalInstant(instant)]);
      // Then the persistent copy (IndexedDB, shared by the frames of one origin, #150), keyed by the
      // scope too: one history cache, this page's scopes in memory in front of it.
      const scopeHash = hashScope(scope);
      const storedKey = (instant: string) => `${scopeHash}${key(instant)}`;
      const unseen = request.instants.filter((i) => !past.has(key(i)));
      if (historyCache && unseen.length) {
        const found = await historyCache.read(unseen.map(storedKey));
        for (const i of unseen) {
          const snap = found.get(storedKey(i));
          if (snap) past.set(key(i), snap);
        }
      }
      const missing = request.instants.filter((i) => !past.has(key(i)));
      let fetched: HistoryResult = { snapshots: [], future: [], warnings: [] };
      if (missing.length) {
        const r = JSON.stringify({ ...request, instants: missing });
        fetched = await bridgeCall(() => bridge.fetch_history(s, p, r, getToken), isHistoryResult, 'history');
        // Kept under the scope they were drawn with, also if the page switched scope meanwhile.
        for (const snap of fetched.snapshots) if (snap.past) past.set(key(snap.instant), snap);
        // "Now" is never kept: only what `past` says will not change.
        await historyCache?.write(
          scopeHash,
          new Map(fetched.snapshots.filter((snap) => snap.past).map((snap) => [storedKey(snap.instant), snap])),
        );
      }
      const byInstant = new Map(fetched.snapshots.map((snap) => [key(snap.instant), snap]));
      const snapshots: HistorySnapshot[] = [];
      const seen = new Set<string>();
      for (const instant of request.instants) {
        const k = key(instant);
        const snap = byInstant.get(k) ?? past.get(k);
        if (snap && !seen.has(k)) {
          seen.add(k);
          snapshots.push(snap);
        }
      }
      return { snapshots, future: fetched.future, warnings: fetched.warnings };
    },

    async saveSettings(form: SettingsForm) {
      // The connection comes from the host: only the theme and the host project's scope are
      // kept, in this browser. The shell still sends the connection fields (and an empty
      // token); they are ignored.
      if (!THEMES.includes(form.settings.theme)) throw appError('invalid_input', 'Unknown theme.');
      const entry = form.settings.projects.find((p) => p.id === host.projectId);
      const picked = entry?.team.trim() ?? team;
      const pickedLanes = (entry?.lane_teams ?? lanes).map((t) => t.trim()).filter((t) => t !== '');
      theme = form.settings.theme;
      try {
        storage?.setItem(THEME_KEY, theme);
      } catch {
        /* storage unavailable: the choice holds for this session */
      }
      // The collection default and process defaults (profile dialog), shared in extension data.
      const { default_profile_id, process_defaults } = form.settings;
      await profiles.saveDefaults({ default_profile_id, process_defaults: { ...process_defaults } }, shownDefaults);
      // Only once the shared save went through, so a failed save changes nothing of the scope.
      if (picked !== team || JSON.stringify(pickedLanes) !== JSON.stringify(lanes)) {
        writeTeam(picked);
        writeLanes(pickedLanes);
        // The last fetch was for the other scope.
        data = null;
        fetchedAt = null;
        cached = false;
      }
      return snapshot();
    },

    async detectProfile(): Promise<Detection> {
      const s = JSON.stringify(settings());
      return bridgeCall(() => bridge.detect_profile(s, getToken), isDetection, 'detection');
    },

    async saveProfile(profile: Profile, overlay?: ProjectOverlay | null, projectId?: string | null) {
      // The hub shows one project: the host's.
      if (projectId && projectId !== host.projectId) throw appError('invalid_input', 'This project is not tracked.');
      // The core's rule, as on the desktop: nothing is written if the profile is refused.
      try {
        bridge.validate_profile(JSON.stringify(profile));
      } catch (e) {
        throw bridgeError(e);
      }
      await profiles.save(profile, overlay ?? null);
      loadError = null;
      // The cached snapshot was drawn with the old profile or overlay.
      await cache?.dropScope(cacheScope());
      return snapshot();
    },

    // Deletes the profile's own extension data document; the store refuses one in use.
    async deleteProfile(id: string): Promise<AppSnapshot> {
      await profiles.remove(id);
      return snapshot();
    },

    async listPresets(): Promise<Profile[]> {
      return bridgeCall(async () => bridge.list_presets(), isProfileList, 'preset list');
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const s = JSON.stringify(settings());
      return bridgeCall(() => bridge.list_projects(s, getToken), isProjectList, 'project list');
    },

    async listTeams(projectId: string): Promise<TeamInfo[]> {
      const s = JSON.stringify(settings());
      return bridgeCall(() => bridge.list_teams(s, projectId, getToken), isTeamList, 'team list');
    },

    async revealTrace(): Promise<null> {
      throw appError('not_implemented', 'Diagnose traces are available in the desktop app only.');
    },

    // No-op: the host owns the token and the page never holds one.
    async clearToken() {
      return snapshot();
    },

    async openItem(id: number): Promise<null> {
      if (!Number.isSafeInteger(id) || id <= 0) throw appError('invalid_input', 'Invalid work item id.');
      const [form, nav] = await Promise.all([
        service<IWorkItemFormNavigationService>(SERVICE.workItemForm),
        service<IHostNavigationService>(SERVICE.hostNavigation),
      ]);
      if (typeof form?.openWorkItem === 'function') {
        // Not awaited: the promise stays pending while the dialog is open (#30). A synchronous
        // throw is caught too.
        void Promise.resolve()
          .then(() => form.openWorkItem(id))
          .catch(() => console.warn('adomap: the work item dialog reported an error.'));
        return null;
      }
      if (typeof nav?.navigate === 'function') {
        nav.navigate(itemUrl(id));
        return null;
      }
      throw appError('unexpected', `Work item ${id} could not be opened: the host offers no navigation service.`);
    },

    profileMeta: () => profiles.meta(),
    theme: () => theme,
    cacheState: () => ({
      cached,
      stale: cached && fetchedAt !== null && Math.floor(now() / 1000) - fetchedAt > CACHE_FRESH_SECS,
    }),
  };
  return client;
}

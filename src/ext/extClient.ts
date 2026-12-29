import { appError, isAppError, toAppError, type Client } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Detection } from '../api/generated/Detection';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { HistoryResult } from '../api/generated/HistoryResult';
import type { HistorySnapshot } from '../api/generated/HistorySnapshot';
import type { Profile } from '../api/generated/Profile';
import type { ProfileFill } from '../api/generated/ProfileFill';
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
  isSnapshot,
  parseBridgeJson,
  readStoredProfile,
  type GetToken,
  type SnapshotParts,
  type WasmBridge,
} from './bridge';
import {
  createProfileStore,
  DATA_TIMEOUT_MS,
  type CollectionDefaults,
  type ProfileMeta,
  type ProfileView,
} from './profileStore';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY, projectEntry, servicesOrganization } from '../domain/settings';
import { hashScope, hashText } from '../domain/hash';
import { createRedetectMemory } from '../state/projectPrefs';
import { createMarkStore, indexedDbMarks, type MarkStorage } from './markStorage';
import { redact, withTimeout } from './safety';
import {
  accountPrefix,
  CACHE_FRESH_SECS,
  createHistoryCache,
  createSnapshotCache,
  dropUnownedEntries,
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

export const THEME_KEY = 'adomap.ext.theme';
// Per-browser team scope (never written to the server); empty means the whole project.
export const TEAM_KEY_PREFIX = 'adomap.ext.team.';
export const LANES_KEY_PREFIX = 'adomap.ext.lanes.';
const NAV_SERVICE_TIMEOUT_MS = 5_000;
export const FILLED_SHOWN_KEY = 'adomap.ext.filledShown';
const HISTORY_SCOPES = 4;
const FILLED_NOTICE =
  'Some fields missing from this profile were found on the server and are used now. Open Profile and save to keep them.';

// Shared for one page load so the server field list is fetched at most once, even after a failure.
export interface FieldLookup {
  names: string[] | null;
  failed: boolean;
}

type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem'>>;

export interface ExtClientDeps {
  sdk: ExtSdk;
  bridge: WasmBridge;
  host: HostContext;
  themeStorage?: ThemeStorage | null;
  now?: () => number;
  pageProtocol?: string;
  projectProcess?: () => Promise<string>;
  cache?: CacheStorage | null;
  marks?: MarkStorage | null;
  // Widget mode: skips project setup and refuses profile writes; missing fields are still filled in memory.
  readOnly?: boolean;
  // Reused across widget redraws, which construct a fresh client each time.
  fieldLookup?: FieldLookup;
  team?: string;
  // A partial snapshot is never cached because the hub reads the same cache and needs the whole one.
  parts?: SnapshotParts;
}

export interface ExtClient extends Client {
  profileMeta(): ProfileMeta | null;
  theme(): Theme;
  cacheState(): { cached: boolean; stale: boolean };
  takeNotice(): string | null;
}

const THEMES: readonly Theme[] = ['system', 'light', 'dark'];

// The last path segment of the collection URL is the collection; everything before it (including any virtual directory) is the server root.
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
    throw appError('invalid_input', 'The collection URL from Azure DevOps is not valid.');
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
    if (!last)
      throw appError('invalid_input', 'The collection URL from Azure DevOps does not include a collection name.');
    try {
      collection = decodeURIComponent(last);
    } catch {
      throw appError('invalid_input', 'The collection name in the Azure DevOps URL is not valid.');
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
        ...(view?.project.previous_profile_id && { previous_profile_id: view.project.previous_profile_id }),
        process_template_id: view?.project.process_template_id ?? '',
        ...(view?.project.ask_profile && { ask_profile: true }),
        ...(view?.project.shown_types && { shown_types: view.project.shown_types }),
        overlay: view?.project.overlay ?? EMPTY_OVERLAY,
        team_units: { ...view?.project.team_units },
      }),
    ],
    active_project: host.projectId,
    process_defaults: { ...view?.defaults.process_defaults },
    default_profile_id: view?.defaults.default_profile_id ?? null,
    theme,
  };
}

// Must match core's canonical_instant; non-matching strings pass through for the bridge to reject.
function canonicalInstant(instant: string): string {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/.exec(instant);
  return m ? `${m[1]}Z` : instant;
}

// Reading `indexedDB` itself throws in a frame without storage access.
function orNull<T>(open: () => T | null): T | null {
  try {
    return open();
  } catch {
    return null;
  }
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

// If profile loading fails, getState still resolves with profile: null so the hub stays usable; refresh reports the error.
export function createExtClient(deps: ExtClientDeps): ExtClient {
  const { sdk, bridge, host } = deps;
  const now = deps.now ?? Date.now;
  const storage = deps.themeStorage === undefined ? defaultStorage() : deps.themeStorage;
  const pageProtocol = deps.pageProtocol ?? defaultProtocol();
  let process: Promise<string> | null = null;
  const projectProcess = (): Promise<string> =>
    (process ??= (deps.projectProcess ?? processFromServer)().catch(() => ''));
  const profiles = createProfileStore(
    sdk,
    host.extensionId,
    { id: host.projectId, name: host.projectName },
    projectProcess,
    () => ({ saved_by: host.userName, saved_at: Math.floor(now() / 1000) }),
    (raw) => readStoredProfile(bridge, raw),
    deps.readOnly ?? false,
  );
  const getToken: GetToken = () => sdk.getAccessToken();
  const cacheStorage = deps.cache === undefined ? orNull(indexedDbStorage) : deps.cache;
  const parts = deps.parts ?? 'all';
  const cache: SnapshotCache | null =
    cacheStorage && parts === 'all' ? createSnapshotCache(cacheStorage, now, isSnapshot) : null;
  const historyCache = cacheStorage ? createHistoryCache(cacheStorage, now) : null;
  const account = accountPrefix(host.userId);
  if (cacheStorage && account) void dropUnownedEntries(cacheStorage);
  let cached = false;
  let cacheRead = false;

  let theme: Theme = readTheme();
  const teamKey = `${TEAM_KEY_PREFIX}${host.projectId}`;
  let team: string = deps.team ?? readTeam();
  const lanesKey = `${LANES_KEY_PREFIX}${host.projectId}`;
  // Widgets target one team, so lane teams are disabled and localStorage is untouched.
  let lanes: string[] = deps.team !== undefined ? [] : readLanes();
  let data: Snapshot | null = null;
  let fetchedAt: number | null = null;
  let loadError: AppError | null = null;
  // Tracked separately from the store so saveSettings only writes defaults the user
  // actually changed, rather than reverting concurrent changes from stale snapshots.
  let shownDefaults: CollectionDefaults = { default_profile_id: null, process_defaults: {} };
  let shownPin: string | null = null;
  let shownAsk = false;
  // Named like the other `shown…`: what the page had.
  let shownKept: string[] = [];
  let shownOverlay: ProjectOverlay = EMPTY_OVERLAY;
  let processName = '';
  // Caches the last HISTORY_SCOPES scopes so switching teams back reuses past snapshots; never stores tokens or headers.
  const pastHistory = new Map<string, Map<string, HistorySnapshot>>();
  const lookup: FieldLookup = deps.fieldLookup ?? { names: null, failed: false };
  const shownFills = createRedetectMemory(storage, FILLED_SHOWN_KEY);
  let unshownFill: string | null = null;
  let filled = false;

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

  async function processFromServer(): Promise<string> {
    const s = JSON.stringify(settings());
    const info = await bridgeCall<ProjectInfo>(() => bridge.project_info(s, host.projectId, getToken), 'project');
    processName = info.process_name;
    return info.process_template_id;
  }

  function cacheScope(): string {
    const c = settings().connection;
    const scope = [c.server_url, c.collection, host.projectId, team];
    return `${account}${JSON.stringify(lanes.length ? [...scope, lanes] : scope)}`;
  }

  function cacheKey(profile: Profile): string {
    const overlay = settings().projects[0]?.overlay ?? EMPTY_OVERLAY;
    return `${cacheScope()}|${hashText(JSON.stringify([profile, overlay]))}`;
  }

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
    shownPin = view.project.profile_id;
    shownAsk = !!view.project.ask_profile;
    shownKept = view.project.shown_types ?? [];
    shownOverlay = view.project.overlay;
    shownDefaults = { ...view.defaults, process_defaults: { ...view.defaults.process_defaults } };
    return {
      settings: settingsFromHost(host, theme, pageProtocol, view, team, lanes),
      // The host issues a token on demand while the page is open.
      has_token: true,
      profile: view.stored?.profile ?? null,
      profile_source: view.source,
      ...(view.role && { profile_role: view.role }),
      process_projects: view.processProjects,
      process_exceptions: view.processExceptions,
      project_names: view.projectNames,
      project_hidden_types: view.projectHiddenTypes,
      ...(processName && { process_name: processName }),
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

  // Fills missing fields in memory before cache lookup so visits share cache keys; legacy profiles (no id) stay untouched.
  async function fillProfile(): Promise<void> {
    const profile = profiles.current()?.profile;
    if (!profile?.id || lookup.failed) return;
    try {
      const [s, p, known] = [settings(), profile, lookup.names].map((v) => JSON.stringify(v)) as [
        string,
        string,
        string,
      ];
      const fill = await bridgeCall<ProfileFill>(
        () =>
          withTimeout(bridge.fill_profile_fields(s, p, known, getToken), DATA_TIMEOUT_MS, () =>
            appError('unexpected', 'timeout'),
          ),
        'profile fill',
      );
      if (fill.fields) lookup.names = fill.fields;
      if (!fill.profile || !profiles.showFilled(profile, fill.profile)) return;
      filled = true;
      const before = profile.fields;
      const after = fill.profile.fields;
      const keys = (Object.keys(after) as (keyof Profile['fields'])[]).filter((k) => after[k] !== before[k]);
      const id = `${profile.id}:${keys.sort().join(',')}`;
      if (!deps.readOnly && !shownFills.isDismissed(host.collectionUrl, id)) unshownFill = id;
    } catch {
      lookup.failed = true;
    }
  }

  // Keyed per collection because collections on one server share browser storage and may reuse profile ids.
  function takeNotice(): string | null {
    if (unshownFill === null) return null;
    shownFills.dismiss(host.collectionUrl, unshownFill);
    unshownFill = null;
    return FILLED_NOTICE;
  }

  async function bridgeCall<T>(fn: () => Promise<string>, what: string): Promise<T> {
    let json: string;
    try {
      json = await fn();
    } catch (e) {
      throw bridgeError(e);
    }
    return parseBridgeJson<T>(json, what);
  }

  function service<T>(id: string): Promise<T | undefined> {
    return withTimeout(sdk.getService<T>(id), NAV_SERVICE_TIMEOUT_MS, () => appError('unexpected', 'timeout')).catch(
      () => undefined,
    );
  }

  // Azure DevOps accepts the project GUID in the _workitems/edit route in place of the project name.
  function itemUrl(id: number): string {
    return `${host.collectionUrl}${encodeURIComponent(host.projectId)}/_workitems/edit/${id}`;
  }

  const markOwner = () => {
    const c = settings().connection;
    return { serverUrl: c.server_url, collection: c.collection, userId: host.userId };
  };
  const markStorage = deps.marks === undefined ? orNull(indexedDbMarks) : deps.marks;

  const client: ExtClient = {
    ...(deps.readOnly ? {} : { marks: createMarkStore(markStorage, markOwner, now) }),

    async getState() {
      await loadProfile();
      await fillProfile();
      await loadCache();
      return snapshot();
    },

    async refresh(): Promise<Refreshed> {
      if (!profiles.current() && loadError) {
        await loadProfile();
        if (loadError) throw loadError;
        if (profiles.current())
          throw appError('storage', 'The shared profile is available now. Reload the hub to use it.');
      }
      await fillProfile();
      const profile = profiles.current()?.profile;
      if (!profile) throw appError('no_profile', 'No process profile yet.');
      const s = JSON.stringify(settings());
      const p = JSON.stringify(profile);
      const snap = await bridgeCall<Snapshot>(() => bridge.fetch_snapshot(s, p, parts, getToken), 'snapshot');
      data = snap;
      fetchedAt = Math.floor(now() / 1000);
      cached = false;
      cacheRead = true;
      // Keyed by the filled profile used for the fetch, matching what the next load will read.
      await cache?.write({ key: cacheKey(profile), scope: cacheScope(), snapshot: snap, fetched_at: fetchedAt });
      return { data: snap, fetched_at: fetchedAt, profile: filled ? profile : null, notice: takeNotice() };
    },

    async history(request: HistoryRequest): Promise<HistoryResult> {
      const stored = profiles.current();
      if (!stored) throw appError('no_profile', 'No process profile yet.');
      const current = settings();
      const s = JSON.stringify(current);
      const p = JSON.stringify(stored.profile);
      // These change no fetched data, so leave them out of the saved history key.
      const projects = current.projects.map(({ team_units: _units, shown_types: _shown, ...rest }) => rest);
      const scope = JSON.stringify([current.connection, projects, p]);
      const past = pastHistory.get(scope) ?? new Map<string, HistorySnapshot>();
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
      const scopeHash = `${account}${hashScope(scope)}`;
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
        fetched = await bridgeCall<HistoryResult>(() => bridge.fetch_history(s, p, r, getToken), 'history');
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
      // Connection and token fields from the shared shell are ignored; the host owns them.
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
      // Before the first write: a conflict in it brings in what others changed.
      const before = profiles.view().project;
      const { default_profile_id, process_defaults } = form.settings;
      await profiles.saveDefaults({ default_profile_id, process_defaults: { ...process_defaults } }, shownDefaults);
      if (entry) await profiles.saveTeamUnits(entry.team_units ?? {});
      if (entry && entry.profile_id !== shownPin) await profiles.pin(entry.profile_id, before);
      else if (entry && shownAsk && !entry.ask_profile) await profiles.answer(before.profile_id);
      const filtered = !!entry && JSON.stringify(entry.overlay) !== JSON.stringify(shownOverlay);
      if (filtered) await profiles.saveOverlay(entry.overlay, before.overlay);
      const kept = entry?.shown_types?.filter((t) => !shownKept.includes(t)) ?? [];
      if (kept.length > 0) await profiles.addShownTypes(kept);
      await fillProfile();
      // Only once the shared save went through, so a failed save changes nothing of the scope.
      if (filtered || picked !== team || JSON.stringify(pickedLanes) !== JSON.stringify(lanes)) {
        writeTeam(picked);
        writeLanes(pickedLanes);
        data = null;
        fetchedAt = null;
        cached = false;
      }
      return snapshot();
    },

    async detectProfile(): Promise<Detection> {
      const s = JSON.stringify(settings());
      return bridgeCall<Detection>(() => bridge.detect_profile(s, getToken), 'detection');
    },

    async checkProcess(): Promise<Detection> {
      const s = JSON.stringify(settings());
      return bridgeCall<Detection>(() => bridge.check_process(s, getToken), 'process check');
    },

    async saveProfile(profile, scope, overlay, projectId, processId) {
      if (projectId && projectId !== host.projectId) throw appError('invalid_input', 'This project is not tracked.');
      try {
        bridge.validate_profile(JSON.stringify(profile));
      } catch (e) {
        throw bridgeError(e);
      }
      try {
        await profiles.save(profile, scope, overlay ?? null, processId ?? '');
      } catch (e) {
        // The page loads next, and has to ask for the process again.
        if (isAppError(e) && e.moved) process = null;
        throw e;
      }
      unshownFill = null;
      loadError = null;
      await fillProfile();
      await cache?.dropScope(cacheScope());
      return snapshot();
    },

    async deleteProfile(id: string): Promise<AppSnapshot> {
      await profiles.remove(id);
      await fillProfile();
      return snapshot();
    },

    async listPresets(): Promise<Profile[]> {
      return bridgeCall<Profile[]>(async () => bridge.list_presets(), 'preset list');
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const s = JSON.stringify(settings());
      return bridgeCall<ProjectInfo[]>(() => bridge.list_projects(s, getToken), 'project list');
    },

    async listTeams(projectId: string): Promise<TeamInfo[]> {
      const s = JSON.stringify(settings());
      return bridgeCall<TeamInfo[]>(() => bridge.list_teams(s, projectId, getToken), 'team list');
    },

    async revealTrace(): Promise<null> {
      throw appError('not_implemented', 'Diagnose traces are available in the desktop app only.');
    },

    // No-op: the host owns the token and the page never holds one.
    async clearToken() {
      return snapshot();
    },

    async openItem(id: number): Promise<null> {
      if (!Number.isSafeInteger(id) || id <= 0) throw appError('invalid_input', 'Invalid work item ID.');
      const [form, nav] = await Promise.all([
        service<IWorkItemFormNavigationService>(SERVICE.workItemForm),
        service<IHostNavigationService>(SERVICE.hostNavigation),
      ]);
      if (typeof form?.openWorkItem === 'function') {
        // Not awaited: openWorkItem stays pending until the user closes the dialog.
        void Promise.resolve()
          .then(() => form.openWorkItem(id))
          .catch(() => console.warn('adomap: the work item dialog reported an error.'));
        return null;
      }
      if (typeof nav?.navigate === 'function') {
        nav.navigate(itemUrl(id));
        return null;
      }
      throw appError('unexpected', `Could not open work item ${id}: Azure DevOps navigation is unavailable.`);
    },

    takeNotice,
    profileMeta: () => profiles.meta(),
    theme: () => theme,
    cacheState: () => ({
      cached,
      stale: cached && fetchedAt !== null && Math.floor(now() / 1000) - fetchedAt > CACHE_FRESH_SECS,
    }),
  };
  return client;
}

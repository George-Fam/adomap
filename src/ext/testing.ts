// In-memory fakes of the SDK, the extension data service and the wasm bridge, for the tests of
// `src/ext/`. Synthetic values only.
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import { tidyDeclined, upgradeProfile } from '../domain/profileUpgrade';
import { EMPTY_OVERLAY } from '../domain/settings';
import type { GetToken, WasmBridge } from './bridge';
import { SERVICE, type ExtDocument, type ExtSdk, type HostContext, type IExtensionDataManager } from './sdk';

/** A synthetic token: tests check it never shows up where it must not. */
export const TOKEN = 'synthetic-token-0000-not-real';
export const PROJECT_ID = '00000000-0000-4000-8000-000000000001';

export const HOST: HostContext = {
  projectId: PROJECT_ID,
  projectName: 'Demo Project',
  collectionUrl: 'https://tfs.example.com/tfs/Default%20Collection/',
  userName: 'Test User',
  extensionId: 'example-publisher.adomap',
};

export function profile(name = 'Synthetic'): Profile {
  return {
    format: 2,
    id: '',
    name,
    process_template_id: '',
    origin: { kind: 'edited' },
    levels: [],
    types: [],
    hidden_types: [],
    hidden_states: [],
    declined_fields: [],
    links: { parent: 'System.LinkTypes.Hierarchy-Reverse', dependencies: [] },
    fields: {
      id: 'System.Id',
      project: 'System.TeamProject',
      title: 'System.Title',
      item_type: 'System.WorkItemType',
      state: 'System.State',
      iteration: 'System.IterationPath',
      tags: 'System.Tags',
      assignee: 'System.AssignedTo',
      priority: null,
      points: null,
      blocked_reason: null,
      blocked_flag: null,
      external_owner: null,
      changed_date: null,
      state_change_date: null,
      activated_date: null,
      closed_date: null,
      target_date: null,
      backlog_rank: null,
      area_path: null,
    },
    blocked_states: [],
    dependency_types: [],
  };
}

type Thrown = { status: number; message: string; serverError?: { typeKey: string } };

/** Extension data in memory, with the server's etag rules: create fails if the id exists, update needs the current etag. */
export function fakeExtensionData() {
  const docs = new Map<string, ExtDocument & { __etag: number }>();
  const tokens: string[] = [];
  /** Operations that fail with a server error whose message carries a credential. */
  const failing = new Set<'get' | 'list' | 'create' | 'update' | 'delete'>();
  const maybeFail = (op: 'get' | 'list' | 'create' | 'update' | 'delete') => {
    if (failing.has(op))
      throw { status: 500, message: `Server error. Authorization: Bearer ${TOKEN}` } satisfies Thrown;
  };
  const key = (c: string, id: string) => `${c}/${id}`;
  const manager: IExtensionDataManager = {
    async getDocument(c, id) {
      maybeFail('get');
      const d = docs.get(key(c, id));
      if (!d) throw { status: 404, message: 'Document does not exist' } satisfies Thrown;
      return structuredClone(d);
    },
    async getDocuments(c) {
      maybeFail('list');
      return [...docs].filter(([k]) => k.startsWith(`${c}/`)).map(([, d]) => structuredClone(d));
    },
    async createDocument(c, doc) {
      maybeFail('create');
      if (docs.has(key(c, doc.id))) {
        throw { status: 409, message: 'exists', serverError: { typeKey: 'DocumentExistsException' } } satisfies Thrown;
      }
      const stored = { ...structuredClone(doc), __etag: 1 };
      docs.set(key(c, doc.id), stored);
      return structuredClone(stored);
    },
    async updateDocument(c, doc) {
      maybeFail('update');
      const cur = docs.get(key(c, doc.id));
      if (!cur) {
        throw {
          status: 404,
          message: 'Document does not exist',
          serverError: { typeKey: 'DocumentDoesNotExistException' },
        } satisfies Thrown;
      }
      if (cur.__etag !== doc.__etag) {
        throw {
          status: 400,
          message: 'version mismatch',
          serverError: { typeKey: 'InvalidDocumentVersionException' },
        } satisfies Thrown;
      }
      const stored = { ...structuredClone(doc), __etag: cur.__etag + 1 };
      docs.set(key(c, doc.id), stored);
      return structuredClone(stored);
    },
    async deleteDocument(c, id) {
      maybeFail('delete');
      if (!docs.delete(key(c, id))) {
        throw {
          status: 404,
          message: 'Document does not exist',
          serverError: { typeKey: 'DocumentDoesNotExistException' },
        } satisfies Thrown;
      }
    },
  };
  return {
    docs,
    failing,
    /** Tokens the data service was given (it needs one to build its manager). */
    tokens,
    service: {
      async getExtensionDataManager(_extensionId: string, accessToken: string) {
        tokens.push(accessToken);
        return manager;
      },
    },
  };
}

export interface FakeSdkOptions {
  project?: { id: string; name: string } | null;
  services?: Record<string, unknown>;
}

/** The SDK in memory. `calls` records the order of SDK calls. */
export function fakeSdk(opts: FakeSdkOptions = {}) {
  const calls: string[] = [];
  const data = fakeExtensionData();
  const services: Record<string, unknown> = {
    [SERVICE.location]: {
      getResourceAreaLocation: async () => {
        calls.push('getResourceAreaLocation');
        return 'https://tfs.example.com/tfs/Default%20Collection';
      },
    },
    [SERVICE.extensionData]: data.service,
    ...opts.services,
  };
  const project = opts.project === undefined ? { id: PROJECT_ID, name: 'Demo Project' } : opts.project;
  const sdk: ExtSdk = {
    async init(o) {
      calls.push(`init:${JSON.stringify(o)}`);
    },
    async ready() {
      calls.push('ready');
    },
    async notifyLoadSucceeded() {
      calls.push('notifyLoadSucceeded');
    },
    async notifyLoadFailed() {
      calls.push('notifyLoadFailed');
    },
    getWebContext: () => {
      calls.push('getWebContext');
      return { project };
    },
    getUser: () => ({ name: 'test.user', displayName: 'Test User' }),
    getExtensionContext: () => ({ id: 'example-publisher.adomap' }),
    async getService<T>(id: string): Promise<T> {
      calls.push(`getService:${id}`);
      if (id in services) return services[id] as T;
      throw new Error(`no service ${id}`);
    },
    async getAccessToken() {
      calls.push('getAccessToken');
      return TOKEN;
    },
  };
  return { sdk, calls, data };
}

export const SNAPSHOT: Snapshot = {
  items: [],
  dependencies: [],
  iterations: [],
  warnings: [],
  calendar: null,
  teams: [],
  outside_dependencies: [],
  default_team: null,
  forecast_teams: [],
};

/** The wasm bridge in memory. It calls `get_token` like the real one, and records what it got. */
export function fakeBridge() {
  const seen: { settings: string[]; profiles: string[]; tokens: string[]; validated: string[] } = {
    settings: [],
    profiles: [],
    tokens: [],
    validated: [],
  };
  const bridge: WasmBridge = {
    list_presets: () => JSON.stringify([profile('Agile (preset)')]),
    // Accepts any profile: the rule itself is tested in Rust (`Profile::validate`).
    validate_profile(profile_json: string) {
      seen.validated.push(profile_json);
    },
    check_history_request() {},
    // The core's reading (serde defaults, `Profile::validate`) is tested in Rust and end to end:
    // here a format-1 profile is upgraded, an absent optional field is null, declined fields are
    // tidied, and anything without a name and a level list is no profile.
    read_stored_profile(profile_json: string) {
      const v = JSON.parse(profile_json) as Partial<Profile> | null;
      if (typeof v?.name !== 'string' || !Array.isArray(v.levels)) return 'null';
      const optional = Object.entries(profile().fields).filter(([, f]) => f === null);
      const fields = { ...Object.fromEntries(optional), ...v.fields } as Profile['fields'];
      const declined = tidyDeclined(v.declined_fields ?? [], fields);
      const { profile: p, wiqlFilter } = upgradeProfile({ ...v, fields, declined_fields: declined } as Profile);
      return JSON.stringify({
        profile: p,
        overlay: wiqlFilter === null ? null : { ...EMPTY_OVERLAY, wiql_filter: wiqlFilter },
      });
    },
    async detect_profile(settings_json: string, get_token: GetToken) {
      seen.settings.push(settings_json);
      seen.tokens.push(await get_token());
      return JSON.stringify({ profile: profile('Detected'), notes: [] });
    },
    async fetch_snapshot(settings_json: string, profile_json: string, get_token: GetToken) {
      seen.settings.push(settings_json);
      seen.profiles.push(profile_json);
      seen.tokens.push(await get_token());
      return JSON.stringify(SNAPSHOT);
    },
    async fetch_history(settings_json: string, profile_json: string, _request_json: string, get_token: GetToken) {
      seen.settings.push(settings_json);
      seen.profiles.push(profile_json);
      seen.tokens.push(await get_token());
      return JSON.stringify({ snapshots: [], future: [], warnings: [] });
    },
    async list_projects(settings_json: string, get_token: GetToken) {
      seen.settings.push(settings_json);
      seen.tokens.push(await get_token());
      return '[]';
    },
    async list_teams(settings_json: string, _project_id: string, get_token: GetToken) {
      seen.settings.push(settings_json);
      seen.tokens.push(await get_token());
      return '[]';
    },
    // Fills nothing: the rule itself is tested in Rust (`profile_rules::fill_new_fields`).
    async fill_profile_fields() {
      return JSON.stringify({ profile: null, notice: null, fields: null });
    },
  };
  return { bridge, seen };
}

/** A `Storage`-like map, to see what the client writes. */
export function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

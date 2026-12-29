import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import { tidyDeclined, upgradeProfile } from '../domain/profileUpgrade';
import { EMPTY_OVERLAY } from '../domain/settings';
import type { GetToken, WasmBridge } from './bridge';
import { SERVICE, type ExtDocument, type ExtSdk, type HostContext, type IExtensionDataManager } from './sdk';

export const TOKEN = 'synthetic-token-0000-not-real';
export const PROJECT_ID = '00000000-0000-4000-8000-000000000001';

export const USER_ID = '00000000-0000-4000-8000-0000000000aa';

export const HOST: HostContext = {
  projectId: PROJECT_ID,
  projectName: 'Demo Project',
  collectionUrl: 'https://tfs.example.com/tfs/Default%20Collection/',
  userName: 'Test User',
  userId: USER_ID,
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

// Answers as recorded from Azure DevOps Server 25H2.
export function fakeExtensionData() {
  const docs = new Map<string, ExtDocument & { __etag: number }>();
  // A collection is there from its first document on, also when that is deleted.
  const created = new Set<string>();
  const tokens: string[] = [];
  const failing = new Set<'get' | 'list' | 'create' | 'update' | 'delete'>();
  const maybeFail = (op: 'get' | 'list' | 'create' | 'update' | 'delete') => {
    if (failing.has(op))
      throw { status: 500, message: `Server error. Authorization: Bearer ${TOKEN}` } satisfies Thrown;
  };
  const key = (c: string, id: string) => `${c}/${id}`;
  const refuse = (status: number, typeKey: string): never => {
    throw { status, message: `Synthetic ${typeKey}`, serverError: { typeKey } } satisfies Thrown;
  };
  const inCollection = (c: string) => [...docs].filter(([k]) => k.startsWith(`${c}/`)).map(([, d]) => d);
  const find = (c: string, id: string) =>
    docs.get(key(c, id)) ??
    refuse(
      404,
      created.has(c) || inCollection(c).length
        ? 'DocumentDoesNotExistException'
        : 'DocumentCollectionDoesNotExistException',
    );
  const manager: IExtensionDataManager = {
    async getDocument(c, id) {
      maybeFail('get');
      return structuredClone(find(c, id));
    },
    async getDocuments(c) {
      maybeFail('list');
      const found = inCollection(c);
      if (!found.length && !created.has(c)) refuse(404, 'DocumentCollectionDoesNotExistException');
      return structuredClone(found);
    },
    async createDocument(c, doc) {
      maybeFail('create');
      if (docs.has(key(c, doc.id))) refuse(400, 'DocumentExistsException');
      created.add(c);
      const stored = { ...structuredClone(doc), __etag: 1 };
      docs.set(key(c, doc.id), stored);
      return structuredClone(stored);
    },
    async updateDocument(c, doc) {
      maybeFail('update');
      const cur = find(c, doc.id);
      if (cur.__etag !== doc.__etag) refuse(400, 'InvalidDocumentVersionException');
      const stored = { ...structuredClone(doc), __etag: cur.__etag + 1 };
      docs.set(key(c, doc.id), stored);
      return structuredClone(stored);
    },
    async deleteDocument(c, id) {
      maybeFail('delete');
      find(c, id);
      created.add(c);
      docs.delete(key(c, id));
    },
  };
  return {
    docs,
    failing,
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
    getUser: () => ({ id: USER_ID, name: 'test.user', displayName: 'Test User' }),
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

export function fakeBridge() {
  const seen: { settings: string[]; profiles: string[]; tokens: string[]; validated: string[]; parts: string[] } = {
    settings: [],
    profiles: [],
    tokens: [],
    validated: [],
    parts: [],
  };
  const bridge: WasmBridge = {
    list_presets: () => JSON.stringify([profile('Agile (preset)')]),
    validate_profile(profile_json: string) {
      seen.validated.push(profile_json);
    },
    check_history_request() {},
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
    check_process: () => Promise.resolve(JSON.stringify({ profile: profile('Checked'), notes: [] })),
    async fetch_snapshot(settings_json: string, profile_json: string, parts: string, get_token: GetToken) {
      seen.parts.push(parts);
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
    async project_info(settings_json: string, project_id: string, get_token: GetToken) {
      seen.settings.push(settings_json);
      seen.tokens.push(await get_token());
      return JSON.stringify({ id: project_id, name: 'Demo Project', process_template_id: '', process_name: '' });
    },
    async list_teams(settings_json: string, _project_id: string, get_token: GetToken) {
      seen.settings.push(settings_json);
      seen.tokens.push(await get_token());
      return '[]';
    },
    async fill_profile_fields() {
      return JSON.stringify({ profile: null, notice: null, fields: null });
    },
  };
  return { bridge, seen };
}

export function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
  };
}

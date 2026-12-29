import { exactText } from '../domain/dates';
import { withTeamUnit, type TeamUnits } from '../domain/pace/teamUnit';
import { parseUnit, type BurndownUnit } from '../domain/pace/unit';
import { appError, isAppError } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { Profile } from '../api/generated/Profile';
import type { ProfileRole } from '../api/generated/ProfileRole';
import type { ProfileSource } from '../api/generated/ProfileSource';
import type { ProfileSummary } from '../api/generated/ProfileSummary';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { SaveScope } from '../api/generated/SaveScope';
import {
  adoptProfiles,
  asksProfile,
  checkDelete,
  isInUse,
  planSave,
  previousPin,
  processExceptions,
  processProfile,
  processReach,
  profileRole,
  resolveProfile,
  type SavePlan,
  usedElsewhere,
  withProcessProfile,
} from '../domain/profileRules';
import { str, strings, tidyDeclined } from '../domain/profileUpgrade';
import { EMPTY_OVERLAY } from '../domain/settings';
import type { StoredProfileRead } from './bridge';
import { redact, withTimeout } from './safety';
import { SERVICE, type ExtDocument, type ExtSdk, type IExtensionDataManager, type IExtensionDataService } from './sdk';

export const LEGACY_COLLECTION = 'adomap-profiles';
export const PROFILES_COLLECTION = 'adomap-process-profiles';
export const PROJECTS_COLLECTION = 'adomap-projects';
export const SETTINGS_COLLECTION = 'adomap-settings';
export const SETTINGS_DOC_ID = 'collection';
// Azure DevOps extension data limits document ids to 50 characters.
const MAX_DOC_ID = 50;
// Leaves room for -2, -3 suffixes within MAX_DOC_ID.
const MAX_ID_STEM = 40;
const LEGACY_PREFIX = 'profile-';
export const DATA_TIMEOUT_MS = 15_000;
const MERGE_ATTEMPTS = 3;
// Keep in sync with savedLine in the profile view.
const MAX_SAVED_BY = 100;

export interface ProfileMeta {
  saved_by: string;
  saved_at: number;
}

interface Version extends Partial<ProfileMeta> {
  profile: Profile;
}

interface SavedProfile {
  // As the page uses it: it can hold a process or new fields that are not saved yet.
  profile: Profile;
  meta: ProfileMeta | null;
  stored: Profile;
  previous: Version | null;
}

export interface StoredProfile {
  profile: Profile;
  overlay: ProjectOverlay;
  meta: ProfileMeta | null;
}

export interface CollectionDefaults {
  default_profile_id: string | null;
  process_defaults: Record<string, string>;
}

interface ProjectState {
  id: string;
  name: string;
  profile_id: string | null;
  previous_profile_id: string | null;
  process_template_id: string;
  overlay: ProjectOverlay;
  team_units: Record<string, BurndownUnit>;
  ask_profile?: true;
  shown_types?: string[];
}

type ShownChoice = { profile_id: string | null; ask_profile?: boolean | undefined };

// What the project hides was decided later.
function tidyShown({ shown_types = [], ...p }: ProjectState): ProjectState {
  const shown = shown_types.filter((t) => !p.overlay.hidden_types.includes(t));
  return shown.length > 0 ? { ...p, shown_types: shown } : p;
}

const answered = ({ ask_profile: _, ...p }: ProjectState): ProjectState => p;

export interface ProfileView {
  stored: StoredProfile | null;
  source: ProfileSource | null;
  role: ProfileRole | null;
  processProjects: string[];
  processExceptions: string[];
  projectNames: Record<string, string>;
  projectHiddenTypes: Record<string, string[]>;
  project: ProjectState;
  defaults: CollectionDefaults;
  summaries: ProfileSummary[];
  warnings: string[];
}

export interface HostProject {
  id: string;
  name: string;
}

// Extension data has no project scope, so legacy docs key by project id.
export function profileDocumentId(projectId: string): string {
  const id = `${LEGACY_PREFIX}${projectId}`;
  if (!projectId || id.length > MAX_DOC_ID) {
    throw storageError('The project ID cannot be used in Azure DevOps extension storage.');
  }
  return id;
}

// Matches desktop is_valid_id, bounded to MAX_DOC_ID.
export function isValidProfileId(id: string): boolean {
  return /^[a-z0-9-]+$/.test(id) && id.length <= MAX_DOC_ID;
}

// Mirrors core's new_profile_id with a shorter stem (MAX_ID_STEM) to fit extension data document ids.
export function newProfileId(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let stem = '';
  for (const c of name.toLowerCase()) {
    if (/[a-z0-9]/.test(c)) stem += c;
    else if (stem && !stem.endsWith('-')) stem += '-';
  }
  stem = stem.slice(0, MAX_ID_STEM).replace(/-+$/, '') || 'profile';
  for (let n = 1; ; n++) {
    const id = n === 1 ? stem : `${stem}-${n}`;
    if (!used.has(id)) return id;
  }
}

const storageError = (message: string): AppError => appError('storage', message);

function describe(e: unknown): { status?: number; typeKey: string; message: string } {
  if (typeof e !== 'object' || e === null) return { typeKey: '', message: redactSent(String(e)) };
  const o = e as { status?: unknown; message?: unknown; serverError?: { typeKey?: unknown } };
  return {
    status: typeof o.status === 'number' ? o.status : undefined,
    typeKey: typeof o.serverError?.typeKey === 'string' ? o.serverError.typeKey : '',
    message: typeof o.message === 'string' ? redactSent(o.message) : '',
  };
}

function failure(what: string, action: string, e: unknown): AppError {
  // Our own errors (timeout, conflict): already a fixed sentence.
  if (isAppError(e) && e.code === 'storage') return storageError(redact(e.message));
  const d = describe(e);
  const status = d.status !== undefined ? ` (HTTP ${d.status})` : '';
  return storageError(`${what} could not be ${action}${status}${d.message ? `: ${d.message}` : '.'}`);
}

// Stands for the removed token until `redact` has run: the `<` of `<redacted>` would end the
// user information of a URL, and the rest of it would stay. A private-use character.
const SENT = '\uE000';
const redactSent = (text: string) => redact(text).replaceAll(SENT, '<redacted>');

// Must run before `redact`, which cuts the message: a token cut in half would no longer be found.
function withoutToken(e: unknown, token: string): unknown {
  const clean = (text: string) => (token ? text.replaceAll(token, SENT) : text);
  if (typeof e !== 'object' || e === null) return clean(String(e));
  const { status, serverError, message } = e as Record<string, unknown>;
  return { status, serverError, message: typeof message === 'string' ? clean(message) : '' };
}

function isNotFound(e: unknown): boolean {
  const d = describe(e);
  return d.status === 404 || /DoesNotExist/i.test(d.typeKey);
}

// Azure DevOps Server reports an empty collection as one of these typeKeys or a bare 404.
function isNoDocuments(e: unknown): boolean {
  const d = describe(e);
  return (
    d.typeKey === 'DocumentCollectionDoesNotExistException' ||
    d.typeKey === 'DocumentDoesNotExistException' ||
    (d.status === 404 && d.typeKey === '')
  );
}

function isConflict(e: unknown): boolean {
  const d = describe(e);
  return d.status === 409 || d.status === 412 || /InvalidDocumentVersion|DocumentExists|AlreadyExists/i.test(d.typeKey);
}

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function overlayOf(v: unknown): ProjectOverlay {
  const o = obj(v);
  return {
    wiql_filter: str(o.wiql_filter),
    area_path: str(o.area_path),
    hidden_types: strings(o.hidden_types),
    hidden_states: strings(o.hidden_states),
  };
}

function teamUnitsOf(v: unknown): Record<string, BurndownUnit> {
  const units = Object.entries(obj(v)).flatMap(([team, u]) => {
    const unit = parseUnit(u);
    return unit ? [[team, unit] as const] : [];
  });
  return Object.fromEntries(units);
}

function metaOf(doc: Record<string, unknown> | null): ProfileMeta | null {
  return doc && typeof doc.saved_by === 'string' && typeof doc.saved_at === 'number'
    ? { saved_by: doc.saved_by, saved_at: doc.saved_at }
    : null;
}

function defaultsOf(doc: ExtDocument | null): CollectionDefaults {
  const pd: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj(doc?.process_defaults))) {
    if (k.trim() && typeof v === 'string' && v) pd[k.trim().toLowerCase()] = v;
  }
  const d = doc?.default_profile_id;
  return { default_profile_id: typeof d === 'string' && d ? d : null, process_defaults: pd };
}

function projectOf(doc: ExtDocument): ProjectState {
  const pin = doc.profile_id;
  return {
    id: doc.id,
    name: str(doc.name),
    profile_id: typeof pin === 'string' && pin ? pin : null,
    previous_profile_id: str(doc.previous_profile_id) || null,
    process_template_id: str(doc.process_template_id).trim().toLowerCase(),
    overlay: overlayOf(doc.overlay),
    team_units: teamUnitsOf(doc.team_units),
    ...(doc.ask_profile === true && { ask_profile: true }),
    ...(strings(doc.shown_types).length > 0 && { shown_types: strings(doc.shown_types) }),
  };
}

// Sorts object keys so profiles compare equal regardless of key order.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

const sameProfile = (a: Profile, b: Profile): boolean => canonical({ ...a, id: '' }) === canonical({ ...b, id: '' });

function conflictError(meta: ProfileMeta | null, did: string, again: string): AppError {
  const name = meta ? redact(meta.saved_by) : '';
  const shown = name.length > MAX_SAVED_BY ? `${name.slice(0, MAX_SAVED_BY)}…` : name;
  const who = meta ? `${shown} ${did} on ${exactText(new Date(meta.saved_at * 1000))}` : `Someone else ${did}`;
  return storageError(`${who} after you opened it, so your changes were not saved. ${again}`);
}

function movedError(project: string): AppError {
  const moved = `${project} moved to another process in Azure DevOps.`;
  return { ...storageError(`${moved} Your changes were not saved.`), moved };
}

interface Entry<T> {
  value: T;
  etag: ExtDocument['__etag'];
  // Who wrote the document last.
  by?: ProfileMeta | null;
}

export function createProfileStore(
  sdk: ExtSdk,
  extensionId: string,
  host: HostProject,
  processOf: () => Promise<string>,
  stamp: () => ProfileMeta,
  readProfile: (raw: unknown) => StoredProfileRead | null,
  readOnly = false,
) {
  const legacyId = profileDocumentId(host.id);
  if (host.id.length > MAX_DOC_ID)
    throw storageError('The project ID cannot be used in Azure DevOps extension storage.');

  let profiles = new Map<string, Entry<SavedProfile>>();
  let defaults: Entry<CollectionDefaults> = { value: defaultsOf(null), etag: undefined };
  let projects = new Map<string, Entry<ProjectState>>();
  let hostProcess = '';
  let fallback: StoredProfile | null = null;
  let adoptedDefault: { template: string; id: string } | null = null;
  // Created by a save that did not finish: the next save takes it instead of adding one more.
  let unfinished: string | null = null;
  let warnings: string[] = [];
  // Guards against saving over remote documents after a failed load.
  let loaded = false;

  function op<T>(what: string, action: string, fn: (m: IExtensionDataManager) => Promise<T>): Promise<T> {
    const run = async () => {
      const service = await sdk.getService<IExtensionDataService>(SERVICE.extensionData);
      const token = await sdk.getAccessToken();
      try {
        return await fn(await service.getExtensionDataManager(extensionId, token));
      } catch (e) {
        throw withoutToken(e, token);
      }
    };
    return withTimeout(run(), DATA_TIMEOUT_MS, () =>
      storageError(`${what} could not be ${action}: Azure DevOps did not respond in time. Try again.`),
    );
  }

  async function read(what: string, collection: string, id: string): Promise<ExtDocument | null> {
    try {
      return await op(what, 'loaded', (m) => m.getDocument(collection, id));
    } catch (e) {
      if (isNotFound(e)) return null;
      throw failure(what, 'loaded', e);
    }
  }

  async function list(what: string, collection: string): Promise<ExtDocument[]> {
    try {
      const docs = await op(what, 'loaded', (m) => m.getDocuments(collection));
      return Array.isArray(docs) ? docs : [];
    } catch (e) {
      if (isNoDocuments(e)) return [];
      throw failure(what, 'loaded', e);
    }
  }

  function writable(what: string): void {
    if (readOnly) throw storageError(`${what} is read-only here: open Boards → adomap to change it.`);
  }

  function write(what: string, collection: string, doc: ExtDocument, etag: ExtDocument['__etag']) {
    writable(what);
    return op(what, 'saved', (m) =>
      etag === undefined ? m.createDocument(collection, doc) : m.updateDocument(collection, { ...doc, __etag: etag }),
    );
  }

  async function merge<T>(
    what: string,
    collection: string,
    id: string,
    start: Entry<T> | null,
    parse: (doc: ExtDocument | null) => T,
    build: (current: T | null, reread: boolean) => ExtDocument | null,
  ): Promise<Entry<T>> {
    let cur = start;
    for (let attempt = 1; ; attempt++) {
      const doc = build(cur?.value ?? null, attempt > 1);
      if (!doc) return cur ?? { value: parse(null), etag: undefined };
      try {
        const saved = await write(what, collection, doc, cur?.etag);
        // The server returns the new etag. If it ever does not, read it back rather than guess.
        const etag = saved?.__etag !== undefined ? saved.__etag : (await read(what, collection, id))?.__etag;
        return { value: parse(doc), etag, by: metaOf(doc) };
      } catch (e) {
        if (attempt >= MERGE_ATTEMPTS || !(isConflict(e) || isNotFound(e))) throw failure(what, 'saved', e);
        const fresh = await read(what, collection, id);
        cur = fresh ? { value: parse(fresh), etag: fresh.__etag, by: metaOf(fresh) } : null;
      }
    }
  }

  const exists = (id: string): boolean => profiles.has(id);

  function settingsDoc(d: CollectionDefaults, by: ProfileMeta): ExtDocument {
    return { id: SETTINGS_DOC_ID, format: 1, ...d, ...by };
  }

  function projectDoc(p: ProjectState, by: ProfileMeta, extra: Record<string, unknown> = {}): ExtDocument {
    return { format: 1, ...p, ...by, ...extra, id: p.id };
  }

  // Only while its profile is still the collection default: otherwise other projects of the process would move to it.
  function withAdopted(d: CollectionDefaults, has = exists): CollectionDefaults {
    const a = adoptedDefault;
    const cur = a ? d.process_defaults[a.template] : undefined;
    if (!a || d.default_profile_id !== a.id || (cur && has(cur))) return d;
    return { ...d, process_defaults: { ...d.process_defaults, [a.template]: a.id } };
  }

  const effective = (): CollectionDefaults => withAdopted(defaults.value);

  async function writeDefaults(build: (d: CollectionDefaults) => CollectionDefaults | null, by: ProfileMeta) {
    defaults = await merge(
      'The collection profile settings',
      SETTINGS_COLLECTION,
      SETTINGS_DOC_ID,
      defaults,
      defaultsOf,
      (cur, reread) => {
        const base = cur ?? defaultsOf(null);
        // After a conflict, a profile this page has not read counts as saved, so a default naming it stays.
        const adopted = withAdopted(base, reread ? () => true : exists);
        const next = build(adopted) ?? (adopted === base ? null : adopted);
        return next ? settingsDoc(next, by) : null;
      },
    );
    adoptedDefault = null;
  }

  function hostState(projs = projects): ProjectState {
    const p = projs.get(host.id)?.value;
    return {
      id: host.id,
      name: host.name,
      profile_id: p?.profile_id ?? null,
      previous_profile_id: p?.previous_profile_id ?? null,
      process_template_id: hostProcess || (p?.process_template_id ?? ''),
      overlay: p?.overlay ?? fallback?.overlay ?? EMPTY_OVERLAY,
      team_units: p?.team_units ?? {},
      ...(p?.ask_profile && { ask_profile: true }),
      ...(p?.shown_types && { shown_types: p.shown_types }),
    };
  }

  // Exclude the host project while it still uses a legacy profile rather than a shared one.
  function allProjects(projs = projects): ProjectState[] {
    const others = [...projs.values()].map((e) => e.value).filter((p) => p.id !== host.id);
    return fallback ? others : [...others, hostState(projs)];
  }

  async function writeProject(build: (cur: ProjectState | null) => ProjectState | null, by: ProfileMeta, extra = {}) {
    const entry = await merge(
      'The project profile settings',
      PROJECTS_COLLECTION,
      host.id,
      projects.get(host.id) ?? null,
      (d) => (d ? projectOf(d) : hostState()),
      (cur) => {
        const next = build(cur);
        return next ? projectDoc(tidyShown(next), by, extra) : null;
      },
    );
    projects.set(host.id, entry);
  }

  function profileEntry(d: ExtDocument, id: string): Entry<SavedProfile> | null {
    const read = readProfile(d.profile);
    if (!read) return null;
    const profile = { ...read.profile, id };
    const before = obj(d.previous);
    const old = before.profile ? readProfile(before.profile) : null;
    const previous = old && { profile: { ...old.profile, id }, ...metaOf(before) };
    return { value: { profile, meta: metaOf(d), stored: profile, previous }, etag: d.__etag };
  }

  // The previous version is stored in the same document, so one write updates both. Version 0.8.0 reads only
  // `profile`, and drops `previous` when it saves.
  const profileDoc = ({ profile, meta, previous }: Omit<SavedProfile, 'stored'>): ExtDocument => ({
    id: profile.id,
    format: 2,
    profile,
    ...meta,
    ...(previous && { previous }),
  });

  async function replaceProfile(id: string, value: SavedProfile, etag: ExtDocument['__etag']): Promise<void> {
    const saved = await write('The shared profile', PROFILES_COLLECTION, profileDoc(value), etag);
    const next =
      saved?.__etag !== undefined ? saved.__etag : (await read('The shared profile', PROFILES_COLLECTION, id))?.__etag;
    profiles.set(id, { value, etag: next });
  }

  async function createProfile(
    profile: Profile,
    meta: ProfileMeta,
    taken: Set<string>,
    before: Version | null = null,
  ): Promise<Profile> {
    let p = { ...profile, id: newProfileId(profile.name, taken) };
    for (let attempt = 1; ; attempt++) {
      const previous = before && { ...before, profile: { ...before.profile, id: p.id } };
      try {
        const saved = await write(
          'The shared profile',
          PROFILES_COLLECTION,
          profileDoc({ profile: p, meta, previous }),
          undefined,
        );
        profiles.set(p.id, { value: { profile: p, meta, stored: p, previous }, etag: saved?.__etag });
        unfinished = p.id;
        return p;
      } catch (e) {
        if (attempt >= MERGE_ATTEMPTS || !isConflict(e)) throw e;
        taken.add(p.id);
        p = { ...p, id: newProfileId(p.name, taken) };
      }
    }
  }

  const projectsOf = (docs: ExtDocument[]) =>
    new Map(
      docs
        .filter((d) => typeof d.id === 'string' && d.id)
        .map((d) => [d.id, { value: projectOf(d), etag: d.__etag, by: metaOf(d) }] as const),
    );

  async function fetchAll() {
    const what = 'The shared profiles';
    const [profileDocs, settings, projectDocs] = await Promise.all([
      list(what, PROFILES_COLLECTION),
      read(what, SETTINGS_COLLECTION, SETTINGS_DOC_ID),
      list(what, PROJECTS_COLLECTION),
    ]);
    const unreadable: string[] = [];
    const found = new Map<string, Entry<SavedProfile>>();
    for (const d of profileDocs) {
      const entry = isValidProfileId(d.id) ? profileEntry(d, d.id) : null;
      if (entry) found.set(d.id, entry);
      else
        unreadable.push(
          `Shared profile "${redact(String(d.id)).slice(0, MAX_DOC_ID)}" could not be read and was skipped.`,
        );
    }
    return {
      profiles: found,
      defaults: { value: defaultsOf(settings), etag: settings?.__etag, by: metaOf(settings) },
      projects: projectsOf(projectDocs),
      unreadable,
    };
  }

  async function readAll(): Promise<string[]> {
    const all = await fetchAll();
    profiles = all.profiles;
    defaults = all.defaults;
    projects = all.projects;
    return all.unreadable;
  }

  // Replaces fallback and warnings only after all reads succeed so a failed reload preserves them.
  async function load(): Promise<void> {
    loaded = false;
    const [unreadable, process] = await Promise.all([readAll(), processOf()]);
    const notes = unreadable;
    let legacyInUse: StoredProfile | null = null;
    hostProcess = process.trim().toLowerCase();

    const mine = projects.get(host.id);
    if (!mine) {
      const legacy = await read('The shared profile for this project', LEGACY_COLLECTION, legacyId);
      const old = legacy ? readProfile(legacy.profile) : null;
      if (legacy && old) {
        // Legacy profiles stay untouched until the user saves, which migrates them.
        const overlay = old.overlay ?? overlayOf(legacy.overlay);
        legacyInUse = { profile: { ...old.profile, id: '' }, overlay, meta: metaOf(legacy) };
      } else {
        if (legacy) {
          notes.push(
            'The previous profile for this project could not be read. Open Profile to detect or load a new one, then save it.',
          );
        }
        // So that other projects count this one. Best effort: the page works without it.
        if (!readOnly)
          await writeProject((cur) => (cur ? null : legacy ? hostState() : newProject()), stamp()).catch(
            () => undefined,
          );
      }
    } else if (!readOnly && hostProcess && mine.value.process_template_id !== hostProcess) {
      await writeProject((cur) => (cur ? onNewProcess(cur) : null), stamp()).catch(() => undefined);
    }
    fallback = legacyInUse;
    warnings = notes;
    adoptedDefault = null;
    if (!fallback) adoptPinned();
    loaded = true;
  }

  // Asked only when there is a choice now: a project that gets one later is not new.
  function asks(project: ProjectState): boolean {
    const others = [...projects.values()].map((e) => e.value).filter((p) => p.id !== host.id);
    return asksProfile(defaults.value, [...others, project], project, exists);
  }

  function newProject(): ProjectState {
    const project = hostState();
    return asks(project) ? { ...project, ask_profile: true } : project;
  }

  function onNewProcess(cur: ProjectState): ProjectState {
    const project = { ...cur, process_template_id: hostProcess };
    return asks(project) ? project : answered(project);
  }

  // The answer "the process profile". If somebody else gave the same one, there is nothing left to do.
  // `seen`: the pin that the page showed. Another part of the same save can have read a newer one.
  async function answer(seen: string | null): Promise<void> {
    if (!loaded) await load();
    const taken = () => hostState().profile_id !== seen;
    await writeProject((cur) => (cur?.ask_profile && cur.profile_id === seen ? answered(cur) : null), stamp());
    if (taken()) throw await overtaken('project');
  }

  // Adopt the learnt process in memory only; written on the next save, never during load.
  function adoptPinned(): void {
    const project = hostState();
    const id = project.profile_id;
    const entry = id ? profiles.get(id) : undefined;
    if (!id || !entry) return;
    const { processDefaults, adopted } = adoptProfiles(defaults.value, [project], [entry.value.profile], [], exists);
    const profile = adopted.find((a) => a.id === id);
    if (!profile) return;
    profiles.set(id, { ...entry, value: { ...entry.value, profile } });
    const template = profile.process_template_id;
    if (processDefaults[template] !== defaults.value.process_defaults[template]) adoptedDefault = { template, id };
  }

  // Updates only the in-memory profile (persisted on the next save), and ignores stale references if it was replaced.
  function showFilled(from: Profile, filled: Profile): boolean {
    const entry = profiles.get(from.id);
    if (entry?.value.profile !== from) return false;
    profiles.set(from.id, { ...entry, value: { ...entry.value, profile: { ...filled, id: from.id } } });
    return true;
  }

  function checkUnused(
    id: string,
    d: CollectionDefaults,
    projs: Map<string, Entry<ProjectState>>,
    has: (id: string) => boolean,
  ): void {
    checkDelete(d, allProjects(projs), id, has);
  }

  // Re-read remote state without replacing local etags so other unsaved edits still conflict-check.
  async function remove(id: string): Promise<void> {
    if (!isValidProfileId(id)) throw appError('invalid_input', 'The profile ID is not valid.');
    writable('The shared profile');
    checkUnused(id, effective(), projects, exists);
    const now = await fetchAll();
    const entry = now.profiles.get(id);
    if (!entry) {
      profiles.delete(id);
      return;
    }
    checkUnused(id, now.defaults.value, now.projects, (x) => now.profiles.has(x));
    try {
      await op('The shared profile', 'deleted', (m) => m.deleteDocument(PROFILES_COLLECTION, id));
    } catch (e) {
      if (!isNotFound(e)) throw failure('The shared profile', 'deleted', e);
    }
    profiles.delete(id);
    await restoreIfUsed(id, entry.value);
  }

  async function usedNow(id: string): Promise<boolean> {
    const what = 'The shared profiles';
    const [settings, projectDocs] = await Promise.all([
      read(what, SETTINGS_COLLECTION, SETTINGS_DOC_ID),
      list(what, PROJECTS_COLLECTION),
    ]);
    return isInUse(defaultsOf(settings), allProjects(projectsOf(projectDocs)), id, (x) => x !== id && exists(x));
  }

  async function restoreIfUsed(id: string, value: SavedProfile): Promise<void> {
    let used: boolean;
    try {
      used = await usedNow(id);
    } catch {
      // Best effort: the delete was checked just before.
      return;
    }
    if (!used) return;
    const lead = 'Someone started using this profile while it was being deleted';
    try {
      const saved = await write('The shared profile', PROFILES_COLLECTION, profileDoc(value), undefined);
      profiles.set(id, { value, etag: saved?.__etag });
    } catch (e) {
      throw storageError(`${lead}, and it could not be restored. ${failure('It', 'saved', e).message}`);
    }
    throw storageError(`${lead}, so it was restored.`);
  }

  async function refused(p: Profile): Promise<AppError> {
    const doc = await read('The shared profile', PROFILES_COLLECTION, p.id);
    const meta = metaOf(doc);
    if (doc) {
      const shown = profiles.get(p.id)?.value;
      const theirs = profileEntry(doc, p.id)?.value ?? shown ?? { stored: p, previous: null };
      profiles.set(p.id, { value: { ...theirs, profile: shown?.profile ?? theirs.stored, meta }, etag: doc.__etag });
    }
    return conflictError(
      meta,
      'saved the shared profile',
      'Save again to overwrite their version, or close and open Profile to see their version.',
    );
  }

  // Someone else saved a profile for this process or project in the meantime. Theirs stays; saving again replaces it.
  // The new profile of this page stays in the list: deleting it could hit someone who uses it by now.
  async function overtaken(
    what: 'process' | 'project',
    did = `changed the profile of this ${what}`,
  ): Promise<AppError> {
    await load().catch(() => undefined);
    const by = what === 'process' ? defaults.by : projects.get(host.id)?.by;
    return conflictError(
      // This page can have written the document last, with another part of the same save.
      by && by.saved_by !== stamp().saved_by ? by : null,
      did,
      'Save again to use your version, or close and open Profile to see theirs.',
    );
  }

  // Extension data has no transaction over documents. So a save first reads what others changed, and
  // after it replaced a profile, it reads again who uses it: a change made before the write shows then.
  // `process`: the one that the page knows.
  async function save(profile: Profile, scope: SaveScope, overlay: ProjectOverlay | null, process = ''): Promise<void> {
    if (!loaded) await load();
    const meta = stamp();
    const legacyOverlay = fallback?.overlay;
    const pin = hostState().profile_id;
    const pointer = processProfile(effective(), hostState());
    const now = await fetchAll();
    const has = (id: string) => now.profiles.has(id);
    const template = (projs: typeof projects) => projs.get(host.id)?.value.process_template_id;
    // Another page can have found the move and saved it.
    const found = template(now.projects) === template(projects) ? hostProcess : template(now.projects);
    if (process && found && found !== process) throw movedError(host.name);
    const project = hostState(now.projects);
    const seen = withAdopted(now.defaults.value, has);
    const all = allProjects(now.projects);
    // An answer that got lost: what a former try of this page wrote is no change by someone else.
    const moved = (id: string | null, from: string | null) => id !== from && (id === null || id !== unfinished);
    // A save for the process is no answer for this project.
    const shown = { profile_id: pin, ask_profile: scope === 'project' && hostState().ask_profile };
    if (chosenElsewhere(project, shown)) throw await overtaken('project');
    if (scope === 'process' && moved(processProfile(seen, project), pointer)) throw await overtaken('process');

    const plan = planSave(seen, all, project, scope, has);
    if (plan.target === null && unfinished && has(unfinished) && !isInUse(seen, all, unfinished, has))
      plan.target = unfinished;
    if (plan.target !== null && !exists(plan.target)) throw await overtaken(scope === 'process' ? scope : 'project');
    const known = plan.target === null ? undefined : profiles.get(plan.target);
    // A project keeps its own profile when it moves: a review for the new process names that one.
    const current = project.process_template_id;
    const reviewed = scope === 'project' && current !== '' && profile.process_template_id === current;
    let p: Profile = {
      ...profile,
      id: plan.target ?? '',
      // A draft (detected, preset or imported) can name another process, or none.
      process_template_id:
        (!plan.pin && !reviewed && known?.value.profile.process_template_id) ||
        project.process_template_id ||
        profile.process_template_id,
      declined_fields: tidyDeclined(profile.declined_fields, profile.fields),
    };
    // As the other pages read it back (`readProfile`): the same JSON, so the same cache keys.
    p = { ...(readProfile(p)?.profile ?? p), id: p.id };
    // A pin or a default can name a deleted profile: a new one with that id would move its projects.
    const named = [now.defaults.value.default_profile_id, ...Object.values(now.defaults.value.process_defaults)];
    const pins = all.flatMap((x) => [x.profile_id, x.previous_profile_id]);
    const taken = new Set([
      ...profiles.keys(),
      ...now.profiles.keys(),
      ...[...named, ...pins].filter((id) => id !== null),
    ]);
    const free = (id: string) => id === processProfile(seen, project) || !isInUse(seen, all, id, has);
    const twin =
      fallback && !known
        ? [...profiles.values()].find((e) => sameProfile(e.value.profile, p) && free(e.value.profile.id))
        : undefined;
    try {
      if (twin) p = twin.value.profile;
      else if (!known) p = await createProfile(p, meta, taken);
      else if (await replaceForAll(known, p, meta, scope, plan, project)) {
        const { stored, meta: by } = known.value;
        p = await createProfile(p, meta, taken, p.id === unfinished ? null : { profile: stored, ...by });
        plan.pin ||= !plan.point;
      }
    } catch (e) {
      if (isConflict(e)) throw await refused(p);
      throw isAppError(e) ? e : failure('The shared profile', 'saved', e);
    }
    const id = p.id;
    await writeDefaults((d) => {
      const mine = plan.point && !moved(processProfile(d, project), processProfile(seen, project));
      return mine ? withProcessProfile(d, project, id) : null;
    }, meta);
    if (scope === 'process' && processProfile(defaults.value, project) !== id) throw await overtaken('process');
    if (plan.pin || overlay || !projects.get(host.id)?.etag) {
      await writeProject((cur) => {
        const base = cur ?? { ...hostState(), overlay: legacyOverlay ?? hostState().overlay };
        if (plan.pin && chosenElsewhere(base, shown)) return null;
        return {
          ...(plan.pin ? answered(base) : base),
          name: host.name,
          process_template_id: hostProcess || base.process_template_id,
          ...(plan.pin && { profile_id: id, previous_profile_id: null }),
          overlay: overlay ?? base.overlay,
        };
      }, meta);
      if (plan.pin && hostState().profile_id !== id) throw await overtaken('project');
    }
    fallback = null;
    unfinished = null;
  }

  // True: others use the profile by now, or it is gone. It has its content back, and the save needs another one.
  async function replaceForAll(
    { value: old }: Entry<SavedProfile>,
    p: Profile,
    meta: ProfileMeta,
    scope: SaveScope,
    plan: SavePlan,
    project: ProjectState,
  ): Promise<boolean> {
    const { id } = p;
    const kept = sameProfile(old.stored, p) || id === unfinished;
    const previous = kept ? old.previous : { profile: old.stored, ...old.meta };
    const mine = scope === 'project' || plan.point;
    const value = { profile: p, meta, stored: p, previous };
    try {
      await replaceProfile(id, value, profiles.get(id)?.etag);
    } catch (e) {
      if (isConflict(e)) throw e;
      if (!isNotFound(e)) {
        // The answer can be lost although the server has the new content: then the check below is still due.
        const there = await fetchAll().then(
          (all) => all.profiles.get(id),
          () => undefined,
        );
        if (!there || there.etag === profiles.get(id)?.etag || !sameProfile(there.value.stored, p)) throw e;
        profiles.set(id, { value, etag: there.etag });
      } else {
        if (mine) return true;
        // Deleted since it was read: there is no newer version to keep, so create it again.
        await replaceProfile(id, value, undefined);
      }
    }
    const undo = async () => {
      const etag = profiles.get(id)?.etag;
      await replaceProfile(id, { ...old, profile: old.stored }, etag).catch((e: unknown) => {
        // Someone saved or deleted it since: that stays.
        if (!isConflict(e) && !isNotFound(e))
          throw storageError(
            'Another project uses this profile by now, and its previous version could not be restored: it has your changes. Save again.',
          );
      });
    };
    let now;
    try {
      now = await fetchAll();
    } catch (e) {
      await undo();
      throw e;
    }
    const has = (x: string) => now.profiles.has(x);
    const after = hostState(now.projects);
    const others = allProjects(now.projects).filter((x) => x.id !== host.id);
    if (mine) {
      if (usedElsewhere(now.defaults.value, others, project, id)) {
        await undo();
        return true;
      }
    } else if (scope === 'process' && processProfile(withAdopted(now.defaults.value, has), project) !== id) {
      await undo();
      throw await overtaken('process');
    }
    if (!plan.pin && scope !== 'process' && after.profile_id !== project.profile_id) {
      await undo();
      throw await overtaken('project');
    }
    return false;
  }

  // The page can still list a profile that is deleted by now, and a pin to its id would take the next profile with that id.
  async function mustExist(id: string): Promise<void> {
    if (!exists(id) || !(await read('The shared profile', PROFILES_COLLECTION, id)))
      throw appError('invalid_input', 'That profile does not exist.');
  }

  // Somebody else changed the pin, or answered the question that the page showed. A pin to `unfinished` is what a
  // former try of this page wrote.
  function chosenElsewhere(now: ProjectState, shown: ShownChoice): boolean {
    if (now.profile_id && now.profile_id === unfinished) return false;
    return now.profile_id !== shown.profile_id || (!!shown.ask_profile && !now.ask_profile);
  }

  // Null: back to the profile of the process. The project's own one stays saved, and the project names it.
  // `shown`: the choice that the page showed when the person changed it.
  async function pin(next: string | null, shown: ShownChoice): Promise<void> {
    if (!loaded) await load();
    if (next !== null) await mustExist(next);
    const project = hostState();
    if (chosenElsewhere(project, shown)) throw await overtaken('project');
    const previous_profile_id = previousPin(effective(), allProjects(), project, next, exists);
    await writeProject((cur) => {
      const base = cur ?? project;
      return chosenElsewhere(base, shown) ? null : { ...answered(base), profile_id: next, previous_profile_id };
    }, stamp());
    if (hostState().profile_id !== next) throw await overtaken('project');
    fallback = null;
  }

  async function saveDefaults(next: CollectionDefaults, seen: CollectionDefaults = effective()): Promise<void> {
    const changedDefault = (next.default_profile_id ?? null) !== seen.default_profile_id;
    const keys = new Set([...Object.keys(seen.process_defaults), ...Object.keys(next.process_defaults)]);
    const changed = [...keys].filter((k) => seen.process_defaults[k] !== next.process_defaults[k]);
    if (!changedDefault && changed.length === 0) return;
    if (!loaded) await load();
    const named = [changedDefault ? next.default_profile_id : null, ...changed.map((k) => next.process_defaults[k])];
    for (const id of named) if (id) await mustExist(id);
    await writeDefaults((d) => {
      const pd = Object.entries(d.process_defaults).filter(([k]) => !changed.includes(k));
      for (const k of changed) {
        const v = next.process_defaults[k];
        if (v) pd.push([k.trim().toLowerCase(), v]);
      }
      return {
        default_profile_id: changedDefault ? (next.default_profile_id ?? null) : d.default_profile_id,
        process_defaults: Object.fromEntries(pd),
      };
    }, stamp());
  }

  // Writes only the document of this project. `before`: the settings this page had read when the save began.
  async function saveOverlay(next: ProjectOverlay, before: ProjectOverlay): Promise<void> {
    if (!loaded) await load();
    if (fallback) throw onOldProfile('Project settings', 'the project settings');
    const seen = canonical(before);
    if (canonical(hostState().overlay) === canonical(next)) return;
    let changed = false;
    await writeProject((cur) => {
      const base = cur ?? hostState();
      changed = canonical(base.overlay) !== seen;
      return changed ? null : { ...base, overlay: next };
    }, stamp());
    if (changed) throw await overtaken('project', 'changed the settings of this project');
  }

  // Types of a level that the team hides and this project shows.
  async function addShownTypes(types: string[]): Promise<void> {
    if (!loaded) await load();
    if (fallback) throw onOldProfile('Answer', 'the answer');
    await writeProject((cur) => {
      const base = cur ?? hostState();
      return { ...base, shown_types: [...new Set([...(base.shown_types ?? []), ...types])] };
    }, stamp());
  }

  const onOldProfile = (what: string, again: string) =>
    storageError(
      `${what} not saved: this project still uses a profile from before shared profiles. Open Profile and save once to move it to shared profiles, then save ${again} again.`,
    );

  async function saveTeamUnits(next: TeamUnits): Promise<void> {
    const seen = hostState().team_units;
    const teams = [...new Set([...Object.keys(seen), ...Object.keys(next)])].filter((t) => seen[t] !== next[t]);
    if (teams.length === 0) return;
    if (!loaded) await load();
    if (fallback) throw onOldProfile('Unit', 'the unit');
    await writeProject((cur) => {
      const base = cur ?? hostState();
      const team_units = teams.reduce((all, t) => withTeamUnit(all, t, next[t] ?? null), base.team_units);
      return { ...base, team_units };
    }, stamp());
  }

  function view(): ProfileView {
    const project = hostState();
    const shown = effective();
    const resolved = fallback ? null : resolveProfile(shown, project, exists);
    const entry = resolved ? profiles.get(resolved.profileId) : undefined;
    const stored: StoredProfile | null = fallback
      ? fallback
      : entry
        ? { profile: entry.value.profile, overlay: project.overlay, meta: entry.value.meta }
        : null;
    const all = allProjects();
    const known = fallback ? [...all, project] : all;
    const summaries: ProfileSummary[] = [...profiles.values()]
      .map(({ value: { profile, meta, stored, previous } }) => ({
        id: profile.id,
        name: profile.name,
        process_template_id: profile.process_template_id,
        projects: all.filter((p) => resolveProfile(shown, p, exists)?.profileId === profile.id).map((p) => p.id),
        current: { profile: stored, ...meta },
        ...(previous && { previous }),
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return {
      stored,
      source: fallback ? 'pinned' : (resolved?.source ?? null),
      role: fallback ? 'own' : profileRole(shown, all, project, exists),
      processProjects: processReach(shown, known, project, exists),
      processExceptions: processExceptions(shown, known, project, exists),
      projectNames: Object.fromEntries(known.filter((p) => p.name).map((p) => [p.id, p.name])),
      projectHiddenTypes: Object.fromEntries(
        known.filter((p) => p.overlay.hidden_types.length > 0).map((p) => [p.id, p.overlay.hidden_types]),
      ),
      project,
      defaults: shown,
      summaries,
      warnings,
    };
  }

  return {
    load,
    save,
    saveDefaults,
    saveOverlay,
    addShownTypes,
    saveTeamUnits,
    pin,
    answer,
    remove,
    showFilled,
    view,
    meta: (): ProfileMeta | null => view().stored?.meta ?? null,
    current: (): StoredProfile | null => view().stored,
  };
}

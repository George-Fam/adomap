import { appError, isAppError } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { Profile } from '../api/generated/Profile';
import type { ProfileSource } from '../api/generated/ProfileSource';
import type { ProfileSummary } from '../api/generated/ProfileSummary';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import { adoptProfiles, checkDelete, fillDefaults, isInUse, prepareSave, resolveProfile } from '../domain/profileRules';
import { str, strings, tidyDeclined, upgradeProfile } from '../domain/profileUpgrade';
import { EMPTY_OVERLAY } from '../domain/settings';
import { sharedProfile } from './bridge';
import { redact, withTimeout } from './safety';
import { SERVICE, type ExtDocument, type ExtSdk, type IExtensionDataManager, type IExtensionDataService } from './sdk';

/*
 * Layout in extension data, all at the default (collection) scope, so every user of the
 * collection reads and writes the same documents:
 *
 * - `PROFILES_COLLECTION`: one document per process profile, its id the profile id.
 * - `SETTINGS_COLLECTION` / `SETTINGS_DOC_ID`: the collection default and the default profile
 *   of each process template, as `Settings::default_profile_id` and `process_defaults`.
 * - `PROJECTS_COLLECTION`: one document per project, its id the project GUID: the profile
 *   pinned on it (or none), its process template id as last learnt, and its overlay.
 *
 * A project resolves its profile as on the desktop: pinned, else its process's default, else
 * the collection default. That rule, and the rules of a save, of a learnt process and of a
 * delete, are the core's (`domain::profile_rules`), mirrored in `src/domain/profileRules.ts`.
 *
 * Before #83 each project had one document in `LEGACY_COLLECTION` holding its profile and
 * overlay. On a project's first load in the new layout, that document is moved (`migrate`);
 * the old document is kept as it was, never written or deleted.
 */
export const LEGACY_COLLECTION = 'adomap-profiles';
export const PROFILES_COLLECTION = 'adomap-process-profiles';
export const PROJECTS_COLLECTION = 'adomap-projects';
export const SETTINGS_COLLECTION = 'adomap-settings';
export const SETTINGS_DOC_ID = 'collection';
/** Document ids are limited to 50 characters. */
const MAX_DOC_ID = 50;
/** Profile ids made here: a stem of at most this many characters, then `-2`, `-3`, ... */
const MAX_ID_STEM = 40;
const LEGACY_PREFIX = 'profile-';
/** A hung extension data service must not leave the page pending forever. */
export const DATA_TIMEOUT_MS = 15_000;
/** Writes of a merged document (settings, project) retried after a concurrent change. */
const MERGE_ATTEMPTS = 3;
/** Longest author name shown in a message, as `savedLine` in the profile view. */
const MAX_SAVED_BY = 100;
/** No collection default and no process default. */
const NO_DEFAULTS: CollectionDefaults = { default_profile_id: null, process_defaults: {} };

/** Who saved the shared profile last, and when (Unix seconds). Shown by the profile editor. */
export interface ProfileMeta {
  saved_by: string;
  saved_at: number;
}

export interface StoredProfile {
  profile: Profile;
  overlay: ProjectOverlay;
  meta: ProfileMeta | null;
}

/** The collection default and the process defaults. */
export interface CollectionDefaults {
  default_profile_id: string | null;
  process_defaults: Record<string, string>;
}

/** A project as its document holds it. */
interface ProjectState {
  id: string;
  name: string;
  profile_id: string | null;
  process_template_id: string;
  overlay: ProjectOverlay;
}

/** What the page shows for the host project. */
export interface ProfileView {
  stored: StoredProfile | null;
  source: ProfileSource | null;
  /** The host project, with its process template id as known now. */
  project: ProjectState;
  defaults: CollectionDefaults;
  summaries: ProfileSummary[];
  warnings: string[];
}

export interface HostProject {
  id: string;
  name: string;
}

/** The legacy document id of a project. Extension data has no project scope. */
export function profileDocumentId(projectId: string): string {
  const id = `${LEGACY_PREFIX}${projectId}`;
  if (!projectId || id.length > MAX_DOC_ID) {
    throw storageError('The project id does not fit an extension data document id.');
  }
  return id;
}

/** Ids as the desktop makes them (`is_valid_id`), short enough for a document id. */
export function isValidProfileId(id: string): boolean {
  return /^[a-z0-9-]+$/.test(id) && id.length <= MAX_DOC_ID;
}

/**
 * A new profile id from its name, not in `taken`: as `new_profile_id` in the core (lowercase
 * ASCII letters and digits joined by `-`, then `-2`, `-3`, ...), with a shorter stem so it fits
 * a document id.
 */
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

/** Status, server exception type and redacted message of an extension data failure. */
function describe(e: unknown): { status?: number; typeKey: string; message: string } {
  if (typeof e !== 'object' || e === null) return { typeKey: '', message: redact(String(e)) };
  const o = e as { status?: unknown; message?: unknown; serverError?: { typeKey?: unknown } };
  return {
    status: typeof o.status === 'number' ? o.status : undefined,
    typeKey: typeof o.serverError?.typeKey === 'string' ? o.serverError.typeKey : '',
    message: typeof o.message === 'string' ? redact(o.message) : '',
  };
}

/** A failure for display: a fixed sentence, the HTTP status, and the redacted server message. */
function failure(what: string, action: string, e: unknown): AppError {
  // Our own errors (timeout, conflict): already a fixed sentence.
  if (isAppError(e) && e.code === 'storage') return storageError(redact(e.message));
  const d = describe(e);
  const status = d.status !== undefined ? ` (HTTP ${d.status})` : '';
  return storageError(`${what} could not be ${action}${status}${d.message ? `: ${d.message}` : '.'}`);
}

function isNotFound(e: unknown): boolean {
  const d = describe(e);
  return d.status === 404 || /DoesNotExist/i.test(d.typeKey);
}

/**
 * A collection with no documents: the server says the collection or document does not exist
 * (the typeKeys seen on Azure DevOps Server), or a 404 with no typeKey. Anything else is an error.
 */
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

/**
 * The stored profile and overlay in the current shape: a format-1 profile's WIQL filter becomes
 * the overlay (`upgradeProfile`).
 */
function upgrade(profile: Profile, overlay: unknown): { profile: Profile; overlay: ProjectOverlay } {
  const { profile: current, wiqlFilter } = upgradeProfile(profile);
  return {
    profile: current,
    overlay: wiqlFilter === null ? overlayOf(overlay) : { ...EMPTY_OVERLAY, wiql_filter: wiqlFilter },
  };
}

function metaOf(doc: ExtDocument | null): ProfileMeta | null {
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
    process_template_id: str(doc.process_template_id).trim().toLowerCase(),
    overlay: overlayOf(doc.overlay),
  };
}

/** JSON with sorted keys, to compare two profiles whatever their key order. */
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

function conflictError(meta: ProfileMeta | null): AppError {
  const name = meta ? redact(meta.saved_by) : '';
  const shown = name.length > MAX_SAVED_BY ? `${name.slice(0, MAX_SAVED_BY)}…` : name;
  const who = meta
    ? `${shown} saved the shared profile on ${new Date(meta.saved_at * 1000).toLocaleString()}`
    : 'Someone else saved the shared profile';
  return storageError(
    `${who} after you opened it, so yours was not saved. ` +
      'Save again to overwrite their version, or reload the hub to see theirs.',
  );
}

interface Entry<T> {
  value: T;
  etag: ExtDocument['__etag'];
}

/**
 * Process profiles shared across the projects of the collection, in extension data (see the
 * layout above). Any Reader may overwrite a profile (maintainer decision, #27). A profile save
 * from a stale copy is refused by the server's etag check; the newer document's etag and author
 * are then read and the user is told, and saving again is a deliberate overwrite. The
 * collection defaults and a project's document are merged instead: re-read, the change applied
 * again, written again.
 *
 * Loading writes only to set up the host project: its first load moves its legacy document,
 * or creates its project document so other projects count it; a changed process template id is
 * recorded. Those writes are best effort, except that a failed move keeps the legacy profile in
 * use, with a warning.
 *
 * The data manager is created per operation with a fresh token, so no token outlives a call.
 * `processOf` gives the host project's process template id ('' when unknown); it must not reject.
 * `stamp` gives who saves now and when, written next to each document.
 *
 * `readOnly` (the dashboard widgets): the documents are only read. A load sets nothing up: a
 * legacy document not moved yet is used as it is, a project without its document resolves through
 * the defaults, a pinned profile is not adopted; and every write or delete is refused.
 */
export function createProfileStore(
  sdk: ExtSdk,
  extensionId: string,
  host: HostProject,
  processOf: () => Promise<string>,
  stamp: () => ProfileMeta,
  readOnly = false,
) {
  const legacyId = profileDocumentId(host.id);
  if (host.id.length > MAX_DOC_ID) throw storageError('The project id does not fit an extension data document id.');

  let profiles = new Map<string, Entry<{ profile: Profile; meta: ProfileMeta | null }>>();
  let defaults: Entry<CollectionDefaults> = { value: defaultsOf(null), etag: undefined };
  let projects = new Map<string, Entry<ProjectState>>();
  /** The host project's process template id from `processOf`, else as its document says. */
  let hostProcess = '';
  /** The legacy profile, used while it could not be moved. Its id is empty: a save makes it new. */
  let fallback: StoredProfile | null = null;
  let warnings: string[] = [];
  /** False until a load succeeded: a save must not write over documents never seen. */
  let loaded = false;

  function op<T>(what: string, action: string, fn: (m: IExtensionDataManager) => Promise<T>): Promise<T> {
    const run = async () => {
      const service = await sdk.getService<IExtensionDataService>(SERVICE.extensionData);
      return fn(await service.getExtensionDataManager(extensionId, await sdk.getAccessToken()));
    };
    return withTimeout(run(), DATA_TIMEOUT_MS, () =>
      storageError(`${what} could not be ${action}: Azure DevOps did not answer in time.`),
    );
  }

  /** The document, or null if there is none. */
  async function read(what: string, collection: string, id: string): Promise<ExtDocument | null> {
    try {
      return await op(what, 'loaded', (m) => m.getDocument(collection, id));
    } catch (e) {
      if (isNotFound(e)) return null;
      throw failure(what, 'loaded', e);
    }
  }

  /** Every document of a collection; none if the collection does not exist. */
  async function list(what: string, collection: string): Promise<ExtDocument[]> {
    try {
      const docs = await op(what, 'loaded', (m) => m.getDocuments(collection));
      return Array.isArray(docs) ? docs : [];
    } catch (e) {
      if (isNoDocuments(e)) return [];
      throw failure(what, 'loaded', e);
    }
  }

  /** Refuses any write or delete of a read-only store. */
  function writable(what: string): void {
    if (readOnly) throw storageError(`${what} is read-only here: open Boards → adomap to change it.`);
  }

  /** Creates the document if `etag` is undefined, else updates it. */
  function write(what: string, collection: string, doc: ExtDocument, etag: ExtDocument['__etag']) {
    writable(what);
    return op(what, 'saved', (m) =>
      etag === undefined ? m.createDocument(collection, doc) : m.updateDocument(collection, { ...doc, __etag: etag }),
    );
  }

  /**
   * Writes a merged document: `build` makes it from the current state (null if there is no
   * document), or returns null to keep the document as it is. After a concurrent change the
   * document is read again and `build` runs again, told so (`reread`): the document may then
   * name profiles made since this page read them. Returns the new state and etag.
   */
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
        return { value: parse(doc), etag };
      } catch (e) {
        if (attempt >= MERGE_ATTEMPTS || !(isConflict(e) || isNotFound(e))) throw failure(what, 'saved', e);
        const fresh = await read(what, collection, id);
        cur = fresh ? { value: parse(fresh), etag: fresh.__etag } : null;
      }
    }
  }

  const exists = (id: string): boolean => profiles.has(id);

  /**
   * Which profiles count as saved, for the rules. After a re-read (`reread`) the defaults may
   * name a profile made since this page read the profiles: one it cannot verify counts as saved,
   * so it is not overwritten.
   */
  const saved =
    (reread = false) =>
    (id: string): boolean =>
      reread || exists(id);

  /** Sets the process default and the collection default if they name no saved profile. */
  const fill = (d: CollectionDefaults, profileId: string, template: string, reread: boolean) =>
    fillDefaults(d, profileId, template, saved(reread));

  function settingsDoc(d: CollectionDefaults, by: ProfileMeta): ExtDocument {
    return { id: SETTINGS_DOC_ID, format: 1, ...d, ...by };
  }

  function projectDoc(p: ProjectState, by: ProfileMeta, extra: Record<string, unknown> = {}): ExtDocument {
    return { format: 1, ...p, ...by, ...extra, id: p.id };
  }

  async function writeDefaults(
    build: (d: CollectionDefaults, reread: boolean) => CollectionDefaults | null,
    by: ProfileMeta,
  ) {
    defaults = await merge(
      'The collection profile settings',
      SETTINGS_COLLECTION,
      SETTINGS_DOC_ID,
      defaults,
      defaultsOf,
      (cur, reread) => {
        const next = build(cur ?? defaultsOf(null), reread);
        return next ? settingsDoc(next, by) : null;
      },
    );
  }

  /** The host project in `projs`; while the legacy profile is used, its overlay. */
  function hostState(projs = projects): ProjectState {
    const p = projs.get(host.id)?.value;
    return {
      id: host.id,
      name: host.name,
      profile_id: p?.profile_id ?? null,
      process_template_id: hostProcess || (p?.process_template_id ?? ''),
      overlay: p?.overlay ?? fallback?.overlay ?? EMPTY_OVERLAY,
    };
  }

  /**
   * The known projects, the host's as `hostState`. While the legacy profile is used, the host
   * uses no shared profile: it is left out.
   */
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
        return next ? projectDoc(next, by, extra) : null;
      },
    );
    projects.set(host.id, entry);
  }

  /** A shared profile document as the page keeps it; null if it is not a profile. */
  function profileEntry(d: ExtDocument, id: string): Entry<{ profile: Profile; meta: ProfileMeta | null }> | null {
    const p = sharedProfile(d.profile);
    return p ? { value: { profile: { ...upgrade(p, null).profile, id }, meta: metaOf(d) }, etag: d.__etag } : null;
  }

  /**
   * Creates a profile document; a new id is taken if another session took this one meanwhile.
   * `reuse`: if the document that took the id holds the same profile, it is used instead (two
   * pages moving the same legacy profile at once).
   */
  async function createProfile(profile: Profile, meta: ProfileMeta, fresh: boolean, reuse = false): Promise<Profile> {
    let p = profile;
    const taken = new Set(profiles.keys());
    for (let attempt = 1; ; attempt++) {
      try {
        const saved = await write(
          'The shared profile',
          PROFILES_COLLECTION,
          { id: p.id, format: 2, profile: p, ...meta },
          undefined,
        );
        profiles.set(p.id, { value: { profile: p, meta }, etag: saved?.__etag });
        return p;
      } catch (e) {
        if (!fresh || attempt >= MERGE_ATTEMPTS || !isConflict(e)) throw e;
        if (reuse) {
          const doc = await read('The shared profile', PROFILES_COLLECTION, p.id);
          const there = doc ? profileEntry(doc, p.id) : null;
          if (there && sameProfile(there.value.profile, p)) {
            profiles.set(p.id, there);
            return there.value.profile;
          }
        }
        taken.add(p.id);
        p = { ...p, id: newProfileId(p.name, taken) };
      }
    }
  }

  /**
   * Moves the legacy document of the host project: its profile (or an identical saved one) is
   * shared, becomes its process's default and the collection default where they name none, and
   * is pinned on the project only if the project would not resolve to it anyway. The project
   * document is written last, so a move cut short runs again on the next load, and reuses the
   * profile it already wrote.
   */
  async function migrate(doc: ExtDocument, raw: Profile): Promise<void> {
    const { profile: p0, overlay } = upgrade(raw, doc.overlay);
    const meta = metaOf(doc) ?? stamp();
    const template = (p0.process_template_id || hostProcess).trim().toLowerCase();
    const candidate: Profile = { ...p0, id: '', process_template_id: template };
    let id = [...profiles].find(([, e]) => sameProfile(e.value.profile, candidate))?.[0];
    if (!id) {
      const made = await createProfile(
        { ...candidate, id: newProfileId(candidate.name, profiles.keys()) },
        meta,
        true,
        true,
      );
      id = made.id;
    }
    const profileId = id;
    await writeDefaults((d, reread) => fill(d, profileId, template, reread), stamp());
    await writeProject(
      (cur) => {
        // Another session moved it meanwhile: keep theirs.
        if (cur) return null;
        // Unpinned only if the project resolves to it for sure: its process is known (else a
        // later process default could displace it), and a default this page does not know (made
        // since it loaded) counts as saved.
        const follows = hostProcess
          ? resolveProfile(defaults.value, { profile_id: null, process_template_id: hostProcess }, () => true)
          : null;
        return { ...hostState(), profile_id: follows?.profileId === profileId ? null : profileId, overlay };
      },
      stamp(),
      { migrated_from: LEGACY_COLLECTION },
    );
  }

  const projectsOf = (docs: ExtDocument[]) =>
    new Map(
      docs
        .filter((d) => typeof d.id === 'string' && d.id)
        .map((d) => [d.id, { value: projectOf(d), etag: d.__etag }] as const),
    );

  /** The profiles, the defaults and the project documents as the server holds them now. */
  async function fetchAll() {
    const what = 'The shared profiles';
    const [profileDocs, settings, projectDocs] = await Promise.all([
      list(what, PROFILES_COLLECTION),
      read(what, SETTINGS_COLLECTION, SETTINGS_DOC_ID),
      list(what, PROJECTS_COLLECTION),
    ]);
    const unreadable: string[] = [];
    const found = new Map<string, Entry<{ profile: Profile; meta: ProfileMeta | null }>>();
    for (const d of profileDocs) {
      const entry = isValidProfileId(d.id) ? profileEntry(d, d.id) : null;
      if (entry) found.set(d.id, entry);
      else
        unreadable.push(
          `A shared profile (${redact(String(d.id)).slice(0, MAX_DOC_ID)}) could not be read and is ignored.`,
        );
    }
    return {
      profiles: found,
      defaults: { value: defaultsOf(settings), etag: settings?.__etag },
      projects: projectsOf(projectDocs),
      unreadable,
    };
  }

  /** Reads the profiles, the defaults and the project documents. Returns the warnings for unreadable profiles. */
  async function readAll(): Promise<string[]> {
    const all = await fetchAll();
    profiles = all.profiles;
    defaults = all.defaults;
    projects = all.projects;
    return all.unreadable;
  }

  /**
   * Reads the shared documents and sets up the host project. The legacy profile in use and the
   * warnings are replaced only once the documents were read: a failed reload keeps them.
   */
  async function load(): Promise<void> {
    loaded = false;
    const [unreadable, process] = await Promise.all([readAll(), processOf()]);
    const notes = unreadable;
    let legacyInUse: StoredProfile | null = null;
    hostProcess = process.trim().toLowerCase();
    const now = stamp();

    const mine = projects.get(host.id);
    if (!mine) {
      const legacy = await read('The shared profile of this project', LEGACY_COLLECTION, legacyId);
      const legacyProfile = legacy ? sharedProfile(legacy.profile) : null;
      if (legacy && legacyProfile && readOnly) {
        // Moved by the next hub load; used as it is until then.
        const { profile, overlay } = upgrade(legacyProfile, legacy.overlay);
        legacyInUse = { profile: { ...profile, id: '' }, overlay, meta: metaOf(legacy) };
      } else if (legacy && legacyProfile) {
        try {
          await migrate(legacy, legacyProfile);
        } catch (e) {
          const { profile, overlay } = upgrade(legacyProfile, legacy.overlay);
          legacyInUse = { profile: { ...profile, id: '' }, overlay, meta: metaOf(legacy) };
          notes.push(
            `The profile of this project could not be moved to the shared profiles, so it is used as it was. ${failure('It', 'moved', e).message}`,
          );
        }
      } else {
        if (legacy) {
          notes.push(
            'The old profile of this project could not be read. Open Profile to detect or load a new one, then save it.',
          );
        }
        // So that other projects count this one. Best effort: the page works without it.
        if (!readOnly) await writeProject((cur) => (cur ? null : hostState()), now).catch(() => undefined);
      }
    } else if (!readOnly && hostProcess && mine.value.process_template_id !== hostProcess) {
      await writeProject((cur) => (cur ? { ...cur, process_template_id: hostProcess } : null), now).catch(
        () => undefined,
      );
    }
    fallback = legacyInUse;
    warnings = notes;
    if (!fallback && !readOnly) await adoptPinned(now).catch(() => undefined);
    loaded = true;
  }

  /**
   * As `adopt_pinned_profiles` on the desktop: a profile pinned on the host project while its
   * process was unknown has no process template id, so it never became that process's default.
   * Once the process is known, the profile takes it, and becomes the process's default if the
   * process has none. The profile document is re-read and the change re-applied after a
   * concurrent change; if someone else gave it a process meanwhile, it is left as it is.
   */
  async function adoptPinned(by: ProfileMeta): Promise<void> {
    const project = hostState();
    const id = project.profile_id;
    const entry = id ? profiles.get(id) : undefined;
    if (!id || !entry) return;
    const before = entry.value.profile;
    const adoption = (d: CollectionDefaults, reread: boolean) =>
      adoptProfiles(d, [project], [before], [], saved(reread));
    const template = adoption(defaults.value, false).adopted.find((a) => a.id === id)?.process_template_id;
    if (!template) return;
    type Value = { profile: Profile; meta: ProfileMeta | null } | null;
    let adopted = false;
    const written = await merge<Value>(
      'The shared profile',
      PROFILES_COLLECTION,
      id,
      entry,
      (d) => (d ? (profileEntry(d, id)?.value ?? null) : null),
      // Who saved it last stays: opening the hub is not an edit.
      (cur) => {
        adopted = !!cur && !cur.profile.process_template_id;
        return cur && adopted
          ? { id, format: 2, profile: { ...cur.profile, process_template_id: template }, ...(cur.meta ?? {}) }
          : null;
      },
    );
    const value = written.value;
    if (!value) {
      // Deleted meanwhile.
      profiles.delete(id);
      return;
    }
    profiles.set(id, { value, etag: written.etag });
    if (!adopted) return;
    await writeDefaults((d, reread) => {
      const { processDefaults } = adoption(d, reread);
      return processDefaults[template] === d.process_defaults[template]
        ? null
        : { ...d, process_defaults: processDefaults };
    }, by);
  }

  /**
   * Throws if a project of `projs` is pinned on the profile or resolves to it, or it is a
   * process default or the collection default in `d`. `has`: the saved profiles.
   */
  function checkUnused(
    id: string,
    d: CollectionDefaults,
    projs: Map<string, Entry<ProjectState>>,
    has: (id: string) => boolean,
  ): void {
    checkDelete(d, allProjects(projs), id, has);
  }

  /**
   * Deletes a saved profile no one uses, as `delete_profile` on the desktop: no known project is
   * pinned on it or resolves to it, and it is neither a process's default nor the collection
   * default. Checked on this page's copy first, then on the documents read again, since other
   * users share them. The documents read again are used for this check only: the page keeps its
   * copy (and the etags) of everything else, so its later saves are still checked against what
   * it showed. A profile already gone is not an error. Only the profile document is deleted,
   * never work items.
   *
   * If someone pins or makes it a default between that check and the delete, it is put back
   * (same id and content) and the user is told.
   */
  async function remove(id: string): Promise<void> {
    if (!isValidProfileId(id)) throw appError('invalid_input', 'The profile id is not valid.');
    writable('The shared profile');
    checkUnused(id, defaults.value, projects, exists);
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

  /** After a delete: if the profile became used meanwhile, writes it again and tells the user. */
  async function restoreIfUsed(id: string, value: { profile: Profile; meta: ProfileMeta | null }): Promise<void> {
    const what = 'The shared profiles';
    let used: boolean;
    try {
      const [settings, projectDocs] = await Promise.all([
        read(what, SETTINGS_COLLECTION, SETTINGS_DOC_ID),
        list(what, PROJECTS_COLLECTION),
      ]);
      used = isInUse(defaultsOf(settings), allProjects(projectsOf(projectDocs)), id, (x) => x !== id && exists(x));
    } catch {
      // Best effort: the delete was checked just before.
      return;
    }
    if (!used) return;
    const lead = 'Someone started using this profile while it was being deleted';
    try {
      const doc = { id, format: 2, profile: value.profile, ...(value.meta ?? {}) };
      const saved = await write('The shared profile', PROFILES_COLLECTION, doc, undefined);
      profiles.set(id, { value, etag: saved?.__etag });
    } catch (e) {
      throw storageError(`${lead}, and it could not be put back. ${failure('It', 'saved', e).message}`);
    }
    throw storageError(`${lead}, so it was put back.`);
  }

  /**
   * After a refused profile save: learn the newer document's etag and author, so saving again
   * overwrites it. The page's copy of the profile stays; a profile it did not hold is taken from
   * the document (else the one refused, `p`).
   */
  async function refused(p: Profile): Promise<AppError> {
    const doc = await read('The shared profile', PROFILES_COLLECTION, p.id);
    const meta = metaOf(doc);
    if (doc) {
      const profile = profiles.get(p.id)?.value.profile ?? profileEntry(doc, p.id)?.value.profile ?? p;
      profiles.set(p.id, { value: { profile, meta }, etag: doc.__etag });
    }
    return conflictError(meta);
  }

  /**
   * Saves a profile and, if given, the host project's overlay, as `save_profile` on the desktop:
   * a profile without an id gets a new one and the project's process if it names none; a new
   * profile, or one saved for a project that had none, is pinned on the project; the profile
   * becomes its process's default and the collection default where they name none.
   *
   * Unlike the desktop: a saved profile given with no process template id (a detected or preset
   * draft saved over it) keeps the one stored, so the projects sharing it by process default
   * keep it; and a save from a stale copy is refused (see `refused`).
   */
  async function save(profile: Profile, overlay: ProjectOverlay | null): Promise<void> {
    // A failed load: documents may exist that this user never saw. Read them first.
    if (!loaded) await load();
    const meta = stamp();
    // The legacy profile's overlay (its WIQL filter) goes to the project document with it.
    const legacyOverlay = fallback?.overlay;
    const isNew = profile.id === '';
    if (!isNew && !isValidProfileId(profile.id)) throw appError('invalid_input', 'The profile id is not valid.');
    // While the legacy profile is used, the project resolves to no shared profile.
    const decided = fallback
      ? prepareSave(NO_DEFAULTS, { ...hostState(), profile_id: null }, profile, exists)
      : prepareSave(defaults.value, hostState(), profile, exists);
    let p = isNew
      ? {
          ...profile,
          id: newProfileId(profile.name, profiles.keys()),
          process_template_id: decided.processTemplateId,
        }
      : profile;
    const known = profiles.get(p.id);
    const stored = known?.value.profile.process_template_id;
    if (!p.process_template_id && stored) p = { ...p, process_template_id: stored };
    p = { ...p, declined_fields: tidyDeclined(p.declined_fields, p.fields) };
    try {
      if (!known) p = await createProfile(p, meta, isNew);
      else {
        const doc = { id: p.id, format: 2, profile: p, ...meta };
        let saved: ExtDocument;
        try {
          saved = await write('The shared profile', PROFILES_COLLECTION, doc, known.etag);
        } catch (e) {
          // Deleted since it was read: there is no newer version to keep, so create it again.
          if (!isNotFound(e)) throw e;
          saved = await write('The shared profile', PROFILES_COLLECTION, doc, undefined);
        }
        const etag =
          saved?.__etag !== undefined
            ? saved.__etag
            : (await read('The shared profile', PROFILES_COLLECTION, p.id))?.__etag;
        profiles.set(p.id, { value: { profile: p, meta }, etag });
      }
    } catch (e) {
      if (isConflict(e)) throw await refused(p);
      throw failure('The shared profile', 'saved', e);
    }
    fallback = null;
    const id = p.id;
    const pin = decided.pin;
    await writeDefaults((d, reread) => fill(d, id, p.process_template_id.trim().toLowerCase(), reread), meta);
    if (pin || overlay || !projects.get(host.id)?.etag) {
      await writeProject((cur) => {
        const base = cur ?? { ...hostState(), overlay: legacyOverlay ?? hostState().overlay };
        return {
          ...base,
          name: host.name,
          process_template_id: hostProcess || base.process_template_id,
          profile_id: pin ? id : base.profile_id,
          overlay: overlay ?? base.overlay,
        };
      }, meta);
    }
  }

  /**
   * Writes the user's change of the collection default and process defaults; others' changes
   * stay. `seen`: the defaults the page showed the user (default: as this store holds them). Only
   * what differs from them is a change: a page showing older defaults clears or resets nothing it
   * did not touch.
   */
  async function saveDefaults(next: CollectionDefaults, seen: CollectionDefaults = defaults.value): Promise<void> {
    const changedDefault = (next.default_profile_id ?? null) !== seen.default_profile_id;
    const keys = new Set([...Object.keys(seen.process_defaults), ...Object.keys(next.process_defaults)]);
    const changed = [...keys].filter((k) => seen.process_defaults[k] !== next.process_defaults[k]);
    if (!changedDefault && changed.length === 0) return;
    // The change is applied over what the server holds now; a failed load is retried first.
    if (!loaded) await load();
    const named = [changedDefault ? next.default_profile_id : null, ...changed.map((k) => next.process_defaults[k])];
    if (named.some((id) => id && !exists(id))) throw appError('invalid_input', 'That profile does not exist.');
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

  function view(): ProfileView {
    const project = hostState();
    const resolved = fallback ? null : resolveProfile(defaults.value, project, exists);
    const entry = resolved ? profiles.get(resolved.profileId) : undefined;
    const stored: StoredProfile | null = fallback
      ? fallback
      : entry
        ? { profile: entry.value.profile, overlay: project.overlay, meta: entry.value.meta }
        : null;
    const all = allProjects();
    const summaries: ProfileSummary[] = [...profiles.values()]
      .map(({ value: { profile } }) => ({
        id: profile.id,
        name: profile.name,
        process_template_id: profile.process_template_id,
        projects: all
          .filter((p) => resolveProfile(defaults.value, p, exists)?.profileId === profile.id)
          .map((p) => p.id),
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    return {
      stored,
      source: fallback ? 'pinned' : (resolved?.source ?? null),
      project,
      defaults: defaults.value,
      summaries,
      warnings,
    };
  }

  return {
    load,
    save,
    saveDefaults,
    remove,
    view,
    /** Who saved the project's profile last and when, as last read or written. */
    meta: (): ProfileMeta | null => view().stored?.meta ?? null,
    /** The profile the page uses: as loaded or saved by this page. */
    current: (): StoredProfile | null => view().stored,
  };
}

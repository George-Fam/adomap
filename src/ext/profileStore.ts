import type { AppError } from '../api/generated/AppError';
import type { Profile } from '../api/generated/Profile';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import { EMPTY_OVERLAY } from '../domain/settings';
import { isProfile } from './bridge';
import { redact, withTimeout } from './safety';
import { SERVICE, type ExtDocument, type ExtSdk, type IExtensionDataManager, type IExtensionDataService } from './sdk';

/**
 * Extension data collection holding one profile document per project (collection scope): the
 * process profile and the project's overlay. A document saved before 0.4 holds a format-1
 * profile (with the WIQL filter) and no overlay; it is read as the new shape, and the next save
 * writes the new shape. Loading never writes.
 */
export const PROFILE_COLLECTION = 'adomap-profiles';
/** Document ids are limited to 50 characters. A project GUID (36) plus this prefix is 44. */
const DOC_PREFIX = 'profile-';
const MAX_DOC_ID = 50;
/** A hung extension data service must not leave the page pending forever. */
export const DATA_TIMEOUT_MS = 15_000;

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

/** Format of the document written now. Documents saved before 0.4 have no `format`. */
const DOC_FORMAT = 2;

/** The document as stored: the profile and the overlay, with who saved them and when next to them. */
interface ProfileDocument extends ExtDocument {
  format: number;
  profile: Profile;
  overlay: ProjectOverlay;
  saved_by: string;
  saved_at: number;
}

/**
 * The extension data document id for a project. Extension data has no project scope, so the
 * project id is part of the document id.
 */
export function profileDocumentId(projectId: string): string {
  const id = `${DOC_PREFIX}${projectId}`;
  if (!projectId || id.length > MAX_DOC_ID) {
    throw storageError('The project id does not fit an extension data document id.');
  }
  return id;
}

function storageError(message: string): AppError {
  return { code: 'storage', message };
}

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
function failure(action: string, e: unknown): AppError {
  // Our own timeout error: already a fixed sentence.
  if (typeof e === 'object' && e !== null && (e as AppError).code === 'storage') {
    return storageError(redact(String((e as AppError).message)));
  }
  const d = describe(e);
  const status = d.status !== undefined ? ` (HTTP ${d.status})` : '';
  return storageError(`The shared profile could not be ${action}${status}${d.message ? `: ${d.message}` : '.'}`);
}

function isNotFound(e: unknown): boolean {
  const d = describe(e);
  return d.status === 404 || /DoesNotExist/i.test(d.typeKey);
}

function isConflict(e: unknown): boolean {
  const d = describe(e);
  return d.status === 409 || d.status === 412 || /InvalidDocumentVersion|DocumentExists|AlreadyExists/i.test(d.typeKey);
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The stored profile and overlay in the current shape. A format-1 profile (before 0.4) kept the
 * project's WIQL filter: it moves to the overlay, as `domain::migrate::profile_from_v1` does on
 * the desktop. Hidden types and states stay in the profile.
 */
export function upgrade(profile: Profile, overlay: unknown): { profile: Profile; overlay: ProjectOverlay } {
  const raw = profile as Profile & { wiql_filter?: unknown };
  if (raw.format === 1) {
    const { wiql_filter, ...rest } = raw;
    return {
      profile: { ...rest, format: 2, id: str(rest.id), process_template_id: str(rest.process_template_id) },
      overlay: { ...EMPTY_OVERLAY, wiql_filter: str(wiql_filter) },
    };
  }
  const o = typeof overlay === 'object' && overlay !== null ? (overlay as Record<string, unknown>) : {};
  return {
    profile,
    overlay: {
      wiql_filter: str(o.wiql_filter),
      area_path: str(o.area_path),
      hidden_types: strings(o.hidden_types),
      hidden_states: strings(o.hidden_states),
    },
  };
}

function metaOf(doc: ExtDocument | null): ProfileMeta | null {
  return doc && typeof doc.saved_by === 'string' && typeof doc.saved_at === 'number'
    ? { saved_by: doc.saved_by, saved_at: doc.saved_at }
    : null;
}

function conflictError(meta: ProfileMeta | null): AppError {
  const who = meta
    ? `${meta.saved_by} saved the shared profile on ${new Date(meta.saved_at * 1000).toLocaleString()}`
    : 'Someone else saved the shared profile';
  return storageError(
    `${who} after you opened it, so yours was not saved. ` +
      'Save again to overwrite their version, or reload the hub to see theirs.',
  );
}

/**
 * The project's shared profile in extension data, collection scope. Any Reader may overwrite it
 * (maintainer decision, #27). A save from a stale copy is refused by the server's etag check;
 * the newer document's etag and author are then read and the user is told. The profile the
 * page shows is kept, so Refresh keeps using it, and saving again is a deliberate overwrite.
 *
 * The data manager is created per operation with a fresh token, so no token outlives a call.
 */
export function createProfileStore(sdk: ExtSdk, extensionId: string, projectId: string) {
  const docId = profileDocumentId(projectId);
  /** Etag of the document as last read or written; undefined while none is known to exist. */
  let etag: ExtDocument['__etag'];
  let current: StoredProfile | null = null;
  let meta: ProfileMeta | null = null;
  /** False until a read succeeded: a save must not create blindly over a document never seen. */
  let known = false;

  function op<T>(action: string, fn: (m: IExtensionDataManager) => Promise<T>): Promise<T> {
    const run = async () => {
      const service = await sdk.getService<IExtensionDataService>(SERVICE.extensionData);
      return fn(await service.getExtensionDataManager(extensionId, await sdk.getAccessToken()));
    };
    return withTimeout(run(), DATA_TIMEOUT_MS, () =>
      storageError(`The shared profile could not be ${action}: Azure DevOps did not answer in time.`),
    );
  }

  /** The document, or null if there is none. Changes nothing. */
  async function read(): Promise<ExtDocument | null> {
    try {
      return await op('loaded', (m) => m.getDocument(PROFILE_COLLECTION, docId));
    } catch (e) {
      if (isNotFound(e)) return null;
      throw failure('loaded', e);
    }
  }

  async function load(): Promise<StoredProfile | null> {
    const doc = await read();
    known = true;
    // Kept even if the content is unreadable, so a new save can replace it.
    etag = doc?.__etag;
    meta = metaOf(doc);
    current = null;
    if (!doc) return null;
    if (!isProfile(doc.profile)) {
      throw storageError(
        'The shared profile of this project could not be read. Open Profile to detect or load a new one, then save it.',
      );
    }
    current = { ...upgrade(doc.profile, doc.overlay), meta };
    return current;
  }

  /** After a refused save: learn the newer document's etag and author, keep the page's profile. */
  async function refused(): Promise<AppError> {
    const doc = await read();
    known = true;
    etag = doc?.__etag;
    meta = metaOf(doc);
    return conflictError(meta);
  }

  async function save(
    profile: Profile,
    overlay: ProjectOverlay,
    savedBy: string,
    savedAt: number,
  ): Promise<StoredProfile> {
    if (!known) {
      // The last load failed: a document may exist that this user never saw.
      const doc = await read();
      known = true;
      if (doc) {
        etag = doc.__etag;
        meta = metaOf(doc);
        throw conflictError(meta);
      }
    }
    const doc: ProfileDocument = {
      id: docId,
      format: DOC_FORMAT,
      profile,
      overlay,
      saved_by: savedBy,
      saved_at: savedAt,
    };
    const write = () =>
      op('saved', (m) =>
        etag === undefined
          ? m.createDocument(PROFILE_COLLECTION, doc)
          : m.updateDocument(PROFILE_COLLECTION, { ...doc, __etag: etag }),
      );
    let saved: ExtDocument;
    try {
      try {
        saved = await write();
      } catch (e) {
        // Deleted since it was read: there is no newer version to keep, so create it again.
        if (etag === undefined || !isNotFound(e)) throw e;
        etag = undefined;
        saved = await write();
      }
    } catch (e) {
      if (isConflict(e)) throw await refused();
      throw failure('saved', e);
    }
    meta = { saved_by: savedBy, saved_at: savedAt };
    current = { profile, overlay, meta };
    // The server returns the new etag. If it ever does not, read it back rather than guess.
    etag = saved?.__etag !== undefined ? saved.__etag : (await read())?.__etag;
    return current;
  }

  return {
    load,
    save,
    /** Who saved the document last and when, as last read or written. */
    meta: (): ProfileMeta | null => meta,
    /** The profile the page uses: as loaded or saved by this page. */
    current: (): StoredProfile | null => current,
  };
}

export type ProfileStore = ReturnType<typeof createProfileStore>;

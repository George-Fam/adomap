import type { AppError } from '../api/generated/AppError';
import { redact } from './safety';

/**
 * The part of `azure-devops-extension-sdk` 5.x the extension uses. The real module satisfies it
 * (see `hostSdk.ts`); tests pass an in-memory fake. `azure-devops-extension-api` is not used (its
 * peer range excludes SDK 5), so the service interfaces below are declared here.
 */
export interface ExtSdk {
  init(options?: { loaded?: boolean; applyTheme?: boolean }): Promise<void>;
  ready(): Promise<void>;
  notifyLoadSucceeded(): Promise<void>;
  notifyLoadFailed(e: Error | string): Promise<void>;
  getWebContext(): { project?: { id: string; name: string } | null };
  getUser(): { name: string; displayName: string };
  getExtensionContext(): { id: string };
  getService<T>(contributionId: string): Promise<T>;
  getAccessToken(): Promise<string>;
}

/** Service contribution ids (plain strings, from the 25H2 spike, #30). */
export const SERVICE = {
  location: 'ms.vss-features.location-service',
  pageData: 'ms.vss-tfs-web.tfs-page-data-service',
  extensionData: 'ms.vss-features.extension-data-service',
  workItemForm: 'ms.vss-work-web.work-item-form-navigation-service',
  hostNavigation: 'ms.vss-features.host-navigation-service',
} as const;

/** Resource area of the core REST APIs; its location is the collection URL (`https://<server>/<Collection>/`). */
export const CORE_AREA_ID = '79134c72-4a58-4b42-976c-04e7115f32bf';

export interface ILocationService {
  getResourceAreaLocation(resourceAreaId: string): Promise<string>;
}

export interface IProjectPageService {
  getProject(): Promise<{ id: string; name: string } | undefined>;
}

export interface IDocumentOptions {
  scopeType?: string;
  scopeValue?: string;
}

/** A stored document. `__etag` is set by the server and checked on update. */
export interface ExtDocument {
  id: string;
  __etag?: number | string;
  [key: string]: unknown;
}

export interface IExtensionDataManager {
  getDocument(collectionName: string, id: string, options?: IDocumentOptions): Promise<ExtDocument>;
  /** Every document of a collection. UNVERIFIED on Server: whether a collection never written answers `[]` or 404. */
  getDocuments(collectionName: string, options?: IDocumentOptions): Promise<ExtDocument[]>;
  createDocument(collectionName: string, doc: ExtDocument, options?: IDocumentOptions): Promise<ExtDocument>;
  updateDocument(collectionName: string, doc: ExtDocument, options?: IDocumentOptions): Promise<ExtDocument>;
  /** Deletes one document of the extension's own data. Never used on anything else. */
  deleteDocument(collectionName: string, id: string, options?: IDocumentOptions): Promise<void>;
}

export interface IExtensionDataService {
  getExtensionDataManager(extensionId: string, accessToken: string): Promise<IExtensionDataManager>;
}

export interface IWorkItemFormNavigationService {
  openWorkItem(workItemId: number, openInNewTab?: boolean): Promise<unknown>;
}

export interface IHostNavigationService {
  navigate(url: string): void;
}

/** What the host tells the page once, at start. No token here. */
export interface HostContext {
  projectId: string;
  projectName: string;
  /** Collection URL with a trailing slash, from the location service. */
  collectionUrl: string;
  /** Display name of the signed-in user, for `saved_by`. */
  userName: string;
  /** `publisher.extension`, for the extension data service. */
  extensionId: string;
}

export function hostError(code: AppError['code'], message: string): AppError {
  return { code, message };
}

/**
 * Handshake with the host, then read the context the client needs. `notifyLoadSucceeded` is
 * sent as soon as that context is known, before any profile or work item request, so the host
 * does not show its slow-load banner (#30). On failure the host is told and the error is thrown.
 *
 * The team is not read here: `getTeamContext()` throws in a hub, and discovery in the wasm
 * bridge already takes the project's default team from REST (`projects/{id}` `defaultTeam`).
 */
export async function connectHost(sdk: ExtSdk): Promise<HostContext> {
  await sdk.init({ loaded: false, applyTheme: true });
  await sdk.ready();
  try {
    const project = await readProject(sdk);
    const location = await sdk.getService<ILocationService>(SERVICE.location);
    const collectionUrl = await location.getResourceAreaLocation(CORE_AREA_ID);
    if (typeof collectionUrl !== 'string' || collectionUrl === '') {
      throw hostError('unexpected', 'The host did not give the collection URL.');
    }
    const user = sdk.getUser();
    const ctx: HostContext = {
      projectId: project.id,
      projectName: project.name,
      collectionUrl: collectionUrl.endsWith('/') ? collectionUrl : `${collectionUrl}/`,
      userName: user.displayName || user.name,
      extensionId: sdk.getExtensionContext().id,
    };
    await sdk.notifyLoadSucceeded();
    return ctx;
  } catch (e) {
    const err = asHostError(e);
    await sdk.notifyLoadFailed(err.message).catch(() => undefined);
    throw err;
  }
}

/** The web context first; the page-data service if the web context has no project. */
async function readProject(sdk: ExtSdk): Promise<{ id: string; name: string }> {
  const fromContext = sdk.getWebContext().project;
  if (fromContext?.id && fromContext.name) return { id: fromContext.id, name: fromContext.name };
  const pageData = await sdk.getService<IProjectPageService>(SERVICE.pageData);
  const p = await pageData.getProject();
  if (p?.id && p.name) return { id: p.id, name: p.name };
  throw hostError('unexpected', 'The host did not say which project this hub is in.');
}

function asHostError(e: unknown): AppError {
  if (typeof e === 'object' && e !== null && 'code' in e && 'message' in e) {
    const err = e as AppError;
    return { code: err.code, message: redact(String(err.message)) };
  }
  return hostError(
    'unexpected',
    `The Azure DevOps host could not be read: ${redact(e instanceof Error ? e.message : String(e))}`,
  );
}

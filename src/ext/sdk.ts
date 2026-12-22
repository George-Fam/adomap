import { appError, errorText, isAppError } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import { redact } from './safety';

// Subset of azure-devops-extension-sdk 5.x; service interfaces are declared here because azure-devops-extension-api's peer range excludes SDK 5.
export interface ExtSdk {
  init(options?: { loaded?: boolean; applyTheme?: boolean }): Promise<void>;
  ready(): Promise<void>;
  notifyLoadSucceeded(): Promise<void>;
  notifyLoadFailed(e: Error | string): Promise<void>;
  getWebContext(): { project?: { id: string; name: string } | null };
  // Optional because it is unverified whether Azure DevOps Server always returns a stable user id.
  getUser(): { id?: string; name: string; displayName: string };
  getExtensionContext(): { id: string };
  getService<T>(contributionId: string): Promise<T>;
  getAccessToken(): Promise<string>;
}

export const SERVICE = {
  location: 'ms.vss-features.location-service',
  pageData: 'ms.vss-tfs-web.tfs-page-data-service',
  extensionData: 'ms.vss-features.extension-data-service',
  workItemForm: 'ms.vss-work-web.work-item-form-navigation-service',
  hostNavigation: 'ms.vss-features.host-navigation-service',
} as const;

// Core REST API resource area GUID; resolves to the collection URL.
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

// __etag is assigned by the server and checked on update for optimistic concurrency.
export interface ExtDocument {
  id: string;
  __etag?: number | string;
  [key: string]: unknown;
}

export interface IExtensionDataManager {
  getDocument(collectionName: string, id: string, options?: IDocumentOptions): Promise<ExtDocument>;
  // Unverified on Azure DevOps Server whether an unwritten collection returns [] or 404.
  getDocuments(collectionName: string, options?: IDocumentOptions): Promise<ExtDocument[]>;
  createDocument(collectionName: string, doc: ExtDocument, options?: IDocumentOptions): Promise<ExtDocument>;
  updateDocument(collectionName: string, doc: ExtDocument, options?: IDocumentOptions): Promise<ExtDocument>;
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

// Must never carry a token.
export interface HostContext {
  projectId: string;
  projectName: string;
  collectionUrl: string;
  userName: string;
  // Empty when the host provides no user id.
  userId: string;
  extensionId: string;
}

// Calls notifyLoadSucceeded before fetching data to avoid the host's slow-load banner.
// Team is omitted because getTeamContext() throws in a hub.
export async function connectHost(sdk: ExtSdk, beforeLoaded?: () => void): Promise<HostContext> {
  await sdk.init({ loaded: false, applyTheme: true });
  await sdk.ready();
  try {
    const project = await readProject(sdk);
    const location = await sdk.getService<ILocationService>(SERVICE.location);
    const collectionUrl = await location.getResourceAreaLocation(CORE_AREA_ID);
    if (typeof collectionUrl !== 'string' || collectionUrl === '') {
      throw appError('unexpected', 'Azure DevOps did not return the collection URL.');
    }
    const user = sdk.getUser();
    const ctx: HostContext = {
      projectId: project.id,
      projectName: project.name,
      collectionUrl: collectionUrl.endsWith('/') ? collectionUrl : `${collectionUrl}/`,
      userName: user.displayName || user.name,
      userId: typeof user.id === 'string' ? user.id.trim().toLowerCase() : '',
      extensionId: sdk.getExtensionContext().id,
    };
    beforeLoaded?.();
    await sdk.notifyLoadSucceeded();
    return ctx;
  } catch (e) {
    const err = asHostError(e);
    await sdk.notifyLoadFailed(err.message).catch(() => undefined);
    throw err;
  }
}

async function readProject(sdk: ExtSdk): Promise<{ id: string; name: string }> {
  const fromContext = sdk.getWebContext().project;
  if (fromContext?.id && fromContext.name) return { id: fromContext.id, name: fromContext.name };
  const pageData = await sdk.getService<IProjectPageService>(SERVICE.pageData);
  const p = await pageData.getProject();
  if (p?.id && p.name) return { id: p.id, name: p.name };
  throw appError('unexpected', 'Azure DevOps did not identify the current project.');
}

function asHostError(e: unknown): AppError {
  if (isAppError(e)) return appError(e.code, redact(e.message));
  return appError('unexpected', `Could not read the Azure DevOps context: ${redact(errorText(e))}`);
}

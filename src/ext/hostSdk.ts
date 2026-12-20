import * as SDK from 'azure-devops-extension-sdk';
import type { ExtSdk } from './sdk';
import type { WidgetSdk } from './widgets/boot';

/**
 * The real SDK, typed as the subset the extension uses. Importing it opens the channel to the
 * host window, so only the extension entries import this module (never tests).
 */
export const hostSdk: ExtSdk = SDK;

/** The same SDK with the calls the dashboard widgets use on top. */
export const hostWidgetSdk: WidgetSdk = SDK;

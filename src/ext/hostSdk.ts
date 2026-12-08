import * as SDK from 'azure-devops-extension-sdk';
import type { ExtSdk } from './sdk';

/**
 * The real SDK, typed as the subset the extension uses. Importing it opens the channel to the
 * host window, so only the extension entry imports this module (never tests).
 */
export const hostSdk: ExtSdk = SDK;

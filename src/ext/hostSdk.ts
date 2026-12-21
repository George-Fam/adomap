import * as SDK from 'azure-devops-extension-sdk';
import type { ExtSdk } from './sdk';
import type { WidgetSdk } from './widgets/boot';

// Importing azure-devops-extension-sdk opens the host window channel, so only extension entries import this module.
export const hostSdk: ExtSdk = SDK;

export const hostWidgetSdk: WidgetSdk = SDK;

import type { Plugin } from 'vite';
import type { RustSpec } from './rustCrates.js';

export function thirdPartyLicenses(product: string, rust?: () => RustSpec): Plugin;

// Stored per widget in dashboard customSettings.data, never in extension data (widgets do not write).
import { parseUnit, type BurndownUnit } from '../../domain/pace/unit';
import type { CustomSettings } from './contracts';

// Must match the adomap-widget-<kind> contribution id suffixes in vss-extension.json.
export type WidgetKind = 'burndown' | 'summary' | 'heldup';

export const WIDGET_KINDS: readonly WidgetKind[] = ['burndown', 'summary', 'heldup'];

export interface WidgetConfig {
  team: string;
  unit?: BurndownUnit;
}

export const DEFAULT_CONFIG: WidgetConfig = { team: '' };

const VERSION = { major: 1, minor: 0, patch: 0 };

const MAX_TEAM = 256;

export function widgetKind(value: string | null | undefined): WidgetKind | null {
  return WIDGET_KINDS.find((k) => k === value) ?? null;
}

export function parseConfig(custom: CustomSettings | null | undefined): WidgetConfig {
  if (!custom || typeof custom.data !== 'string' || custom.data === '') return { ...DEFAULT_CONFIG };
  if (custom.version && custom.version.major !== VERSION.major) return { ...DEFAULT_CONFIG };
  let v: unknown;
  try {
    v = JSON.parse(custom.data);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  const { team, unit } = (v ?? {}) as { team?: unknown; unit?: unknown };
  return { team: typeof team === 'string' ? team.trim().slice(0, MAX_TEAM) : '', unit: parseUnit(unit) };
}

export function serializeConfig(config: WidgetConfig): CustomSettings {
  const { team, unit } = config;
  return { data: JSON.stringify({ team: team.trim().slice(0, MAX_TEAM), unit }), version: { ...VERSION } };
}

export function resolveTeam(config: WidgetConfig, dashboardTeam: () => string | null | undefined): string {
  if (config.team) return config.team;
  try {
    return dashboardTeam()?.trim() ?? '';
  } catch {
    return '';
  }
}

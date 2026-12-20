/**
 * A widget's own settings, as the dashboard stores them per widget (`customSettings.data`, a JSON
 * string). Never in extension data: the widgets write nothing. No DOM.
 */
import type { CustomSettings } from './contracts';

/** The three widgets, by the last part of their contribution id (`adomap-widget-<kind>`). */
export type WidgetKind = 'burndown' | 'summary' | 'heldup';

export const WIDGET_KINDS: readonly WidgetKind[] = ['burndown', 'summary', 'heldup'];

export interface WidgetConfig {
  /** A team of the project by name, instead of the dashboard's team. Empty: the dashboard's. */
  team: string;
}

export const DEFAULT_CONFIG: WidgetConfig = { team: '' };

/** The version written with the settings. */
const VERSION = { major: 1, minor: 0, patch: 0 };

/** Longest team name kept (Azure DevOps caps team names well under it). */
const MAX_TEAM = 256;

/** The kind named by `value` (a page's `data-widget`, a dev page parameter), else null. */
export function widgetKind(value: string | null | undefined): WidgetKind | null {
  return WIDGET_KINDS.find((k) => k === value) ?? null;
}

/**
 * The settings in `custom`: unset, empty, unreadable or of another major version, the defaults. A
 * widget just added has none until it is configured; it shows the dashboard's team then.
 */
export function parseConfig(custom: CustomSettings | null | undefined): WidgetConfig {
  if (!custom || typeof custom.data !== 'string' || custom.data === '') return { ...DEFAULT_CONFIG };
  if (custom.version && custom.version.major !== VERSION.major) return { ...DEFAULT_CONFIG };
  let v: unknown;
  try {
    v = JSON.parse(custom.data);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  const team = (v as { team?: unknown } | null)?.team;
  return { team: typeof team === 'string' ? team.trim().slice(0, MAX_TEAM) : '' };
}

/** `config` as the dashboard stores it. */
export function serializeConfig(config: WidgetConfig): CustomSettings {
  return { data: JSON.stringify({ team: config.team.trim().slice(0, MAX_TEAM) }), version: { ...VERSION } };
}

/**
 * The team a widget shows, by name: its own choice, else the dashboard's team, else '' (the
 * project: the fetch then takes the project's default team's sprints, `adomap-core` `fetch`).
 * `dashboardTeam` reads the host's team context; it may throw (no team context).
 */
export function resolveTeam(config: WidgetConfig, dashboardTeam: () => string | null | undefined): string {
  if (config.team) return config.team;
  try {
    return dashboardTeam()?.trim() ?? '';
  } catch {
    return '';
  }
}

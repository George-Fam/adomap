import type { Profile } from '../api/generated/Profile';

export const isStr = (v: unknown): v is string => typeof v === 'string';
export const str = (v: unknown): string => (isStr(v) ? v : '');
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isStr) : []);

// Format-1 profiles stored wiql_filter on the profile; extract it for the project overlay (matches domain::migrate::profile_from_v1).
export function upgradeProfile(raw: Profile): { profile: Profile; wiqlFilter: string | null } {
  const { wiql_filter, ...rest } = raw as Profile & { wiql_filter?: unknown };
  const v1 = raw.format === 1;
  return {
    profile: {
      ...rest,
      format: v1 ? 2 : rest.format,
      id: str(rest.id),
      process_template_id: str(rest.process_template_id),
    },
    wiqlFilter: v1 ? str(wiql_filter) : null,
  };
}

export function tidyDeclined(declined: readonly string[], fields: Profile['fields']): string[] {
  const named = fields as unknown as Record<string, unknown>;
  return declined.filter((k, i) => declined.indexOf(k) === i && typeof named[k] !== 'string');
}

// Must stay in sync with optional fields detected in azure_devops::discovery.
const DETECTED_FIELDS: ReadonlyArray<readonly [keyof Profile['fields'], string]> = [
  ['target_date', 'target date'],
  ['changed_date', 'changed date'],
  ['blocked_flag', 'blocked flag'],
  ['state_change_date', 'state change date'],
  ['activated_date', 'activated date'],
  ['closed_date', 'closed date'],
  ['backlog_rank', 'backlog rank'],
  ['priority', 'priority'],
  ['points', 'points'],
];

// Format 2 does not record the saving app version, so prompt only when a field named by every preset is unset and not declined.
// Preset-specific fields (like Blocked flag) are listed alongside them, but never trigger the prompt alone.
export function redetectFields(profile: Profile, presets: readonly Profile[]): string[] {
  const named = (p: Profile, k: keyof Profile['fields']): boolean => {
    const v = (p.fields as unknown as Record<string, unknown>)[k];
    return isStr(v) && v.trim() !== '';
  };
  const declined = strings(profile.declined_fields);
  const missing = DETECTED_FIELDS.filter(([k]) => !named(profile, k) && !declined.includes(k));
  const prompt = presets.length > 0 && missing.some(([k]) => presets.every((p) => named(p, k)));
  return prompt ? missing.filter(([k]) => presets.some((p) => named(p, k))).map(([, label]) => label) : [];
}

export function redetectText(fields: readonly string[]): string {
  const them = fields.length === 1 ? 'it' : 'them';
  return `No field is set for ${fields.join(', ')} (this profile may be from an older version of adomap). Select Detect process to look for ${them} on the server.`;
}

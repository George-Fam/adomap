// Profiles as written by any version, read field by field.
import type { Profile } from '../api/generated/Profile';

/** Whether `v` is a string. */
export const isStr = (v: unknown): v is string => typeof v === 'string';
/** `v` if it is a string, else ''. */
export const str = (v: unknown): string => (isStr(v) ? v : '');
/** The strings of `v` if it is an array, else none. */
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isStr) : []);

/**
 * A profile in the current shape (format 2), and the WIQL filter of a format-1 profile (before
 * 0.4), which kept the project's filter: it now belongs to the project's overlay, as
 * `domain::migrate::profile_from_v1` does on the desktop (null for any other format). Hidden
 * types and states stay in the profile. A format-1 profile becomes format 2; any other keeps its
 * format. `id` and `process_template_id` are strings ('' when absent).
 */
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

/**
 * `declined_fields` as saved (`profile_rules::tidy_declined` on the desktop): no repeats, and
 * no key of a field that is set. Other keys, known or not, are kept in order.
 */
export function tidyDeclined(declined: readonly string[], fields: Profile['fields']): string[] {
  const named = fields as unknown as Record<string, unknown>;
  return declined.filter((k, i) => declined.indexOf(k) === i && typeof named[k] !== 'string');
}

/**
 * The optional fields "Detect process" fills from the presets' names when the server lists the
 * field (`azure_devops::discovery`: `field_map`, `blocked_flag`), by `FieldMap` key, with the
 * name the page gives them. The order is the one the re-detect prompt names them in.
 */
const DETECTED_FIELDS: ReadonlyArray<readonly [keyof Profile['fields'], string]> = [
  ['target_date', 'target date'],
  ['changed_date', 'changed date'],
  ['blocked_flag', 'Blocked flag'],
  ['state_change_date', 'state change date'],
  ['activated_date', 'activated date'],
  ['closed_date', 'closed date'],
  ['backlog_rank', 'backlog rank'],
  ['priority', 'priority'],
  ['points', 'points'],
];

/**
 * The fields a new "Detect process" would look for that `profile` lacks, for the prompt to
 * re-detect a profile saved by an older version; none when there is no reason to prompt.
 *
 * Neither the format (2 since 0.4) nor the origin says which version saved a profile, so the
 * test is on the fields: the profile has unset, and not declined (`declined_fields`), a field
 * that every preset names. Any process has those, and detection fills them whenever the server
 * lists them, so a profile without one was most likely saved before its detection existed or
 * before the field was added. Fields only some presets name (such as the Blocked flag) are named
 * with them, but never prompt on their own: many processes lack them. No preset: no prompt.
 */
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

/** The re-detect prompt's text for `fields` (from `redetectFields`, not empty). */
export function redetectText(fields: readonly string[]): string {
  const them = fields.length === 1 ? 'it' : 'them';
  return `This profile may be from an older version of adomap: no field is set for ${fields.join(', ')}. Detect process to look for ${them} on the server.`;
}

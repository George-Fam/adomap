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

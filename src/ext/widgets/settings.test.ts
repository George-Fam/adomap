import { describe, expect, it } from 'vitest';
import { parseConfig, resolveTeam, serializeConfig, widgetKind } from './settings';

describe('widget settings', () => {
  it('reads what it wrote, trimmed', () => {
    const custom = serializeConfig({ team: '  Team A ' });
    expect(custom.version).toEqual({ major: 1, minor: 0, patch: 0 });
    expect(parseConfig(custom)).toEqual({ team: 'Team A' });
  });

  it('takes the defaults for missing, unreadable or foreign settings', () => {
    expect(parseConfig(null)).toEqual({ team: '' });
    expect(parseConfig({ data: '' })).toEqual({ team: '' });
    expect(parseConfig({ data: '{not json' })).toEqual({ team: '' });
    expect(parseConfig({ data: 'null' })).toEqual({ team: '' });
    expect(parseConfig({ data: '{"team":42}' })).toEqual({ team: '' });
    expect(parseConfig({ data: '{"team":"T"}', version: { major: 2, minor: 0, patch: 0 } })).toEqual({ team: '' });
    // Azure DevOps dashboard treats unversioned widget settings as 1.0.0.
    expect(parseConfig({ data: '{"team":"T"}' })).toEqual({ team: 'T' });
  });

  it("takes the widget's team, else the dashboard's, else the project", () => {
    expect(resolveTeam({ team: 'Mine' }, () => 'Dashboard')).toBe('Mine');
    expect(resolveTeam({ team: '' }, () => ' Dashboard ')).toBe('Dashboard');
    expect(resolveTeam({ team: '' }, () => undefined)).toBe('');
    expect(
      resolveTeam({ team: '' }, () => {
        throw new Error('no team context');
      }),
    ).toBe('');
  });

  it('knows the three kinds only', () => {
    expect(widgetKind('heldup')).toBe('heldup');
    expect(widgetKind('Heldup')).toBeNull();
    expect(widgetKind(undefined)).toBeNull();
  });
});

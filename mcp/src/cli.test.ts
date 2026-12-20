import { describe, expect, it } from 'vitest';
import { findCli, parseResult, snapshotArgs } from './cli';

const lookup = (platform: string, env: Record<string, string>, files: string[]) => ({
  platform,
  env,
  isFile: (p: string) => files.includes(p),
});

describe('findCli', () => {
  it('takes ADOMAP_BIN first, and refuses one that is not a file', () => {
    const files = ['/opt/a/adomap-cli', '/usr/bin/adomap-cli'];
    expect(findCli(lookup('linux', { ADOMAP_BIN: '/opt/a/adomap-cli', PATH: '/usr/bin' }, files))).toBe(
      '/opt/a/adomap-cli',
    );
    expect(() => findCli(lookup('linux', { ADOMAP_BIN: '/nope', PATH: '/usr/bin' }, files))).toThrow(/ADOMAP_BIN/);
  });

  it('then PATH, then the install location of each OS', () => {
    expect(findCli(lookup('linux', { PATH: '/x:/opt/b' }, ['/opt/b/adomap-cli', '/usr/bin/adomap-cli']))).toBe(
      '/opt/b/adomap-cli',
    );
    expect(findCli(lookup('linux', { PATH: '/x' }, ['/usr/bin/adomap-cli']))).toBe('/usr/bin/adomap-cli');
    const mac = '/Applications/adomap.app/Contents/MacOS/adomap-cli';
    expect(findCli(lookup('darwin', { PATH: '/usr/local/bin' }, [mac]))).toBe(mac);
    const win = 'C:\\Users\\u\\AppData\\Local\\adomap\\adomap-cli.exe';
    expect(findCli(lookup('win32', { Path: 'C:\\x;C:\\y', LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, [win]))).toBe(
      win,
    );
    expect(findCli(lookup('win32', { Path: 'C:\\x;C:\\y' }, ['C:\\y\\adomap-cli.exe']))).toBe('C:\\y\\adomap-cli.exe');
  });

  it('says where it looked when nothing is found', () => {
    expect(() => findCli(lookup('linux', { PATH: '/x' }, []))).toThrow(
      /not found \(looked in ADOMAP_BIN, PATH, \/usr\/bin\/adomap-cli\)/,
    );
  });
});

describe('parseResult', () => {
  it('passes on the error line of adomap-cli, with a hint for a project never refreshed', () => {
    const stderr = 'adomap-cli: error [not_found]: No cached data for Atlas.\n';
    expect(() => parseResult({ exitCode: 1, stdout: '', stderr }, false)).toThrow(
      /^adomap-cli: No cached data for Atlas\. \[not_found\]\. .*refresh: true/,
    );
    expect(() => parseResult({ exitCode: 1, stdout: '', stderr }, true)).toThrow(/\[not_found\]\.$/);
  });

  it('refuses a snapshot format it does not know', () => {
    const stdout = JSON.stringify({ format: 3, app_version: '9.0.0' });
    expect(() => parseResult({ exitCode: 0, stdout, stderr: '' }, false)).toThrow(
      /format 3 \(adomap 9\.0\.0\); this adomap-mcp reads formats 1 and 2 only/,
    );
  });

  it("reads formats 1 and 2, and keeps the primary team's items of a snapshot with lanes", () => {
    const item = (id: number, teams: string[]) => ({ id, parent: null, teams });
    const doc = (format: number) => ({
      format,
      app_version: '0.7.0',
      project: { id: 'p', name: 'P', team: 'A', lane_teams: format === 2 ? ['B'] : undefined },
      profile: { levels: [] },
      snapshot: {
        items: [item(1, ['A']), item(2, ['B']), item(3, ['A', 'B'])],
        dependencies: [{ predecessor: 2, successor: 1 }],
        iterations: [],
        teams: format === 2 ? [{ team: 'A' }, { team: 'B' }] : undefined,
      },
    });
    const ids = (format: number) =>
      parseResult({ exitCode: 0, stdout: JSON.stringify(doc(format)), stderr: '' }, false).snapshot.items.map(
        (i) => i.id,
      );
    expect(ids(1)).toEqual([1, 2, 3]);
    expect(ids(2)).toEqual([1, 3]);
  });
});

it('passes the project as one --project= argument, so a name starting with - works', () => {
  expect(snapshotArgs({ project: '-x', refresh: true })).toEqual(['snapshot', '--project=-x', '--refresh']);
});

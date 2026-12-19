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
    const stdout = JSON.stringify({ format: 2, app_version: '9.0.0' });
    expect(() => parseResult({ exitCode: 0, stdout, stderr: '' }, false)).toThrow(
      /format 2 \(adomap 9\.0\.0\); this adomap-mcp reads format 1 only/,
    );
  });
});

it('passes the project as one --project= argument, so a name starting with - works', () => {
  expect(snapshotArgs({ project: '-x', refresh: true })).toEqual(['snapshot', '--project=-x', '--refresh']);
});

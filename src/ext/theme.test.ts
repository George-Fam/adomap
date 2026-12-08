import { describe, expect, it } from 'vitest';
import type { Theme } from '../api/generated/Theme';
import { followHostTheme, themeFromColor, type ThemeEnv } from './theme';

describe('themeFromColor', () => {
  it('reads the host background colour formats', () => {
    expect(themeFromColor('rgba(255, 255, 255, 1)')).toBe('light');
    expect(themeFromColor(' rgba(30, 30, 30, 1) ')).toBe('dark');
    expect(themeFromColor('rgb(248, 248, 248)')).toBe('light');
    expect(themeFromColor('#1b1a19')).toBe('dark');
    expect(themeFromColor('#fff')).toBe('light');
  });
  it('gives undefined for what it cannot read', () => {
    for (const v of ['', 'var(--x)', 'rgba(300, 0, 0, 1)', 'white']) expect(themeFromColor(v)).toBeUndefined();
  });
});

function fakeEnv(bg: string) {
  const listeners = new Map<string, () => void>();
  const env: ThemeEnv & { bg: string } = {
    bg,
    root: { dataset: {} },
    backgroundColor: () => env.bg,
    on(event, cb) {
      listeners.set(event, cb);
      return () => listeners.delete(event);
    },
    observeTheme(cb) {
      listeners.set('observe', cb);
      return () => listeners.delete('observe');
    },
  };
  const fire = (event: string) => listeners.get(event)?.();
  return { env, fire, listeners };
}

describe('followHostTheme', () => {
  it('follows the host while the user theme is system, and leaves an explicit choice alone', () => {
    let user: Theme = 'system';
    const { env, fire, listeners } = fakeEnv('rgba(255, 255, 255, 1)');
    const stop = followHostTheme(env, () => user);
    expect(env.root.dataset.theme).toBe('light');

    env.bg = 'rgba(32, 31, 30, 1)';
    fire('themeChanged');
    expect(env.root.dataset.theme).toBe('dark');

    // The shell's applyTheme('system') removes the attribute: it is put back.
    delete env.root.dataset.theme;
    fire('observe');
    expect(env.root.dataset.theme).toBe('dark');

    user = 'light';
    env.root.dataset.theme = 'light';
    env.bg = 'rgba(32, 31, 30, 1)';
    fire('themeChanged');
    expect(env.root.dataset.theme).toBe('light');

    stop();
    expect(listeners.size).toBe(0);
  });
});

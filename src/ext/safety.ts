import type { AppError } from '../api/generated/AppError';

const CREDENTIALS = [/\b(Bearer|Basic|Negotiate)\s+\S+/gi, /Authorization:[^\r\n]*/gi];
const MAX_MESSAGE = 300;

/**
 * Text from a failure (bridge, SDK, extension data) made safe to show: credentials after
 * `Bearer`, `Basic`, `Negotiate` or an `Authorization:` header are replaced, and the text is cut
 * to a bounded length. Every message from outside `src/ext/` goes through this.
 */
export function redact(text: string): string {
  let out = text;
  for (const re of CREDENTIALS)
    out = out.replace(re, (m) =>
      /^authorization/i.test(m) ? 'Authorization: [redacted]' : `${m.split(/\s/)[0]} [redacted]`,
    );
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE)}…` : out;
}

/** Rejects with `onTimeout()` if `p` has not settled after `ms`; otherwise settles like `p`. */
export function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => AppError): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

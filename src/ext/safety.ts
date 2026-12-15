import type { AppError } from '../api/generated/AppError';

const MAX_MESSAGE = 300;
const MARK = '<redacted>';
const SCHEMES = ['basic', 'bearer', 'negotiate', 'ntlm'];
const KEYS = ['token=', 'pat=', 'password='];

/**
 * Text from a failure (bridge, SDK, extension data) made safe to show, and cut to a bounded
 * length. Every message from outside `src/ext/` goes through this. The rules are those of the
 * Rust `redact` (`adomap-core` `azure_devops/request.rs`): after the word `Authorization` in any
 * form the rest of the line goes; the credential after `Basic`, `Bearer`, `Negotiate` or `NTLM`
 * (any case, also `%20`-encoded); `token=`, `pat=` and `password=` values; URL user information.
 * The wasm one cannot be used here: host errors are redacted before the bridge loads. Both are
 * tested against `crates/adomap-core/testdata/redaction.json`.
 */
export function redact(text: string): string {
  const out = redactSchemes(redactUserinfo(text));
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE)}…` : out;
}

/** Rust `char::is_whitespace`. */
const isSpace = (c: string): boolean => /\p{White_Space}/u.test(c);

/** Index of the first character at or after `from` that `stop` matches, or the length. */
function runEnd(text: string, from: number, stop: (c: string) => boolean): number {
  for (let j = from; j < text.length; j++) if (stop(text.charAt(j))) return j;
  return text.length;
}

function redactUserinfo(text: string): string {
  let out = '';
  let rest = text;
  for (let i = rest.indexOf('://'); i >= 0; i = rest.indexOf('://')) {
    out += rest.slice(0, i + 3);
    const tail = rest.slice(i + 3);
    const end = runEnd(tail, 0, (c) => c === '/' || c === '?' || c === '#' || isSpace(c));
    const authority = tail.slice(0, end);
    const at = authority.lastIndexOf('@');
    out += at >= 0 ? MARK + authority.slice(at) : authority;
    rest = tail.slice(end);
  }
  return out + rest;
}

function redactSchemes(text: string): string {
  // ASCII-only lowering keeps every index the same as in `text`.
  const lower = text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const blank = (c: string): boolean => c === ' ' || c === '\t';
  let out = '';
  let i = 0;
  while (i < text.length) {
    const boundary = i === 0 || !/[A-Za-z0-9]/.test(text.charAt(i - 1));
    if (boundary && lower.startsWith('authorization', i)) {
      // Header name, in any form: drop everything up to the end of the line.
      out += `Authorization: ${MARK}`;
      i = runEnd(text, i, (c) => c === '\n' || c === '\r');
      continue;
    }
    // Percent-encoded (`Basic%20…`, `…%20Basic%20…`): the credential ends at a blank, a quote
    // or the next query parameter.
    if (boundary || lower.endsWith('%20', i)) {
      const scheme = SCHEMES.find(
        (s) => lower.startsWith(s, i) && (blank(lower.charAt(i + s.length)) || lower.startsWith('%20', i + s.length)),
      );
      if (scheme !== undefined) {
        const encoded = lower.startsWith('%20', i + scheme.length);
        const after = i + scheme.length;
        const start = encoded ? after + 3 : runEnd(text, after, (c) => !blank(c));
        out += text.slice(i, start) + MARK;
        i = runEnd(text, start, (c) => isSpace(c) || `"'\`${encoded ? '&#' : ''}`.includes(c));
        continue;
      }
    }
    if (boundary) {
      const key = KEYS.find((k) => lower.startsWith(k, i));
      if (key !== undefined) {
        const start = i + key.length;
        out += text.slice(i, start) + MARK;
        i = runEnd(text, start, (c) => isSpace(c) || `&#"'\``.includes(c));
        continue;
      }
    }
    out += text.charAt(i);
    i += 1;
  }
  return out;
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

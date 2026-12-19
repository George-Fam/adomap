import type { AppError } from '../api/generated/AppError';

const MAX_MESSAGE = 300;
const MARK = '<redacted>';
const SCHEMES = ['basic', 'bearer', 'negotiate', 'ntlm'];
/** Encoded blanks that join a scheme to its credential (lower case). */
const ENCODED_BLANKS = ['%20', '%09', '%0a', '%0d', '+', '%2b'];
/** Secret keys, and whether a longer key may end in one (`accesstoken`, but not `compat`). */
const KEYS: [string, boolean][] = [
  ['token', true],
  ['password', true],
  ['secret', true],
  ['apikey', true],
  ['api_key', true],
  ['api-key', true],
  ['pat', false],
];
/** Quotes before or after a key or a value, JSON-escaped too (`\"`). */
const QUOTES = '"\'`\\';
/** Quotes that end a value. */
const CLOSE = '"\'`';
const AUTHORIZATION = 'authorization';

/**
 * Text from a failure (bridge, SDK, extension data) made safe to show, and cut to a bounded
 * number of characters. Every message from outside `src/ext/` goes through this. The rules are
 * those of the Rust `redact` (`adomap-core` `azure_devops/request.rs`), step for step: the rest
 * of the line after an `Authorization` header name; the credential after `Basic`, `Bearer`,
 * `Negotiate` or `NTLM`; the value of secret keys (`token`, `pat`, `password`...); URL user
 * information. The wasm one cannot be used here: host errors are redacted before the bridge
 * loads. Both are tested against `crates/adomap-core/testdata/redaction.json`.
 */
export function redact(text: string): string {
  const out = redactSchemes(redactUserinfo(text));
  if (out.length <= MAX_MESSAGE) return out;
  // Cut on code points, never inside a surrogate pair.
  let n = 0;
  for (let j = 0; j < out.length; n++) {
    if (n === MAX_MESSAGE) return `${out.slice(0, j)}…`;
    j += (out.codePointAt(j) ?? 0) > 0xffff ? 2 : 1;
  }
  return out;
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
    // The authority ends at the path, query or fragment, a blank, a character a URL cannot
    // hold, or the next `://`. Not at `'` or `,`: user information may hold them.
    let end = runEnd(tail, 0, (c) => '/?#"`<>'.includes(c) || isSpace(c));
    if (tail.slice(0, end).endsWith(':') && tail.startsWith('//', end)) end -= 1;
    const authority = tail.slice(0, end);
    const at = authority.lastIndexOf('@');
    out += at >= 0 ? MARK + authority.slice(at) : authority;
    rest = tail.slice(end);
  }
  return out + rest;
}

/** Length of what joins a key to its value at `from` in `lower`, or -1. See the Rust one. */
function keySeparator(lower: string, from: number): number {
  let j = runEnd(lower, from, (c) => !QUOTES.includes(c));
  j = runEnd(lower, j, (c) => !isSpace(c));
  if (lower.startsWith(':', j) || lower.startsWith('=', j)) j += 1;
  else if (lower.startsWith('%3a', j) || lower.startsWith('%3d', j)) j += 3;
  else return -1;
  j = runEnd(lower, j, (c) => !isSpace(c));
  j = runEnd(lower, j, (c) => !QUOTES.includes(c));
  return j - from;
}

/** Start and end of the credential after an auth scheme at `i`, or undefined. */
function credential(text: string, lower: string, i: number): [number, number] | undefined {
  const scheme = SCHEMES.find((s) => lower.startsWith(s, i));
  if (scheme === undefined) return undefined;
  const after = i + scheme.length;
  const blank = ENCODED_BLANKS.find((b) => lower.startsWith(b, after));
  const encoded = blank !== undefined;
  const sep = encoded ? blank.length : runEnd(text, after, (c) => !isSpace(c)) - after;
  if (sep === 0) return undefined;
  const start = runEnd(text, after + sep, (c) => !QUOTES.includes(c));
  const end = valueRunEnd(text, lower, start, (c) => isSpace(c) || CLOSE.includes(c) || (encoded && '&#'.includes(c)));
  return [start, end];
}

/** Start of the value of a secret key at `i` (after its separator), or -1. */
function keyValueStart(text: string, lower: string, i: number): number {
  const boundary = i === 0 || !/[A-Za-z0-9]/.test(text.charAt(i - 1));
  for (const [key, suffix] of KEYS) {
    if (!lower.startsWith(key, i) || !(boundary || suffix)) continue;
    const sep = keySeparator(lower, i + key.length);
    if (sep >= 0) return i + key.length + sep;
  }
  return -1;
}

/**
 * End of a value from `start`: the first character `stop` matches, or where a secret key or an
 * auth scheme starts, with its separator (values glued together, `a=1;password=2`).
 */
function valueRunEnd(text: string, lower: string, start: number, stop: (c: string) => boolean): number {
  const scheme = (j: number): boolean =>
    SCHEMES.some(
      (s) =>
        lower.startsWith(s, j) &&
        (isSpace(lower.charAt(j + s.length)) || ENCODED_BLANKS.some((b) => lower.startsWith(b, j + s.length))),
    ) && schemeMayStart(text, lower, j);
  for (let j = start; j < text.length; j++) {
    if (stop(text.charAt(j)) || keyValueStart(text, lower, j) >= 0 || scheme(j)) return j;
  }
  return text.length;
}

/** Whether an auth scheme may start at `i`: after a non-alphanumeric character or an encoded blank. */
function schemeMayStart(text: string, lower: string, i: number): boolean {
  return i === 0 || !/[A-Za-z0-9]/.test(text.charAt(i - 1)) || ENCODED_BLANKS.some((b) => lower.endsWith(b, i));
}

/**
 * End of the line from `from`. When the line ends with an auth scheme (`… Bearer`), the
 * credential on the next line goes too, and the rest of that line.
 */
function lineEnd(text: string, lower: string, from: number): number {
  for (;;) {
    const end = runEnd(text, from, (c) => c === '\n' || c === '\r');
    let last = end;
    while (last > from && isSpace(text.charAt(last - 1))) last -= 1;
    const scheme = SCHEMES.find((s) => last - s.length >= from && lower.startsWith(s, last - s.length));
    const at = scheme === undefined ? -1 : last - scheme.length;
    const found = at >= 0 && schemeMayStart(text, lower, at) ? credential(text, lower, at) : undefined;
    if (found === undefined || found[1] <= end) return end;
    from = found[1];
  }
}

/** `end`, or the end of the line when the value from `start` holds the word `Authorization`. */
function valueEnd(text: string, lower: string, start: number, end: number): number {
  return lower.slice(start, end).includes(AUTHORIZATION) ? lineEnd(text, lower, end) : end;
}

function redactSchemes(text: string): string {
  // ASCII-only lowering keeps every index the same as in `text`.
  const lower = text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  let out = '';
  let i = 0;
  while (i < text.length) {
    const boundary = i === 0 || !/[A-Za-z0-9]/.test(text.charAt(i - 1));
    if (lower.startsWith(AUTHORIZATION, i) && (boundary || keySeparator(lower, i + AUTHORIZATION.length) >= 0)) {
      // Header name, in any form: drop everything up to the end of the line.
      out += `Authorization: ${MARK}`;
      i = lineEnd(text, lower, i);
      continue;
    }
    if (schemeMayStart(text, lower, i)) {
      const found = credential(text, lower, i);
      if (found !== undefined) {
        out += text.slice(i, found[0]) + MARK;
        i = valueEnd(text, lower, found[0], found[1]);
        continue;
      }
    }
    const value = keyValueStart(text, lower, i);
    if (value >= 0) {
      // A value that is itself a scheme and credential (`"token": "Bearer …"`) ends with
      // the credential.
      const [start, end] = credential(text, lower, value) ?? [
        value,
        valueRunEnd(text, lower, value, (c) => isSpace(c) || CLOSE.includes(c) || '&#'.includes(c)),
      ];
      out += text.slice(i, start) + MARK;
      i = valueEnd(text, lower, start, end);
      continue;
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

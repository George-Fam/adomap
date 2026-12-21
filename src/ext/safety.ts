import type { AppError } from '../api/generated/AppError';

const MAX_MESSAGE = 300;
const MARK = '<redacted>';
const SCHEMES = ['basic', 'bearer', 'negotiate', 'ntlm'];
const ENCODED_BLANKS = ['%20', '%09', '%0a', '%0d', '+', '%2b'];
// Tuple is [key, allowSuffix] so "accesstoken" matches but "compat" does not.
const KEYS: [string, boolean][] = [
  ['token', true],
  ['password', true],
  ['secret', true],
  ['apikey', true],
  ['api_key', true],
  ['api-key', true],
  ['pat', false],
];
const QUOTES = '"\'`\\';
const CLOSE = '"\'`';
const AUTHORIZATION = 'authorization';

// Mirrors adomap-core's redact (verified by testdata/redaction.json); cannot use wasm because host errors happen before the bridge loads.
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

// Matches Rust char::is_whitespace.
const isSpace = (c: string): boolean => /\p{White_Space}/u.test(c);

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
    // Do not stop at ' or , because URL userinfo may contain them.
    let end = runEnd(tail, 0, (c) => '/?#"`<>'.includes(c) || isSpace(c));
    if (tail.slice(0, end).endsWith(':') && tail.startsWith('//', end)) end -= 1;
    const authority = tail.slice(0, end);
    const at = authority.lastIndexOf('@');
    out += at >= 0 ? MARK + authority.slice(at) : authority;
    rest = tail.slice(end);
  }
  return out + rest;
}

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

function keyValueStart(text: string, lower: string, i: number): number {
  const boundary = i === 0 || !/[A-Za-z0-9]/.test(text.charAt(i - 1));
  for (const [key, suffix] of KEYS) {
    if (!lower.startsWith(key, i) || !(boundary || suffix)) continue;
    const sep = keySeparator(lower, i + key.length);
    if (sep >= 0) return i + key.length + sep;
  }
  return -1;
}

// Stops at a new secret key or auth scheme too, handling glued values like a=1;password=2.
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

function schemeMayStart(text: string, lower: string, i: number): boolean {
  return i === 0 || !/[A-Za-z0-9]/.test(text.charAt(i - 1)) || ENCODED_BLANKS.some((b) => lower.endsWith(b, i));
}

// Extends past line breaks when a line ends with an auth scheme whose credential wraps to the next line.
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
      // Handles values that are themselves a scheme and credential (e.g. "token": "Bearer ...").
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

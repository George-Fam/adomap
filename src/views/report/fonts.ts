import bold from './fonts/NotoSans-Bold.ttf?inline';
import regular from './fonts/NotoSans-Regular.ttf?inline';
import type { ReportData } from './data';

// Noto Sans 2.015 (SIL Open Font License 1.1, fonts/OFL.txt), cut to Latin, Greek and Cyrillic with
// pyftsubset --no-hinting --layout-features=kern,mark,mkmk,ccmp,locl. Inline, because the content policy of the
// desktop app lets the page fetch nothing, not even its own files.
const base64 = (url: string): string => url.slice(url.indexOf(',') + 1);

export const FONT_FILES = { 'NotoSans-Regular.ttf': base64(regular), 'NotoSans-Bold.ttf': base64(bold) };

export function fontBytes(name: keyof typeof FONT_FILES): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(FONT_FILES[name]), (c) => c.charCodeAt(0));
}

// Reads the font's own character table (cmap, format 4), so the answer cannot differ from the file that is shipped.
function readCharacters(font: Uint8Array<ArrayBuffer>): Set<number> {
  const v = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const tag = (at: number): string => String.fromCharCode(...font.subarray(at, at + 4));
  const out = new Set<number>();
  const tables = Array.from({ length: v.getUint16(4) }, (_, i) => 12 + 16 * i);
  const cmap = tables.find((at) => tag(at) === 'cmap');
  if (cmap === undefined) return out;
  const start = v.getUint32(cmap + 8);
  for (let i = 0; i < v.getUint16(start + 2); i++) {
    const sub = start + v.getUint32(start + 4 + 8 * i + 4);
    if (v.getUint16(sub) !== 4) continue;
    const segments = v.getUint16(sub + 6) / 2;
    for (let k = 0; k < segments; k++) {
      const end = v.getUint16(sub + 14 + 2 * k);
      const first = v.getUint16(sub + 16 + 2 * (segments + k));
      for (let c = first; c <= end && c < 0xffff; c++) out.add(c);
    }
  }
  return out;
}

let characters: Set<number> | null = null;

// True when the file would show nothing for a character of `text`.
function hasUnknown(text: string): boolean {
  const known = (characters ??= readCharacters(fontBytes('NotoSans-Regular.ttf')));
  return [...text].some((c) => !known.has(c.codePointAt(0) ?? 0));
}

// Null when the font has every character of the report.
export function lettersText(data: ReportData): string | null {
  if (!hasUnknown(JSON.stringify(data))) return null;
  const titles = [...data.decisions.rows, ...data.items.rows].filter((r) => hasUnknown(r.title)).map((r) => r.id);
  const ids = [...new Set(titles)];
  const more = ids.length > 3 ? ` and ${ids.length - 3} more` : '';
  const where =
    ids.length > 0
      ? ` Look at the title of ${ids
          .slice(0, 3)
          .map((id) => `#${id}`)
          .join(', ')}${more}.`
      : '';
  return `The report has letters for Latin, Greek and Cyrillic only. Other characters, such as emoji, are left blank.${where}`;
}

const latin1 = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
};

async function unpacked(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Two bytes per character, as PDF writes text that is not plain ASCII.
const utf16 = (hex: string): string =>
  (hex.match(/.{4}/g) ?? []).map((h) => String.fromCharCode(parseInt(h, 16))).join('');

// The text of each page of a PDF made by pdfmake, without spaces: words are placed one by one and hold no space.
// `raw` is all the file holds with every stream unpacked, metadata included.
export async function pdfText(pdf: Uint8Array<ArrayBuffer>): Promise<{ pages: string[]; raw: string }> {
  const text = latin1(pdf);
  const objects = new Map<number, { head: string; body: string }>();
  for (const m of text.matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    const [whole, id = '', all = ''] = m;
    const at = all.indexOf('stream\n');
    const head = at < 0 ? all : all.slice(0, at);
    const start = m.index + whole.indexOf(all) + at + 'stream\n'.length;
    const bytes = pdf.slice(start, start + Number(/\/Length (\d+)/.exec(head)?.[1] ?? 0));
    const body = at < 0 ? '' : latin1(head.includes('FlateDecode') ? await unpacked(bytes) : bytes);
    objects.set(Number(id), { head, body });
  }
  const ref = (head: string, key: string): number => Number(new RegExp(`/${key} (\\d+) 0 R`).exec(head)?.[1] ?? -1);
  const fonts = new Map<number, Map<number, string>>();
  for (const [id, o] of objects) {
    const map = objects.get(ref(o.head, 'ToUnicode'))?.body;
    if (!map) continue;
    const glyphs = new Map<number, string>();
    for (const [, first = '', list = ''] of map.matchAll(/<(\w+)> <\w+> \[([^\]]*)\]/g))
      [...list.matchAll(/<([\w ]*)>/g)].forEach((g, i) =>
        glyphs.set(parseInt(first, 16) + i, utf16((g[1] ?? '').replace(/ /g, ''))),
      );
    fonts.set(id, glyphs);
  }
  const read = (o: { head: string }): string => {
    const resources = objects.get(ref(o.head, 'Resources'))?.head ?? o.head;
    const content = objects.get(ref(o.head, 'Contents'))?.body ?? '';
    let font: Map<number, string> | undefined;
    let out = '';
    for (const t of content.matchAll(/\/(F\w+) [\d.]+ Tf|\[([^\]]*)\] TJ/g)) {
      if (t[1]) font = fonts.get(ref(resources, t[1]));
      for (const h of (t[2] ?? '').matchAll(/<(\w+)>/g))
        for (const g of (h[1] ?? '').match(/.{4}/g) ?? []) out += font?.get(parseInt(g, 16)) ?? '\u0000';
    }
    return out.replace(/ /g, '');
  };
  const pages = [...objects.values()].filter((o) => /\/Type \/Page\n/.test(o.head)).map(read);
  const raw = [...objects.values()].map((o) => `${o.head}\n${o.body}`).join('\n') + text.slice(-2000);
  return { pages, raw };
}

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';
import { rustCratesText } from './rustCrates.js';

// THIRD_PARTY_LICENSES.txt for a bundle: the licence of every npm package and font that ends up in it, which their
// licences ask to ship with it. Used by the extension, the desktop page and adomap-mcp. `rust` (rustCrates.js) adds
// the crates of the programs or the wasm the bundle ships with.
const TEXTS = join(dirname(fileURLToPath(import.meta.url)), 'texts');
// Module ids use `/` on every platform once normalised, Windows included.
const NM = '/node_modules/';
const LINE = '-'.repeat(72);

function packageDir(id) {
  const at = id.lastIndexOf(NM);
  if (at < 0) return null;
  const [scope, name] = id.slice(at + NM.length).split('/');
  return id.slice(0, at + NM.length) + (scope.startsWith('@') ? `${scope}/${name}` : scope);
}

// pdfmake ships one file with other packages inside. Its source map names them all, also those that are not installed.
function insidePdfmake(dir) {
  const { sources } = JSON.parse(readFileSync(join(dir, 'build', 'pdfmake.js.map'), 'utf8'));
  const names = sources.flatMap((s) => packageDir(`/${s}`)?.split(NM).pop() ?? []);
  return [...new Set(names)].map((name) => join(dir, '..', name));
}

function licenceOf(dir) {
  const name = normalizePath(dir).split(NM).pop();
  const meta = existsSync(join(dir, 'package.json'))
    ? JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    : null;
  const files = meta ? readdirSync(dir).filter((f) => /^(licen[cs]e|copying)([.-]|$)/i.test(f)) : [];
  const kept = join(TEXTS, `${name.replace('/', '__')}.txt`);
  if (files.length === 0 && !existsSync(kept)) return { missing: kept };
  const texts = files.length > 0 ? files.map((f) => join(dir, f)) : [kept];
  const repo = typeof meta?.repository === 'string' ? meta.repository : meta?.repository?.url;
  const head = meta ? `${name}@${meta.version} (${meta.license ?? 'see below'})` : `${name} (inside pdfmake)`;
  return `${head}${repo ? `\nSource: ${repo}` : ''}\n\n${texts.map((t) => readFileSync(t, 'utf8').trim()).join('\n\n')}\n`;
}

export function thirdPartyLicenses(product, rust) {
  return {
    name: 'adomap-licenses',
    apply: 'build',
    generateBundle(_options, bundle) {
      const ids = Object.values(bundle).flatMap((c) => (c.type === 'chunk' ? c.moduleIds.map(normalizePath) : []));
      const dirs = new Set(ids.flatMap((id) => packageDir(id) ?? []));
      for (const dir of [...dirs])
        if (dir.endsWith(`${NM}pdfmake`)) for (const d of insidePdfmake(dir)) dirs.add(normalizePath(d));
      const fonts = new Set(ids.flatMap((id) => (/\.ttf(\?|$)/.test(id) ? join(dirname(id), 'OFL.txt') : [])));
      const packages = [...dirs].sort().map(licenceOf);
      const missing = packages.flatMap((p) => p.missing ?? []);
      if (missing.length > 0) this.error(`No licence text in these packages. Add one as:\n${missing.join('\n')}`);
      const parts = [
        ...packages,
        ...[...fonts].map(
          (f) => `Noto Sans, the font of the PDF report (OFL-1.1)\n\n${readFileSync(f, 'utf8').trim()}\n`,
        ),
        ...(rust ? [rustCratesText(rust())] : []),
      ];
      const source = `${product} bundles these packages${rust ? ', and the Rust crates listed at the end' : ''}.\n\n${parts.join(`\n${LINE}\n\n`)}`;
      this.emitFile({ type: 'asset', fileName: 'THIRD_PARTY_LICENSES.txt', source });
    },
  };
}

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// The licences of the Rust crates compiled into a program or the extension's wasm, for THIRD_PARTY_LICENSES.txt.
// Made at every build from Cargo.lock and the crate sources in cargo's registry folder. It reads only crates the build
// of that target needs too, so it adds no download, and a crate update needs no work. scripts/licenses/checkCrates.js
// runs it for every release target (scripts/ci-checks.sh).
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const LINE = '-'.repeat(72);

const UNIVERSAL = { 'universal-apple-darwin': ['aarch64-apple-darwin', 'x86_64-apple-darwin'] };
const host = () => /^host: (.+)$/m.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))[1];

// Every package holds both programs.
const PROGRAMS = [
  // The feature `tauri build` turns on.
  { crate: 'adomap', args: ['--features', 'custom-protocol'] },
  { crate: 'adomap-cli', args: [] },
];
// `target`: a Rust target or macOS's universal one. By default the one `tauri build` builds for, else this machine's.
export function desktop(target = process.env.TAURI_ENV_TARGET_TRIPLE ?? host()) {
  return { programs: PROGRAMS, targets: UNIVERSAL[target] ?? [target] };
}
export const extension = () => ({
  programs: [{ crate: 'adomap-wasm', args: [] }],
  targets: ['wasm32-unknown-unknown'],
});

const OURS = new Set(['adomap', 'adomap-app', 'adomap-cli', 'adomap-core', 'adomap-wasm']);

// Licences that fit GPL-3.0, the preferred one first where a crate offers a choice. A crate that needs any other stops
// the build. Each function tells whether a text, on one line, is that licence.
const REDISTRIBUTE = /Redistribution and use in source and binary forms/;
const NO_NAME = /Neither the name|The names? of .{1,80}may not be used/;
const MIT = /Permission is hereby granted, free of charge, to any person obtaining a copy of this software/;
const MIT_NOTICE = /The above copyright notice and this permission notice/i;
const ISC = /Permission to use, copy, modify, and(\/or)? distribute this software/;
const ISC_NOTICE = /provided that the above copyright notice/;
const FITS = {
  MIT: (t) => MIT.test(t) && MIT_NOTICE.test(t),
  'MIT-0': (t) => MIT.test(t) && !MIT_NOTICE.test(t),
  ISC: (t) => ISC.test(t) && ISC_NOTICE.test(t),
  '0BSD': (t) => ISC.test(t) && !ISC_NOTICE.test(t),
  'BSD-2-Clause': (t) => REDISTRIBUTE.test(t) && !NO_NAME.test(t),
  'BSD-3-Clause': (t) => REDISTRIBUTE.test(t) && NO_NAME.test(t),
  Zlib: (t) => /provided 'as-is', without any express or implied warranty/.test(t),
  'Unicode-3.0': (t) => /UNICODE LICENSE V3/.test(t),
  'Apache-2.0': (t) => /Apache License,? Version 2\.0, January 2004/.test(t),
  'CC0-1.0': (t) => /CC0 1\.0 Universal/.test(t),
  Unlicense: (t) => /free and unencumbered software released into the public domain/.test(t),
  'MPL-2.0': (t) => /Mozilla Public License,? Version 2\.0/i.test(t),
};

// Sources in a crate that are compiled only with a feature: their licence files count only then.
const OPTIONAL_DIRS = { 'libdbus-sys': { dir: 'vendor', feature: 'vendored' } };

// Above the standard text of a crate that ships none.
const FILLED_IN = `(The crate has no licence file. This is the standard text. We filled in the copyright line from the authors
field of the crate, or with "the authors of" and its name where that field is empty.)`;

const PREBUILT = /\.(lib|a|dll|so|dylib)$/i;
const LICENCE_FILE = /^((un)?licen[cs]e|copying|notice|copyright|patents)([._-]|$)/i;
const NOT_A_TEXT = /\.(rs|py|js|c|h|spdx)$/i;
// These add to the licence, whichever one is chosen.
const ALWAYS = /notice|copyright|third.?party|patents/i;

function cargo(args, cwd = ROOT) {
  return execFileSync('cargo', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

// The licences to follow for an SPDX expression (also the old `MIT/Apache-2.0`), or null when none of its choices fits.
// Of several choices: one whose text the crate holds, then the order of FITS.
function choose(expression, held) {
  const tokens = expression.replaceAll('/', ' OR ').match(/[()]|[^\s()]+/g) ?? [];
  const order = Object.keys(FITS);
  const cost = (ids) => ids.reduce((sum, id) => sum + order.indexOf(id) + (held.has(id) ? 0 : 100), 0);
  const list = (word, item, join) => {
    const items = [item()];
    while (tokens[0] === word) {
      tokens.shift();
      items.push(item());
    }
    return items.length === 1 ? items[0] : join(items);
  };
  const either = (items) => items.filter((i) => i !== null).sort((a, b) => cost(a) - cost(b))[0] ?? null;
  const all = (items) => (items.includes(null) ? null : [...new Set(items.flat())]);
  const one = () => {
    let id = tokens.shift();
    if (id === '(') {
      const inner = any();
      if (tokens.shift() !== ')') throw new Error(`cannot read the licence "${expression}"`);
      return inner;
    }
    if (tokens[0] === 'WITH') id += ` ${tokens.splice(0, 2).join(' ')}`;
    return id in FITS ? [id] : null;
  };
  const any = () => list('OR', () => list('AND', one, all), either);
  const chosen = any();
  if (tokens.length > 0) throw new Error(`cannot read the licence "${expression}"`);
  return chosen;
}

const read = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');

function filesIn(dir, skip, root = dir) {
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((f) => {
      const path = join(dir, f.name);
      if (!f.isDirectory()) return [path];
      return relative(root, path) === skip ? [] : filesIn(path, skip, root);
    });
}

// Where cargo unpacks the crates of crates.io. Not from `cargo metadata`: that one also wants the crates of tests and,
// without a filter, of every platform, and downloads them.
function sourceOf(crate) {
  const registry = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'registry', 'src');
  const dirs = existsSync(registry) ? readdirSync(registry).map((index) => join(registry, index, crate)) : [];
  return dirs.find((dir) => existsSync(join(dir, 'Cargo.toml')));
}

function authorsOf(dir) {
  const manifest = ['--manifest-path', join(dir, 'Cargo.toml')];
  const { packages } = JSON.parse(cargo(['metadata', '--no-deps', '--offline', '--format-version', '1', ...manifest]));
  return packages[0].authors.map((a) => a.split('<')[0].trim()).join(', ');
}

// The chosen licences and the texts of one crate, or a `problem`.
function licenceOf({ crate, version, expression, features }) {
  const name = `${crate} ${version}`;
  if (!expression) return { problem: `${name}: it names no licence` };
  const dir = sourceOf(`${crate}-${version}`);
  if (!dir) return { problem: `${name}: its source is not in cargo's registry folder` };
  const optional = OPTIONAL_DIRS[crate];
  const skip = optional && !features.has(optional.feature) ? optional.dir : null;
  const kept = join(HERE, 'texts', 'crates', `${crate}.txt`);
  const inside = filesIn(dir, skip);
  // A library someone else built can have a licence of its own, which the crate does not mention. Not .obj files:
  // those of aws-lc-sys are built from its own assembler sources.
  const library = inside.find((path) => PREBUILT.test(path));
  if (library && !existsSync(kept))
    return {
      problem: `${name}: it holds the built library ${relative(dir, library)}. Put the licence of it in ${kept}`,
    };
  const licences = inside.filter((path) => LICENCE_FILE.test(basename(path)) && !NOT_A_TEXT.test(path));
  const files = [...licences, ...(existsSync(kept) ? [kept] : [])].map((path) => {
    const text = read(path).replace(/^\s*\n|\s+$/g, '');
    const flat = text.replace(/^\s*\/\/ ?/gm, '').replace(/\s+/g, ' ');
    const ids = Object.keys(FITS).filter((id) => FITS[id](flat));
    // Another choice of the crate, which we do not take, can be left out. Files of a part of it cannot.
    const choice = dirname(path) === dir && !ALWAYS.test(relative(dir, path));
    return { text, ids, choice };
  });
  const held = new Set(files.filter((f) => f.choice).flatMap((f) => f.ids));
  const chosen = choose(expression, held);
  if (!chosen) return { problem: `${name}: "${expression}" is not in the list of licences that fit GPL-3.0` };

  const texts = files
    .filter((f) => !f.choice || f.ids.length === 0 || f.ids.some((id) => chosen.includes(id)))
    .map((f) => f.text);
  for (const id of chosen.filter((id) => !held.has(id))) {
    const standard = join(HERE, 'texts', 'standard', `${id}.txt`);
    if (!existsSync(standard)) return { problem: `${name}: it has no text of ${id}, and there is no ${standard}` };
    const holders = authorsOf(dir) || `the authors of ${crate}`;
    texts.push(
      `${FILLED_IN}\n\n${read(standard)
        .trim()
        .replace('{holders}', () => holders)}`,
    );
  }
  return {
    name,
    expression,
    chosen,
    source: `https://crates.io/crates/${crate}/${version}`,
    texts: [...new Set(texts)],
  };
}

// `dir`: the checkout to look in, when it is not ours. `ours`: its own crates, which are left out.
export function rustCrates({ programs, targets, dir = ROOT, ours = OURS }) {
  const found = new Map();
  for (const { crate: program, args } of programs)
    for (const target of targets) {
      const tree = ['tree', '--locked', '-p', program, ...args, '--target', target, '-e', 'normal,no-proc-macro'];
      for (const line of cargo([...tree, '--prefix', 'none', '--format', '{p}|{l}|{f}'], dir)
        .split('\n')
        .filter(Boolean)) {
        const [, crate, version, from, expression, features] = /^(\S+) v(\S+)(?: \((.*)\))?\|(.*)\|(\S*)/.exec(line);
        if (ours.has(crate) && from) continue;
        const name = `${crate} ${version}`;
        if (from)
          throw new Error(`${name} comes from ${from}, not from crates.io: rustCrates.js cannot read its licence`);
        const entry = found.get(name) ?? { crate, version, expression, features: new Set(), in: new Set() };
        entry.in.add(program);
        for (const f of features.split(',')) entry.features.add(f);
        found.set(name, entry);
      }
    }
  const crates = [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, c]) => ({ ...licenceOf(c), in: [...c.in] }));
  const problems = crates.flatMap((c) => c.problem ?? []);
  if (problems.length > 0)
    throw new Error(`Rust crates whose licence needs a look (scripts/licenses/rustCrates.js):\n${problems.join('\n')}`);
  return crates;
}

export function rustCratesText(spec) {
  const crates = rustCrates(spec);
  const rows = crates.map(({ name, expression, chosen, source, in: programs }) => {
    const used = chosen.join(' AND ');
    const licence = used === expression ? used : `${used} (of: ${expression})`;
    const where = spec.programs.length > 1 ? ` | ${programs.join(', ')}` : '';
    return `${name} | ${licence}${where} | ${source}`;
  });
  const byText = new Map();
  for (const { name, texts } of crates) for (const text of texts) byText.set(text, [...(byText.get(text) ?? []), name]);
  const texts = [...byText].map(([text, names]) => `${names.join(', ')}:\n\n${text}\n`);
  const columns = `crate version | licence${spec.programs.length > 1 ? ' | program' : ''} | source`;
  return `Rust crates compiled into ${spec.programs.map((p) => p.crate).join(' and ')} for ${spec.targets.join(' and ')}.
Where a crate offers a choice of licences, the one before "(of: ...)" is used. The texts follow the list.

${columns}
${[rows.join('\n') + '\n', ...texts].join(`\n${LINE}\n\n`)}`;
}

#!/usr/bin/env python3
"""Writes resvg-wasm-crates.txt: the Rust crates compiled into @resvg/resvg-wasm's index_bg.wasm,
with their licences, which the npm package does not ship.

resvg-js keeps no Cargo.lock in git, so the versions are rebuilt:
1. Cargo.toml of resvg-js at the tag of the release (git clone --branch v<version>), copied into
   WORK with an empty src/lib.rs, and resolved with `cargo generate-lockfile` (its [patch] git
   dependencies included).
2. Each crate pinned (`cargo update --precise`) to the version named in the wasm's own panic paths
   (`registry/src/.../<crate>-<version>/`), else to the newest semver-compatible version published
   on crates.io before the npm release (crates.io API, `created_at`). Repeated until nothing moves.
3. The crates `cargo tree --target wasm32-unknown-unknown -e normal,no-proc-macro` lists, each with
   its licence expression and the licence files of its source (deduplicated).
A git dependency's branch is pinned by hand when the wasm names its commit (see PIN_GIT).

Usage: resvg-wasm-crates.py <resvg-js checkout at the tag> <index_bg.wasm> <npm publish time,
YYYY-MM-DDTHH:MM:SS> <empty work dir> <output file>. Needs cargo, strings and network access.
Never run it from inside the checkout: it only reads its Cargo.toml.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request

# Git dependencies whose branch moved since the release: (crate, commit the wasm names).
PIN_GIT = [('woff2', '88cce4cd07da2c3f35839068c6f73672700cfc8b')]

checkout, wasm, cutoff, work, out_file = sys.argv[1:6]
manifest = os.path.join(work, 'Cargo.toml')
os.makedirs(os.path.join(work, 'src'), exist_ok=True)
shutil.copy(os.path.join(checkout, 'Cargo.toml'), manifest)
open(os.path.join(work, 'src', 'lib.rs'), 'w').close()


def cargo(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(['cargo', *args, '--manifest-path', manifest], capture_output=True, text=True, cwd=work)


cargo('generate-lockfile')
for name, rev in PIN_GIT:
    cargo('update', '-p', name, '--precise', rev)

strings = subprocess.run(['strings', '-n', '6', wasm], capture_output=True, text=True).stdout
in_wasm: dict[str, set[str]] = {}
for m in re.finditer(r'registry/src/[^/]+/([A-Za-z0-9_-]+?)-(\d+\.\d+\.\d+)/', strings):
    in_wasm.setdefault(m[1], set()).add(m[2])

published: dict[str, list[tuple[str, str]]] = {}


def versions(name: str) -> list[tuple[str, str]]:
    if name not in published:
        req = urllib.request.Request(
            f'https://crates.io/api/v1/crates/{name}/versions', headers={'User-Agent': 'licence-notices-script'}
        )
        data = json.load(urllib.request.urlopen(req))
        published[name] = [(v['num'], v['created_at']) for v in data['versions']]
        time.sleep(1)
    return published[name]


def key(v: str) -> tuple[int, ...]:
    return tuple(int(x) for x in re.match(r'(\d+)\.(\d+)\.(\d+)', v).groups())


def compatible(a: str, b: str) -> bool:
    ka, kb = key(a), key(b)
    return ka[0] == kb[0] and (ka[0] != 0 or ka[1] == kb[1])


def tree() -> list[tuple[str, str, str]]:
    """(name, version, source) of each crate compiled for wasm32, proc-macros and their deps aside."""
    text = cargo('tree', '--target', 'wasm32-unknown-unknown', '-e', 'normal,no-proc-macro', '--prefix', 'none',
                 '--format', '{p}').stdout
    found = set()
    for line in text.splitlines():
        m = re.match(r'(\S+) v(\S+)(?: \(([^)]*)\))?', line.replace(' (*)', ''))
        if m and m[1] != 'resvg-js':
            found.add((m[1], m[2], m[3] or 'crates.io'))
    return sorted(found)


for _ in range(10):
    moved = False
    for name, cur, source in tree():
        if source != 'crates.io':
            continue
        want = next((v for v in in_wasm.get(name, ()) if compatible(v, cur)), None)
        if want is None:
            ok = [v for v, t in versions(name) if t[:19] <= cutoff and compatible(v, cur) and '-' not in v]
            want = max(ok, key=key) if ok else None
        if want and want != cur:
            moved |= cargo('update', '-p', f'{name}@{cur}', '--precise', want).returncode == 0
    if not moved:
        break

cargo('fetch', '--target', 'wasm32-unknown-unknown')
meta = json.loads(cargo('metadata', '--format-version', '1').stdout)
by_id = {(p['name'], p['version']): p for p in meta['packages']}
crates = tree()
late = [f'{n} {v}' for n, v, s in crates if s == 'crates.io' and dict(versions(n)).get(v, '9')[:19] > cutoff]
if late:
    sys.exit(f'published after the release: {", ".join(late)}')

texts: dict[str, list[str]] = {}
rows = []
for name, version, source in crates:
    p = by_id[(name, version)]
    rows.append(f'{name} {version} | {p.get("license") or "see licence file"} | {source}')
    d = os.path.dirname(p['manifest_path'])
    files = sorted(f for f in os.listdir(d) if re.match(r'(?i)^(licen[cs]e|copying|notice)', f))
    if not files:
        authors = ', '.join(p.get('authors') or []) or 'its authors'
        texts.setdefault(
            f'(No licence file in the crate. Licence: {p.get("license")}, by {authors}; source: '
            f'{p.get("repository") or "crates.io"}. The standard text of that licence is in this file, with another crate.)',
            [],
        ).append(f'{name} {version}')
        continue
    for f in files:
        texts.setdefault(open(os.path.join(d, f), encoding='utf-8', errors='replace').read().strip(), []).append(
            f'{name} {version} ({f})'
        )

rule = '-' * 72
with open(out_file, 'w', encoding='utf-8') as out:
    out.write(
        'Rust crates compiled into dist/resvg.wasm (index_bg.wasm of @resvg/resvg-wasm), with their licences.\n'
        'Generated by licenses/resvg-wasm-crates.py from resvg-js (https://github.com/yisibl/resvg-js) at the\n'
        f'release tag, versions as of the npm release ({cutoff}Z) and as named in the wasm itself.\n'
        'resvg-js itself, resvg and usvg are MPL-2.0 (dist/THIRD_PARTY_LICENSES.txt; source at the repositories below).\n\n'
        'crate version | licence | source\n'
    )
    out.write('\n'.join(rows) + '\n')
    for text, owners in texts.items():
        out.write(f'\n{rule}\n\n{", ".join(owners)}:\n\n{text}\n')
print(f'{len(crates)} crates, {len(texts)} distinct licence texts -> {out_file}')

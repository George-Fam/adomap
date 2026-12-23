#!/usr/bin/env node
// Tauri puts a ready-made libgsttauriasset.so into every .deb and .rpm. Its Rust crates are not in our Cargo.lock, so
// their licence texts are kept in texts/libgsttauriasset.txt, which src-tauri/tauri.adomap-cli.conf.json packs beside it.
//   gstPlugin.js              stops when the Tauri CLI in node_modules packs another file (scripts/ci-checks.sh)
//   gstPlugin.js <arch> <so>  the same for a file taken from a package (scripts/release/collect.sh)
//   gstPlugin.js write        writes the texts for TAG. Needs git, cargo and the network.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rustCratesText } from './rustCrates.js';

const REPO = 'https://github.com/tauri-apps/tauri-gstreamer-plugin';
const TAG = 'gst-plugin-tauri-v0.0.2';
// The files of that release.
const FILES = {
  x64: { size: 194696, sha256: '7e94585bd146e20022df4fee574f10967840bae9ded3b5099a13b182cdb0d2f8' },
  arm64: { size: 198520, sha256: '7b80b57e5bcb8b806fd620ca879d52ccdd9a4d65a196918ad9b0ea8feffb8e5a' },
};

const HERE = dirname(fileURLToPath(import.meta.url));
const TEXTS = join(HERE, 'texts', 'libgsttauriasset.txt');
const CLI = join(HERE, '..', '..', 'node_modules', '@tauri-apps');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

const TO_DO = `The licence texts in scripts/licenses/texts/libgsttauriasset.txt are for ${TAG}. To go on:
1. Find the new version: crates/tauri-bundler/src/bundle/linux/gst_plugin.rs (or gst-plugin/README.md beside it) in
   https://github.com/tauri-apps/tauri, at the tag tauri-cli-v<version of @tauri-apps/cli in package-lock.json>.
2. Put its tag, and the size and SHA-256 of both files of ${REPO}/releases, into
   scripts/licenses/gstPlugin.js (TAG and FILES).
3. Run: node scripts/licenses/gstPlugin.js write
4. Commit both files, merge, and start the release again.
If Tauri no longer packs the file: delete gstPlugin.js, the text and their uses (git grep -i gstPlugin, and
libgsttauriasset in src-tauri/tauri.adomap-cli.conf.json).`;

function stop(what) {
  const text = `${what}\n${TO_DO}`;
  // GitHub shows only the first line of an error, unless the line breaks are escaped.
  console.error(process.env.GITHUB_ACTIONS ? `::error::${text.replaceAll('\n', '%0A')}` : text);
  process.exit(1);
}

// CLI 2.13.0 downloads the file and holds its SHA-256. Later ones hold the file itself.
function holds(cli, { size, sha256: want }) {
  if (cli.includes(want.toUpperCase())) return true;
  for (let at = cli.indexOf('\x7fELF'); at >= 0; at = cli.indexOf('\x7fELF', at + 1))
    if (sha256(cli.subarray(at, at + size)) === want) return true;
  return false;
}

function checkCli() {
  const dirs = existsSync(CLI) ? readdirSync(CLI).filter((d) => d.startsWith('cli-linux-')) : [];
  if (dirs.length === 0) return console.log('licences: no Tauri CLI for Linux here, libgsttauriasset.so not checked');
  for (const dir of dirs) {
    const { version } = JSON.parse(readFileSync(join(CLI, dir, 'package.json'), 'utf8'));
    const cli = readFileSync(
      join(
        CLI,
        dir,
        readdirSync(join(CLI, dir)).find((f) => f.endsWith('.node')),
      ),
    );
    for (const [arch, file] of Object.entries(FILES))
      if (!holds(cli, file)) stop(`Tauri CLI ${version} does not pack the libgsttauriasset.so (${arch}) we know.`);
  }
  console.log(`licences: libgsttauriasset.so is still ${TAG}`);
}

function checkFile(arch, path) {
  const found = sha256(readFileSync(path));
  if (found !== FILES[arch].sha256)
    stop(`The libgsttauriasset.so (${arch}) in the package is not the one we know: SHA-256 ${found}.`);
}

function write() {
  const dir = mkdtempSync(join(tmpdir(), 'gst-plugin-'));
  try {
    execFileSync('git', ['-c', 'advice.detachedHead=false', 'clone', '-q', '--depth', '1', '--branch', TAG, REPO, dir]);
    // Its Cargo.lock can still name the version before: this corrects that line and no other crate.
    execFileSync('cargo', ['update', '--workspace', '--quiet'], { cwd: dir, stdio: 'inherit' });
    const crate = 'gst-plugin-tauri';
    const targets = ['x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu'];
    const crates = rustCratesText({ programs: [{ crate, args: [] }], targets, dir, ours: new Set([crate]) });
    const own = readFileSync(join(dir, 'LICENSE-MIT'), 'utf8').trim();
    writeFileSync(
      TEXTS,
      `libgsttauriasset.so in this folder is made by the Tauri project (${REPO}, ${TAG}).\nIt is used here under the MIT licence:\n\n${own}\n\n${'-'.repeat(72)}\n\n${crates}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [first, second] = process.argv.slice(2);
if (first === 'write') write();
else if (first) checkFile(first, second);
else checkCli();

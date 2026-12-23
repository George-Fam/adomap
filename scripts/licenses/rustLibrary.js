#!/usr/bin/env node
// Copies the licences of Rust's standard library, which is part of every program and of the wasm, from the Rust
// toolchain that builds them: rustLibrary.js <folder>. rustup installs the file, some Linux distributions do not: then
// a release build stops, and a local one goes on with a note in its place.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = 'COPYRIGHT-library.html';
const folder = process.argv[2];
if (!folder) {
  console.error('usage: scripts/licenses/rustLibrary.js <folder>');
  process.exit(2);
}
const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim();
const source = join(sysroot, 'share', 'doc', 'rust', NAME);
mkdirSync(folder, { recursive: true });
if (existsSync(source)) {
  copyFileSync(source, join(folder, NAME));
} else if (process.env.GITHUB_ACTIONS) {
  // The release is built there only.
  console.error(`::error::${source} is missing: the package would lack the licences of Rust's standard library.`);
  process.exit(1);
} else {
  console.warn(`warning: ${source} is missing. This package gets a note instead: do not publish it.`);
  writeFileSync(
    join(folder, NAME),
    "<p>Not for release: the Rust toolchain of this build has no licence file for Rust's standard library.</p>\n",
  );
}

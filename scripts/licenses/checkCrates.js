#!/usr/bin/env node
// Stops when a Rust crate of any package we release has a licence that does not fit GPL-3.0, no licence or no text.
// scripts/ci-checks.sh runs it, so that this shows in the pull request of an update and not in a release build.
import { desktop, extension, rustCrates } from './rustCrates.js';

// The targets of .github/workflows/release.yml.
const TARGETS = [
  'x86_64-unknown-linux-gnu',
  'aarch64-unknown-linux-gnu',
  'x86_64-pc-windows-msvc',
  'aarch64-pc-windows-msvc',
  'universal-apple-darwin',
];

const specs = [...TARGETS.map((t) => [t, desktop(t)]), ['web extension', extension()]];
try {
  for (const [name, spec] of specs) console.log(`licences: ${name}: ${rustCrates(spec).length} Rust crates`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

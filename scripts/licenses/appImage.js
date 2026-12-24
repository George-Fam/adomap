#!/usr/bin/env node
// The AppImage holds libraries of the Ubuntu machine that builds it. linuxdeploy adds the copyright file of most of
// their packages, but not the licence texts these files point to, and nothing about where the sources are.
//   appImage.js stage <folder>  collects the rest. src-tauri/tauri.adomap-cli.conf.json packs the folder as /usr.
//   appImage.js check <image>   stops when something is still missing (scripts/release/collect.sh)
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

const RELEASE = process.env.GITHUB_ACTIONS;
const TEXTS = '/usr/share/common-licenses';
const NOTE = 'lib/adomap/SYSTEM-LIBRARIES.txt';

function run(command, args) {
  // Not execFileSync: dpkg-query and ldd fail when one of many files is unknown, and still print the others.
  const { error, stdout } = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (error) throw error;
  return stdout;
}

function stop(what) {
  // GitHub shows only the first line of an error, unless the line breaks are escaped.
  console.error(RELEASE ? `::error::${what.replaceAll('\n', '%0A')}` : what);
  process.exit(1);
}

const filesIn = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => join(f.parentPath, f.name))
    : [];

// file -> package. Some packages still name their files as before /lib became a link to /usr/lib.
function packagesOf(files) {
  const paths = files.flatMap((f) => [f, f.replace(/^\/usr\/lib/, '/lib')]);
  const found = new Map();
  for (const line of run('dpkg-query', ['-S', ...new Set(paths)]).split('\n')) {
    const [, name, path] = /^([^:,\s]+)[^/]*: (\/.*)$/.exec(line) ?? [];
    if (name) found.set(path.replace(/^\/lib/, '/usr/lib'), name);
  }
  return found;
}

const libFolder = () => `/usr/lib/${run('dpkg-architecture', ['-qDEB_HOST_MULTIARCH']).trim()}`;

// What Tauri's linuxdeploy-plugin-gtk.sh copies as whole folders, without their copyright files.
const folders = (lib) => [
  join(lib, 'gio', 'modules'),
  join(lib, 'girepository-1.0'),
  join(lib, 'gtk-3.0'),
  join(lib, 'gdk-pixbuf-2.0'),
  '/usr/share/glib-2.0/schemas',
];
// What the program and Tauri start from. Their dependencies follow with ldd.
const STARTS = [
  'webkit2gtk-4.1/WebKitNetworkProcess',
  'webkit2gtk-4.1/WebKitWebProcess',
  'webkit2gtk-4.1/injected-bundle/libwebkit2gtkinjectedbundle.so',
  'libwebkit2gtk-4.1.so.0',
  'libgtk-3.so.0',
  'librsvg-2.so.2',
  'libgssapi_krb5.so.2',
  'libdbus-1.so.3',
];

function stage(folder) {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(dirname(join(folder, NOTE)), { recursive: true });
  const os = existsSync('/etc/os-release') ? readFileSync('/etc/os-release', 'utf8') : '';
  if (!/^ID=ubuntu$/m.test(os) || !existsSync(TEXTS)) {
    const why = `this is not Ubuntu, or it has no ${TEXTS}`;
    if (RELEASE) stop(`The AppImage would lack licence texts of its system libraries: ${why}.`);
    console.warn(
      `warning: ${why}. An AppImage built here gets a note instead of the licence texts: do not publish it.`,
    );
    writeFileSync(join(folder, NOTE), 'Not for release: built without the licence texts of the system libraries.\n');
    return;
  }

  const lib = libFolder();
  const copied = folders(lib).flatMap(filesIn);
  const starts = STARTS.map((f) => join(lib, f)).filter((f) => existsSync(f));
  const needed = run('ldd', [...starts, ...copied.filter((f) => f.endsWith('.so'))]).matchAll(/=> (\/\S+)/g);
  const files = new Set([...copied, ...[...starts, ...[...needed].map((m) => m[1])].map((f) => realpathSync(f))]);
  const names = [...new Set(packagesOf([...files]).values())].sort();

  // One by one, because some are links to another: GPL to GPL-3.
  mkdirSync(join(folder, 'share', 'common-licenses'), { recursive: true });
  for (const name of readdirSync(TEXTS))
    copyFileSync(join(TEXTS, name), join(folder, 'share', 'common-licenses', name));
  const without = names.filter((name) => !existsSync(`/usr/share/doc/${name}/copyright`));
  if (without.length > 0) stop(`These packages have no copyright file in /usr/share/doc: ${without.join(', ')}`);
  for (const name of new Set(packagesOf(copied).values())) {
    mkdirSync(join(folder, 'share', 'doc', name), { recursive: true });
    copyFileSync(`/usr/share/doc/${name}/copyright`, join(folder, 'share', 'doc', name, 'copyright'));
  }

  const format = '${Package} ${Version} | ${source:Package} ${source:Version}\\n';
  const rows = run('dpkg-query', ['-W', '-f', format, ...names])
    .trimEnd()
    .split('\n');
  writeFileSync(join(folder, NOTE), note(/^VERSION_ID="?([\d.]+)/m.exec(os)[1], rows));
  console.log(`licences: ${names.length} Ubuntu packages listed for the AppImage`);
}

const note = (version, rows) => `System libraries in this AppImage

The libraries in usr/lib, with their modules, typelibs and settings schemas, are copies from packages of
Ubuntu ${version}. adomap did not compile them. Packing the AppImage changed two things in them:
- linuxdeploy set the folder where each library looks for other libraries (RUNPATH). That rewrites the dynamic section
  of the library and its tables of names, not its code.
- Tauri replaced "/usr" with "././" in the files whose name starts with libwebkit, so that they find their own files.

Licences: usr/share/doc/<package>/copyright. The licence texts these files point to in /usr/share/common-licenses are
in usr/share/common-licenses of this AppImage.

Sources: https://launchpad.net/ubuntu/+source/<source package>/<source version>, with the names and versions below.

The list has the packages that the libraries need on the machine that built the AppImage. Not all of them are inside,
because some libraries have to come from your own system. Those inside have a folder in usr/share/doc.

package version | source package and version
${rows.join('\n')}
`;

function check(image) {
  const dir = mkdtempSync(join(tmpdir(), 'appimage-'));
  const problems = [];
  try {
    // Runs the unpacker inside the file, not adomap: only for an AppImage this machine built itself.
    execFileSync(resolve(image), ['--appimage-extract'], { cwd: dir, stdio: 'ignore' });
    const usr = join(dir, 'squashfs-root', 'usr');
    const text = existsSync(join(usr, NOTE)) ? readFileSync(join(usr, NOTE), 'utf8') : '';
    const listed = new Set(text.split('\n').flatMap((l) => /^(\S+) \S+ \| /.exec(l)?.[1] ?? []));
    if (listed.size === 0) problems.push(`usr/${NOTE} is missing or lists no package`);

    // Each library belongs to a package that has its copyright file and is in the list.
    const lib = libFolder();
    const origin = new Map();
    // linuxdeploy puts libraries from folders below, such as libproxy/, straight into usr/lib.
    const below = new Map(filesIn(lib).map((f) => [basename(f), f]));
    for (const file of filesIn(join(usr, 'lib')).filter((f) => /\.so(\.|$)|\/WebKit\w+$/.test(f))) {
      const path = relative(join(usr, 'lib'), file);
      const system = [join(lib, path), join('/usr/lib', path), below.get(basename(path))].find(
        (f) => f && existsSync(f),
      );
      if (system) origin.set(realpathSync(system), path);
      else problems.push(`usr/lib/${path} is not a library of this machine`);
    }
    const packages = packagesOf([...origin.keys()]);
    for (const [system, path] of origin) {
      const name = packages.get(system);
      if (!name) problems.push(`usr/lib/${path} is of no package`);
      else if (!existsSync(join(usr, 'share', 'doc', name, 'copyright')))
        problems.push(`usr/share/doc/${name}/copyright is missing (usr/lib/${path})`);
      else if (!listed.has(name)) problems.push(`${name} is not in usr/${NOTE} (usr/lib/${path})`);
    }

    // Each licence text that a copyright file points to is there.
    const texts = new Set(filesIn(join(usr, 'share', 'common-licenses')).map((f) => basename(f)));
    const absent = new Map();
    for (const file of filesIn(join(usr, 'share', 'doc')).filter((f) => f.endsWith('/copyright')))
      for (const [, name] of readFileSync(file, 'utf8').matchAll(/\/usr\/share\/common-licenses\/([\w.+-]*\w)/g))
        if (!texts.has(name)) absent.set(name, (absent.get(name) ?? new Set()).add(basename(dirname(file))));
    for (const [name, of] of absent)
      problems.push(`usr/share/common-licenses/${name} is missing, needed by ${[...of].join(', ')}`);
    if (problems.length === 0)
      console.log(`licences: ${origin.size} libraries of ${new Set(packages.values()).size} packages in the AppImage`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (problems.length > 0)
    stop(
      `Licences missing in the AppImage (scripts/licenses/appImage.js, "stage" collects them):\n${problems.join('\n')}`,
    );
}

const [mode, target] = process.argv.slice(2);
if (mode === 'stage' && target) stage(target);
else if (mode === 'check' && target) check(target);
else {
  console.error('usage: scripts/licenses/appImage.js stage <folder> | check <AppImage>');
  process.exit(2);
}

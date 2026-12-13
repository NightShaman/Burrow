import { constants, promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

// This is a reserved URL segment, not a directory in the installed package.
export const MOD_UI_PATH_SEGMENT = '~ui';
const MAX_FILES = 20_000;
const MAX_BYTES = 32 * 1024 * 1024;
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const fdPath = (handle, name = '') => `/proc/self/fd/${handle.fd}/${name}`;
const absent = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error?.code);

export function modUiRoots(ui) {
  const roots = [...new Set(Object.values(ui).map(({ relative }) => path.posix.dirname(relative)))];
  return roots.filter(root => !roots.some(parent => parent !== root && (parent === '.' || root.startsWith(`${parent}/`))));
}

export function isLegacyModUiPath(roots, relative) {
  return roots.some(root => root === '.' || relative.startsWith(`${root}/`));
}

// Capture a bounded, private snapshot before publication. A GET must not open
// the mutable install path (distribution can swap it before activation commits).
// Walk from pinned directories, without symlinks, so even a rename during the
// snapshot cannot splice in directories from the replacement package.
export async function snapshotModUi({ id, root, manifest, ui }, { signal } = {}) {
  const roots = modUiRoots(ui);
  if (!roots.length) return null;
  const assets = new Map();
  let bytes = 0;
  let entries = 0;

  async function captureDirectory(directory, prefix) {
    const items = await fs.opendir(fdPath(directory));
    for await (const item of items) {
      signal?.throwIfAborted();
      if (++entries > MAX_FILES) throw new Error('mod_ui_snapshot_limit');
      // Only regular, URL-addressable files within the declared UI roots.
      if (item.name.includes('\\')) continue;
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        const child = await fs.open(fdPath(directory, item.name), DIRECTORY_FLAGS);
        try { await captureDirectory(child, relative); }
        finally { await child.close(); }
      } else if (item.isFile()) {
        const file = await fs.open(fdPath(directory, item.name), FILE_FLAGS);
        try {
          const stat = await file.stat();
          if (!stat.isFile()) continue;
          if (stat.size > MAX_BYTES - bytes) throw new Error('mod_ui_snapshot_limit');
          const content = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < content.length) {
            const { bytesRead } = await file.read(content, offset, content.length - offset, offset);
            if (!bytesRead) throw new Error('mod_ui_snapshot_changed');
            offset += bytesRead;
          }
          const after = await file.stat();
          if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw new Error('mod_ui_snapshot_changed');
          bytes += content.length;
          assets.set(relative, content);
        } finally { await file.close(); }
      }
    }
  }

  async function captureRoot(directory, parts, prefix = '') {
    if (!parts.length) return captureDirectory(directory, prefix);
    const [part, ...rest] = parts;
    const child = await fs.open(fdPath(directory, part), DIRECTORY_FLAGS).catch(error => {
      if (absent(error)) return null;
      throw error;
    });
    if (!child) return;
    try { await captureRoot(child, rest, prefix ? `${prefix}/${part}` : part); }
    finally { await child.close(); }
  }

  const packageDirectory = await fs.open(root, DIRECTORY_FLAGS);
  try {
    // Discovery may predate activation. Don't pair a changed manifest with the
    // previously discovered UI declarations.
    const manifestFile = await fs.open(fdPath(packageDirectory, 'burrow.mod.json'), FILE_FLAGS);
    try {
      if (JSON.stringify(JSON.parse(await manifestFile.readFile('utf8'))) !== JSON.stringify(manifest)) throw new Error('mod_ui_snapshot_changed');
    } finally { await manifestFile.close(); }
    for (const root of roots) await captureRoot(packageDirectory, root === '.' ? [] : root.split('/'));
  } finally { await packageDirectory.close(); }

  const generation = randomUUID();
  const prefix = `/api/mods/${encodeURIComponent(id)}/${MOD_UI_PATH_SEGMENT}/${generation}/`;
  return Object.freeze({
    generation,
    url: relative => assets.has(relative) ? prefix + relative.split('/').map(encodeURIComponent).join('/') : undefined,
    read: relative => assets.get(relative),
  });
}

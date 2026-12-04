import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const ignoredDirs = new Set(['.git', 'node_modules', 'dist', 'public/ui', '.tmp', '.cache', 'coverage']);

// Each directory's entries precede its descendants, preserving the editor's
// existing ordering. Symlinks are not followed. Only one page is accumulated.
async function* walk(dir, prefix = '') {
  const entries = (await fs.readdir(dir, { withFileTypes: true }))
    .filter(entry => !entry.name.startsWith('.') || entry.name === '.env.example')
    .sort((a, b) => a.name.localeCompare(b.name));
  const directories = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (ignoredDirs.has(relative) || ignoredDirs.has(entry.name)) continue;
      yield { path: `${relative}/`, type: 'directory' };
      directories.push({ fullPath, relative });
    } else if (entry.isFile()) {
      yield { path: relative, type: 'file', size: (await fs.stat(fullPath)).size };
    }
  }
  for (const directory of directories) yield* walk(directory.fullPath, directory.relative);
}

export async function listWorkspaceFilePage({ workspaceRoot, workspaceScope, limit = 1000, cursor = null }) {
  const base = { workspaceRoot, workspaceScope, files: [], complete: false, nextCursor: null };
  const invalid = error => ({ ...base, ok: false, status: 400, error });
  if (!/^[1-9]\d*$/.test(String(limit)) || !Number.isSafeInteger(Number(limit)) || Number(limit) > 1000) {
    return invalid('workspace_files_limit_invalid');
  }
  const binding = createHash('sha256').update(JSON.stringify([path.resolve(workspaceRoot), workspaceScope])).digest('hex');
  const encode = after => Buffer.from(JSON.stringify({ v: 1, binding, after })).toString('base64url');
  let after = null;
  if (cursor !== null) {
    try {
      if (typeof cursor !== 'string' || !cursor || cursor.length > 16384) throw Error();
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
      if (decoded.v !== 1 || decoded.binding !== binding || typeof decoded.after !== 'string' || !decoded.after || encode(decoded.after) !== cursor) throw Error();
      after = decoded.after;
    } catch {
      return invalid('workspace_files_cursor_invalid');
    }
  }
  const files = [];
  let found = after === null;
  try {
    for await (const file of walk(workspaceRoot)) {
      if (!found) {
        if (file.path === after) found = true;
        continue;
      }
      if (files.length === Number(limit)) {
        return { ...base, ok: true, files, nextCursor: encode(files.at(-1).path) };
      }
      files.push(file);
    }
  } catch (error) {
    return { ...base, ok: false, status: 500, error: String(error?.message || error) };
  }
  // A removed continuation anchor requires a fresh listing; never claim that
  // a failed resume is an empty, complete workspace.
  if (!found) return invalid('workspace_files_cursor_invalid');
  return { ...base, ok: true, files, complete: true };
}

import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { resourceBytes } from './request-resource-budgets.mjs';

// An editor allocation budget, independent of filesystem tool paging and model capacity.
const editorBytes = () => resourceBytes(process.env.BURROW_WORKSPACE_EDITOR_MAX_BYTES, 1024 * 1024);
const failure = (resolved, error) => ({ ok: false, status: error?.statusCode || (error?.code === 'ENOENT' ? 404 : 500), error: String(error?.message || error), path: resolved.relativePath });
const overflow = (maxBytes, size) => Object.assign(new Error('workspace_file_too_large'), { statusCode: 413, maxBytes, size });
const result = (resolved, content, size) => ({ ok: true, path: resolved.relativePath, workspaceRoot: resolved.workspaceRoot, workspaceScope: resolved.workspaceScope, content, size });

// Callers own path authorization. Read through one handle and bound growth after stat.
export async function readWorkspaceEditorFile(resolved) {
  let handle;
  try {
    const maxBytes = editorBytes();
    // Reject devices/FIFOs before opening: a blocking FIFO open never reaches
    // fstat. Nonblocking open also protects replacement between stat and open.
    const initial = await fs.stat(resolved.resolvedPath);
    if (!initial.isFile()) return { ok: false, status: 400, error: 'workspace_path_not_file', path: resolved.relativePath };
    handle = await fs.open(resolved.resolvedPath, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, status: 400, error: 'workspace_path_not_file', path: resolved.relativePath };
    if (stat.size > maxBytes) throw overflow(maxBytes, stat.size);
    const chunks = [];
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length;
      if (size > maxBytes) throw overflow(maxBytes, size);
      chunks.push(chunk);
    }
    return result(resolved, Buffer.concat(chunks, size).toString('utf8'), size);
  } catch (error) {
    return { ...failure(resolved, error), ...(error?.maxBytes ? { maxBytes: error.maxBytes, size: error.size } : {}) };
  } finally { await handle?.close(); }
}

export async function writeWorkspaceEditorFile(resolved, content) {
  let handle;
  try {
    const maxBytes = editorBytes();
    const size = Buffer.byteLength(content, 'utf8');
    if (size > maxBytes) throw overflow(maxBytes, size);
    const stat = await fs.stat(resolved.resolvedPath);
    if (!stat.isFile()) return { ok: false, status: 400, error: 'workspace_path_not_file', path: resolved.relativePath };
    // No O_CREAT/O_TRUNC: deletion must fail, and replacement FIFOs must not
    // block. Keep the caller's existing symlink authorization semantics.
    handle = await fs.open(resolved.resolvedPath, constants.O_WRONLY | (constants.O_NONBLOCK || 0));
    if (!(await handle.stat()).isFile()) return { ok: false, status: 400, error: 'workspace_path_not_file', path: resolved.relativePath };
    await handle.truncate(0);
    const buffer = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
      if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > buffer.length - offset) {
        throw new Error('workspace_file_write_no_progress');
      }
      offset += bytesWritten;
    }
    return result(resolved, content, size);
  } catch (error) {
    return { ...failure(resolved, error), ...(error?.maxBytes ? { maxBytes: error.maxBytes, size: error.size } : {}) };
  } finally { await handle?.close(); }
}

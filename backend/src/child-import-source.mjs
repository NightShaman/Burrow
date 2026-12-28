import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';

const stat = file => fs.lstat(file,{bigint:true});
function check(before,after) {
  for (const key of ['dev','ino','size','mtimeNs','ctimeNs','mode']) {
    if (before[key] !== after[key]) throw new Error('child_import_source_changed');
  }
}

// Keep a scope-wide snapshot so mutations during later imports invalidate
// earlier verifications too. Reject links even in intermediate directories.
export function importSources() {
  const seen = new Map(), scanned = new Set(), absent = new Set();
  async function inspect(file) {
    const parent = path.dirname(file);
    if (parent !== file && !seen.has(parent)) await inspect(parent);
    const info = await stat(file);
    if (info.isSymbolicLink()) throw new Error(`invalid_child_import_link:${file}`);
    if (seen.has(file)) check(seen.get(file),info);
    else seen.set(file,info);
    return info;
  }
  return {
    async entries(dir) {
      dir = path.resolve(dir);
      try { await inspect(dir); }
      catch (error) { if (error.code==='ENOENT') { absent.add(dir); return []; } throw error; }
      scanned.add(dir);
      const files = await fs.readdir(dir,{withFileTypes:true});
      for (const file of files) {
        if (file.isSymbolicLink()) throw new Error(`invalid_child_import_link:${path.join(dir,file.name)}`);
      }
      await inspect(dir);
      return files;
    },
    async read(file,fn) {
      file = path.resolve(file);
      const before = await inspect(file);
      if (!before.isFile()) throw new Error(`invalid_child_import_file:${file}`);
      const handle = await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try {
        check(before,await handle.stat({bigint:true}));
        const result = await fn(handle);
        check(before,await handle.stat({bigint:true}));
        await inspect(file);
        return result;
      } finally { await handle.close(); }
    },
    async verify() {
      for (const dir of absent) {
        try { await stat(dir); }
        catch (error) { if (error.code==='ENOENT') continue; throw error; }
        throw new Error('child_import_directory_changed');
      }
      for (const [file,info] of seen) {
        const current = await stat(file);
        if (info.isDirectory() && !scanned.has(file)) {
          if (info.dev!==current.dev || info.ino!==current.ino) throw new Error('child_import_directory_changed');
        } else check(info,current);
      }
    },
  };
}

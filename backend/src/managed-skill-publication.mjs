import path from 'node:path';

// The runtime owns managed-skill publication. Coordinate its short filesystem
// activation with catalog/body/status reads; upstream fetches stay outside this
// gate so an unavailable repository never stalls chat behind network I/O.
const roots = new Map();

export async function withManagedSkillSnapshot(root, readOrPublish) {
  const key = path.resolve(root);
  const previous = roots.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  roots.set(key, current);
  await previous;
  try {
    return await readOrPublish();
  } finally {
    release();
    if (roots.get(key) === current) roots.delete(key);
  }
}

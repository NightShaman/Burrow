import { randomUUID } from 'node:crypto';
import { withPostgresTransaction } from './postgres-foundation.mjs';

// Forge is operator-wide in this runtime, including legacy agent-generated jobs.
// Placements reference generated artifacts only; no chat attachment ingestion.
export const POSTGRES_FORGE_GALLERY_SCHEMA_SQL = `
CREATE TABLE forge_gallery_folders (
 id TEXT PRIMARY KEY,
 name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
 parent_id TEXT REFERENCES forge_gallery_folders(id),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX forge_gallery_folders_parent_idx ON forge_gallery_folders(parent_id);
CREATE TABLE forge_gallery_placements (
 job_id TEXT NOT NULL REFERENCES forge_jobs(id) ON DELETE CASCADE,
 artifact_id TEXT NOT NULL,
 folder_id TEXT NOT NULL REFERENCES forge_gallery_folders(id),
 PRIMARY KEY(job_id,artifact_id)
);
CREATE INDEX forge_gallery_placements_folder_idx ON forge_gallery_placements(folder_id);
`;
const fail = (error, statusCode = 400) => { throw Object.assign(new Error(error), { statusCode }); };
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const folder = row => ({ id: row.id, name: row.name, parentId: row.parent_id,
  createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() });
export const eligibleGalleryJob = job => job.status === 'succeeded' && ['image', 'video'].includes(job.kind) && (!job.modOwnerId || job.galleryVisible === true);
export const eligibleGalleryArtifact = artifact => ['image', 'video'].includes(artifact.kind) && !artifact.deletedAt && typeof artifact.id === 'string' &&
  typeof artifact.storageReference === 'string' && artifact.storageReference.length > 0 &&
  typeof artifact.mimeType === 'string' && artifact.mimeType.startsWith(`${artifact.kind}/`);
const validId = id => typeof id === 'string' && id.isWellFormed() && !id.includes('\0') && id.trim().length > 0 && [...id].length <= 200;
function folderId(body, key) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, key) ||
    (body[key] !== null && !validId(body[key]))) fail('forge_gallery_request_invalid');
  return body[key];
}
async function requireFolder(client, id) {
  if (id !== null && !(await client.query('SELECT 1 FROM forge_gallery_folders WHERE id=$1 FOR KEY SHARE', [id])).rowCount)
    fail('forge_gallery_folder_not_found', 404);
}

export async function readForgeGallery(store) {
  await store.owner();
  // Single statement snapshot keeps folder/placement responses consistent.
  const result = await store.pool.query(`SELECT
    (SELECT COALESCE(jsonb_agg(to_jsonb(f) ORDER BY f.sibling_order,f.created_at,f.id),'[]'::jsonb) FROM forge_gallery_folders f) AS folders,
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('record',j.record,'placements',
      (SELECT COALESCE(jsonb_object_agg(p.artifact_id,p.folder_id),'{}'::jsonb) FROM forge_gallery_placements p WHERE p.job_id=j.id))
      ORDER BY j.ordinal DESC,j.id DESC),'[]'::jsonb)
      FROM forge_jobs j WHERE j.status='succeeded' AND j.record->>'kind' IN ('image','video')
        AND (COALESCE(j.record->>'modOwnerId','')='' OR j.record->'galleryVisible'='true'::jsonb)) AS jobs`);
  const snapshot = result.rows[0];
  const images = [];
  for (const { record, placements } of parse(snapshot.jobs)) {
    const job = parse(record);
    if (!eligibleGalleryJob(job)) continue;
    for (const artifact of job.artifacts || []) {
      if (!eligibleGalleryArtifact(artifact)) continue;
      // Explicit public projection: never return file storage references, prompts,
      // provider request material, or private mod ownership metadata.
      const { id, kind, name, mimeType, sizeBytes } = artifact;
      const base = `/api/forge/jobs/${encodeURIComponent(job.id)}/artifacts/${encodeURIComponent(id)}`;
      images.push({ jobId: job.id, artifactId: id, folderId: placements[id] ?? null,
        createdAt: job.createdAt, artifact: { id, kind, name, mimeType, sizeBytes,
          previewUrl: base, downloadUrl: `${base}?download=1` } });
    }
  }
  return { folders: parse(snapshot.folders).map(folder), images };
}

// Native browsing deliberately reuses Gallery's snapshot and public projection.
// No caller-selected owner, Backdoor grant, file copy or generation is involved.
export async function listForgeGalleryFolders(store, body = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('forge_gallery_request_invalid');
  const name = body.name == null ? null : folderName(body).toLowerCase();
  const { folders } = await readForgeGallery(store);
  if (name === null) return folders;
  // Names are not unique, including across parents: return every matching ID.
  return folders.filter(item => item.name.toLowerCase() === name);
}

export async function listForgeGalleryImages(store, body) {
  const target = folderId(body, 'folderId');
  const { folders, images } = await readForgeGallery(store);
  if (target !== null && !folders.some(item => item.id === target)) fail('forge_gallery_folder_not_found', 404);
  return images.filter(item => item.folderId === target);
}

function folderName(body) {
  const name = typeof body?.name === 'string' ? body.name : '';
  // OpenAPI maxLength and PostgreSQL length count code points, not UTF-16 units.
  if (!name.trim() || name.includes('\0') || !name.isWellFormed() || [...name].length > 200)
    fail('forge_gallery_request_invalid');
  return name.trim();
}

export async function createForgeGalleryFolder(store, body) {
  await store.owner();
  // Parent defaults to root when omitted, matching ordinary creation forms.
  const parentId = folderId({ ...body, parentId: body?.parentId === undefined ? null : body.parentId }, 'parentId');
  const name = folderName(body);
  return withPostgresTransaction(store.pool, async client => {
    await client.query('LOCK TABLE forge_gallery_folders IN SHARE ROW EXCLUSIVE MODE');
    await requireFolder(client, parentId);
    const result = await client.query(`INSERT INTO forge_gallery_folders(id,name,parent_id,sibling_order)
      SELECT $1,$2,$3,COALESCE(max(sibling_order),0)+1 FROM forge_gallery_folders
      WHERE parent_id IS NOT DISTINCT FROM $3 RETURNING *`, [randomUUID(), name, parentId]);
    return folder(result.rows[0]);
  });
}

// Serialize hierarchy checks with other edits and inserts. Lock the source
// against incoming placements (requireFolder holds KEY SHARE until commit).
function editFolder(store, id, edit) {
  if (!validId(id)) fail('forge_gallery_request_invalid');
  return withPostgresTransaction(store.pool, async client => {
    await client.query('LOCK TABLE forge_gallery_folders IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await client.query('SELECT * FROM forge_gallery_folders WHERE id=$1 FOR UPDATE', [id]);
    if (!rows.length) fail('forge_gallery_folder_not_found', 404);
    return edit(client, rows[0]);
  });
}

export async function updateForgeGalleryFolder(store, id, body) {
  await store.owner();
  const ordered = body != null && Object.hasOwn(body, 'beforeId');
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== (ordered ? 2 : 1) ||
      (ordered && !Object.hasOwn(body, 'parent')))
    fail('forge_gallery_request_invalid');
  const beforeId = ordered ? folderId(body, 'beforeId') : null;
  const rename = Object.hasOwn(body, 'name');
  const name = rename ? folderName(body) : undefined;
  const parent = rename ? undefined : folderId(body, 'parent');
  return editFolder(store, id, async (client, current) => {
    if (parent != null) {
      await requireFolder(client, parent);
      const cycle = await client.query(`WITH RECURSIVE ancestors AS (
        SELECT id,parent_id FROM forge_gallery_folders WHERE id=$1
        UNION SELECT f.id,f.parent_id FROM forge_gallery_folders f JOIN ancestors a ON f.id=a.parent_id
      ) SELECT 1 FROM ancestors WHERE id=$2`, [parent, id]);
      if (cycle.rowCount) fail('forge_gallery_folder_cycle');
    }
    if (ordered || (!rename && current.parent_id !== parent)) {
      // Legacy rows tie at zero, retaining the original creation/id order until edited.
      const { rows } = await client.query(`SELECT id FROM forge_gallery_folders
        WHERE parent_id IS NOT DISTINCT FROM $1 AND id<>$2 ORDER BY sibling_order,created_at,id`, [parent, id]);
      const siblings = rows.map(row => row.id);
      const index = beforeId === null ? siblings.length : siblings.indexOf(beforeId);
      if (index < 0) fail('forge_gallery_sibling_conflict', 409);
      siblings.splice(index, 0, id);
      await client.query(`UPDATE forge_gallery_folders f SET sibling_order=s.pos
        FROM unnest($1::text[]) WITH ORDINALITY s(id,pos)
        WHERE f.id=s.id AND f.sibling_order<>s.pos`, [siblings]);
    }
    const result = await client.query(`UPDATE forge_gallery_folders SET name=$2,parent_id=$3,updated_at=now()
      WHERE id=$1 RETURNING *`, [id, name ?? current.name, rename ? current.parent_id : parent]);
    return folder(result.rows[0]);
  });
}

export async function deleteForgeGalleryFolder(store, id) {
  await store.owner();
  return editFolder(store, id, async (client, { parent_id: parent }) => {
    await client.query('UPDATE forge_gallery_folders SET parent_id=$2,updated_at=now() WHERE parent_id=$1', [id, parent]);
    if (parent === null) await client.query('DELETE FROM forge_gallery_placements WHERE folder_id=$1', [id]);
    else await client.query('UPDATE forge_gallery_placements SET folder_id=$2 WHERE folder_id=$1', [id, parent]);
    await client.query('DELETE FROM forge_gallery_folders WHERE id=$1', [id]);
    return { id, parentId: parent };
  });
}

export async function moveForgeGalleryImage(store, jobId, artifactId, body) {
  const target = folderId(body, 'folderId');
  await moveForgeGalleryImages(store, { moves: [{ jobId, artifactId, folderId: target }] });
  return { jobId, artifactId, folderId: target };
}

export async function moveForgeGalleryImages(store, body) {
  await store.owner();
  if (!Array.isArray(body?.moves) || !body.moves.length) fail('forge_gallery_request_invalid');
  const seen = new Set();
  const targets = new Set();
  const moves = body.moves.map(item => {
    const target = folderId(item, 'folderId');
    const { jobId, artifactId } = item;
    if (!validId(jobId) || !validId(artifactId)) fail('forge_gallery_request_invalid');
    const key = `${jobId}\0${artifactId}`;
    if (seen.has(key)) fail('forge_gallery_request_invalid');
    seen.add(key);
    if (target !== null) targets.add(target);
    const expected = Object.hasOwn(item, 'expectedFolderId') ? folderId(item, 'expectedFolderId') : undefined;
    return { jobId, artifactId, folderId: target, expected };
  });
  return withPostgresTransaction(store.pool, async client => {
    // Lock jobs in stable order, including for unfiled artifacts (no placement row).
    // Read placements in a subsequent statement so a waiting writer sees the winner.
    const jobs = await client.query(`SELECT id,record FROM forge_jobs WHERE id=ANY($1::text[])
      ORDER BY id FOR NO KEY UPDATE`, [[...new Set(moves.map(m => m.jobId))]]);
    const eligible = new Map();
    for (const row of jobs.rows) {
      const job = parse(row.record);
      if (eligibleGalleryJob(job)) eligible.set(row.id, new Set((job.artifacts || []).filter(eligibleGalleryArtifact).map(a => a.id)));
    }
    if (moves.some(m => !eligible.get(m.jobId)?.has(m.artifactId))) fail('forge_gallery_image_not_found', 404);
    // Folder deletion can promote placements without modifying jobs.
    await client.query('LOCK TABLE forge_gallery_folders IN SHARE MODE');
    const folders = await client.query('SELECT id FROM forge_gallery_folders WHERE id=ANY($1::text[])', [[...targets]]);
    if (folders.rowCount !== targets.size) fail('forge_gallery_folder_not_found', 404);
    const { rows } = await client.query(`SELECT p.folder_id FROM unnest($1::text[],$2::text[])
      WITH ORDINALITY m(job_id,artifact_id,pos) LEFT JOIN forge_gallery_placements p USING(job_id,artifact_id)
      ORDER BY m.pos`, [moves.map(m => m.jobId), moves.map(m => m.artifactId)]);
    const changes = [];
    moves.forEach(({ jobId, artifactId, folderId, expected }, i) => {
      const previousFolderId = rows[i].folder_id;
      if (expected !== undefined && expected !== previousFolderId) fail('forge_gallery_placement_conflict', 409);
      if (previousFolderId !== folderId) changes.push({ jobId, artifactId, previousFolderId, folderId });
    });
    if (changes.length) await client.query(`WITH moves AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS m("jobId" text,"artifactId" text,"folderId" text)
      ), unfiled AS (
        DELETE FROM forge_gallery_placements p USING moves m
        WHERE m."folderId" IS NULL AND p.job_id=m."jobId" AND p.artifact_id=m."artifactId"
      ) INSERT INTO forge_gallery_placements(job_id,artifact_id,folder_id)
      SELECT "jobId","artifactId","folderId" FROM moves WHERE "folderId" IS NOT NULL
      ON CONFLICT(job_id,artifact_id) DO UPDATE SET folder_id=EXCLUDED.folder_id`, [JSON.stringify(changes)]);
    return { changes };
  });
}

// Publishing shares existing generated output with the operator's Gallery, not
// the Mod's canonical input portraits. The trusted caller supplies ownerModId;
// unshared Mod jobs stay private and ownership/idempotency are never rewritten.
export async function publishModForgeImage(store, ownerModId, jobId) {
  await store.owner();
  if (typeof ownerModId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(ownerModId) || !validId(jobId))
    fail('forge_gallery_request_invalid');
  return withPostgresTransaction(store.pool, async client => {
    // Acquire the write table lock before the row lock, just as deletion does.
    // Otherwise a concurrent deletion could hold SHARE ROW EXCLUSIVE while
    // awaiting our row, with our later UPDATE awaiting its table lock.
    await client.query('LOCK TABLE forge_jobs IN ROW EXCLUSIVE MODE');
    const result = await client.query('SELECT record FROM forge_jobs WHERE id=$1 FOR UPDATE', [jobId]);
    const job = result.rows[0] && parse(result.rows[0].record);
    if (!job || job.kind !== 'image' || job.modOwnerId !== ownerModId ||
        typeof job.idempotencyKey !== 'string' || !job.idempotencyKey.startsWith(`mod:${ownerModId}:`))
      fail('forge_job_not_found', 404);
    if (job.status !== 'succeeded' || !(job.artifacts || []).some(eligibleGalleryArtifact))
      fail('forge_gallery_image_unavailable', 409);
    if (job.galleryVisible !== true) {
      job.galleryVisible = true;
      await client.query('UPDATE forge_jobs SET record=$2 WHERE id=$1', [jobId, JSON.stringify(job)]);
    }
    return { jobId, published: true };
  });
}

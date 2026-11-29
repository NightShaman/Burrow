import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { frontmatterMetadata } from './skill-frontmatter.mjs';
import { fetchGitSkill, skillFilesHash } from './git-skill-fetch.mjs';

const revisionPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const hashPattern = /^sha256:[a-f0-9]{64}$/;

function invalid(reason) { throw new Error(`managed_skill_snapshot_invalid:${reason}`); }

function validSkillPath(value) {
  return typeof value === 'string' && value.length > 0 && !/[\0\r\n\\]/.test(value) && !value.startsWith('/') &&
    !value.split('/').some(part => !part || part === '.' || part === '..' || part === '.git') && !/^[A-Za-z]:/.test(value);
}

function strictBase64(value) {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) invalid('base64');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) invalid('base64');
  return bytes;
}

function validateSnapshot(snapshot, sourceRevision) {
  if (!revisionPattern.test(sourceRevision || '')) invalid('revision');
  const fetched = snapshot.fetched;
  if (!fetched || fetched.revision !== sourceRevision || !revisionPattern.test(fetched.revision) || !hashPattern.test(fetched.contentHash) ||
      !Array.isArray(fetched.files) || !['postgres', 'filesystem'].includes(fetched.storage)) invalid('fetched');
  const seen = new Set();
  const files = fetched.files.map(file => {
    if (!file || !validSkillPath(file.path) || seen.has(file.path) || ![0o644, 0o755].includes(file.mode)) invalid('file');
    seen.add(file.path);
    return { path: file.path, mode: file.mode, bytes: strictBase64(file.bytesBase64) };
  }).sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  if (!seen.has('SKILL.md') || skillFilesHash(files) !== fetched.contentHash) invalid('content_hash');
  const content = new TextDecoder('utf-8', { fatal: true }).decode(files.find(file => file.path === 'SKILL.md').bytes);
  const meta = frontmatterMetadata(content);
  if (typeof fetched.content !== 'string' || fetched.content !== content || typeof fetched.name !== 'string' || !fetched.name || (meta.name && fetched.name !== meta.name) ||
      typeof fetched.description !== 'string' || fetched.description !== (meta.description || '') ||
      (fetched.version ?? null) !== (meta.version || null)) invalid('metadata');
  if (fetched.storage !== (files.length === 1 ? 'postgres' : 'filesystem')) invalid('storage');
  return { revision: fetched.revision, contentHash: fetched.contentHash, content, files, storage: fetched.storage,
    name: fetched.name, description: fetched.description, version: fetched.version ?? null };
}

/** Load a release-owned snapshot manifest lazily. ENOENT preserves normal declared-source fetching. */
export function createManagedSkillSnapshotFetcher({ manifestPath = fileURLToPath(new URL('../MANAGED_SKILL_SNAPSHOTS.json', import.meta.url)), fetchSkill = fetchGitSkill } = {}) {
  let manifestPromise;
  const load = () => manifestPromise ||= fs.readFile(manifestPath, 'utf8').then(text => {
    let manifest;
    try { manifest = JSON.parse(text); } catch { invalid('json'); }
    if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.sources)) invalid('schema');
    const sources = new Map();
    for (const source of manifest.sources) {
      if (!source || typeof source.repository !== 'string' || !source.repository || sources.has(source.repository) || !revisionPattern.test(source.revision || '') || !Array.isArray(source.skills)) invalid('source');
      const skills = new Map();
      for (const skill of source.skills) {
        if (!skill || !validSkillPath(skill.path) || skills.has(skill.path)) invalid('skill');
        skills.set(skill.path, skill);
      }
      sources.set(source.repository, { revision: source.revision, skills });
    }
    return sources;
  }).catch(error => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  return async ({ repository, ref = 'HEAD', path: skillPath } = {}) => {
    const sources = await load();
    if (!sources?.has(repository)) return fetchSkill({ repository, ref, path: skillPath });
    const source = sources.get(repository);
    const skill = source.skills.get(skillPath);
    if (!skill) invalid('matched_repository_path_missing');
    const fetched = validateSnapshot(skill, source.revision);
    if (ref !== 'HEAD' && ref !== source.revision) invalid('revision_mismatch');
    return fetched;
  };
}

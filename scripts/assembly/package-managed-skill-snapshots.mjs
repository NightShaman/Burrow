import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

export const SKILL_REPOSITORY = 'https://github.com/GoblinKing-Burrow/Burrow-Skills.git';
export const SKILL_IDS = ['burrow-runtime', 'burrow-backdoor', 'goblin-secret-store', 'node-goblin-operations', 'burrow-menagerie', 'burrow-auditor'];

export async function packageSnapshots({ skillsRoot, backendRoot, outputFile, revision, publicSourceRevision }) {
  skillsRoot = path.resolve(skillsRoot);
  backendRoot = path.resolve(backendRoot);
  outputFile = path.resolve(outputFile);
  if (!/^[a-f0-9]{40}$/.test(revision || '')) throw new Error('managed_skill_snapshot_revision_invalid');
  if (publicSourceRevision !== undefined && !/^[a-f0-9]{40}$/.test(publicSourceRevision)) throw new Error('managed_skill_public_revision_invalid');
  const sourceRevision = publicSourceRevision ?? revision;
  const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: skillsRoot, encoding: 'utf8' }).trim();
  if (actual !== revision) throw new Error('managed_skill_snapshot_checkout_mismatch');
  const { fetchGitSkill } = await import(pathToFileURL(path.join(backendRoot, 'src/git-skill-fetch.mjs')));
  const { createManagedSkillSnapshotFetcher } = await import(pathToFileURL(path.join(backendRoot, 'src/managed-skill-snapshots.mjs')));
  const skills = [];
  for (const id of SKILL_IDS) {
    // Fetch both the real directory package and its declared SKILL.md file form.
    // This catches an invalid package tree without losing Public declaration compatibility.
    const [directory, file] = await Promise.all([
      fetchGitSkill({ repository: skillsRoot, ref: revision, path: id }),
      fetchGitSkill({ repository: skillsRoot, ref: revision, path: `${id}/SKILL.md` })
    ]);
    if (directory.revision !== revision || file.revision !== revision || directory.content !== file.content || directory.name !== file.name || directory.description !== file.description || directory.version !== file.version) {
      throw new Error(`managed_skill_snapshot_package_mismatch:${id}`);
    }
    for (const [skillPath, fetched] of [[id, directory], [`${id}/SKILL.md`, file]]) {
      skills.push({ path: skillPath, fetched: {
        revision: sourceRevision, contentHash: fetched.contentHash, content: fetched.content,
        files: fetched.files.map(item => ({ path: item.path, mode: item.mode, bytesBase64: item.bytes.toString('base64') })),
        storage: fetched.storage, name: fetched.name, description: fetched.description, version: fetched.version
      } });
    }
  }
  const manifest = { schemaVersion: 1, sources: [{ repository: SKILL_REPOSITORY, revision: sourceRevision, skills }] };
  if (!publicSourceRevision) {
    manifest.development = { repository: 'https://github.com/NightShaman/Burrow-Skills.git', credentialLabel: 'NightShaman GitHub-PAT' };
  } else {
    const privateSource = /NightShaman\//i;
    if (privateSource.test(JSON.stringify(manifest)) || skills.some(({ fetched }) => fetched.files.some(file =>
      privateSource.test(Buffer.from(file.bytesBase64, 'base64').toString('utf8'))))) throw new Error('managed_skill_private_source');
  }
  await fs.mkdir(path.dirname(outputFile), { recursive: true });
  await fs.writeFile(outputFile, `${JSON.stringify(manifest, null, 2)}\n`);
  const load = createManagedSkillSnapshotFetcher({ manifestPath: outputFile, fetchSkill: async () => { throw new Error('offline validation'); } });
  for (const skill of skills) {
    const validated = await load({ repository: SKILL_REPOSITORY, ref: 'HEAD', path: skill.path });
    if (validated.revision !== sourceRevision) throw new Error(`managed_skill_snapshot_validation_failed:${skill.path}`);
  }
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [skillsRoot, backendRoot, outputFile, revision] = process.argv.slice(2);
  if (!skillsRoot || !backendRoot || !outputFile || !revision) throw new Error('usage: package-managed-skill-snapshots.mjs SKILLS_ROOT BACKEND_ROOT OUTPUT_FILE REVISION');
  await packageSnapshots({ skillsRoot, backendRoot, outputFile, revision });
}

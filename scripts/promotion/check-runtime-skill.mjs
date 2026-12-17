// Run inside the network-disabled candidate against its fallback and a local main.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [backend, stagedFile, version] = process.argv.slice(2);
const load = file => import(pathToFileURL(path.resolve(backend, file)));
const { createModLifecycleService } = await load('scripts/ui/mod-lifecycle-service.mjs');
const { createManagedSkillSnapshotFetcher } = await load('src/managed-skill-snapshots.mjs');
const { fetchGitSkill } = await load('src/git-skill-fetch.mjs');
assert.match(version, /^\d{4}\.\d{2}\.\d{2}$/);
assert.equal(fs.existsSync(path.join(backend, 'global-skills/burrow-runtime/SKILL.md')), false);
const manifest = JSON.parse(fs.readFileSync(path.join(backend, 'MANAGED_SKILL_SNAPSHOTS.json')));
assert.equal(manifest.development, undefined);
assert.equal(manifest.sources.length, 1);
const [source] = manifest.sources;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-skill-'));
try {
  const repository = 'https://github.com/GoblinKing-Burrow/Burrow-Skills.git';
  const ref = 'HEAD';
  assert.equal(source.repository, repository);
  const file = 'burrow-runtime/SKILL.md';
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(root, 'burrow-runtime'));
  fs.copyFileSync(stagedFile, path.join(root, file));
  git('init', '-q', '-b', 'main');
  git('add', file);
  git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-qm', 'staged runtime');
  async function reconcile(name, revision, managedSkillFetch) {
    const catalog = path.join(root, name);
    const service = createModLifecycleService({ modLoadOptions: {}, getManagedSkillRoot: () => catalog, managedSkillFetch });
    await service.reconcileManagedSkills();
    if (managedSkillFetch) await service.reconcileManagedSkills();
    const meta = JSON.parse(fs.readFileSync(path.join(catalog, 'burrow-runtime/.burrow-managed-skill.json')));
    assert.equal(meta.revision, revision);
    assert.equal(meta.ref, ref);
    assert.equal(meta.version, version);
    assert.deepEqual(fs.readFileSync(path.join(catalog, file)), fs.readFileSync(stagedFile));
  }
  await reconcile('offline', source.revision);
  await reconcile('online', git('rev-parse', ref), createManagedSkillSnapshotFetcher({
    fetchSkill: (request, credential) => {
      assert.equal(credential, undefined);
      assert.deepEqual(request, { repository, ref: 'refs/heads/main', path: file });
      return fetchGitSkill({ ...request, repository: root });
    }
  }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

// Run inside the public candidate with networking disabled. The public tag
// does not exist yet, so mirror just its staged file in a disposable Git repo.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [backend, stagedFile, version] = process.argv.slice(2);
const load = file => import(pathToFileURL(path.resolve(backend, file)));
const { createModLifecycleService } = await load('scripts/ui/mod-lifecycle-service.mjs');
const { fetchGitSkill } = await load('src/git-skill-fetch.mjs');
assert.match(version, /^\d{4}\.\d{2}\.\d{2}$/);
for (const file of ['MANAGED_SKILL_SNAPSHOTS.json', 'global-skills/burrow-runtime/SKILL.md']) {
  assert.equal(fs.existsSync(path.join(backend, file)), false, `unexpected fallback: ${file}`);
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-skill-'));
try {
  const repository = 'https://github.com/GoblinKing-Burrow/Burrow-Skills.git';
  const ref = `refs/tags/v${version}`;
  const file = 'burrow-runtime/SKILL.md';
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  fs.mkdirSync(path.join(root, 'burrow-runtime'));
  fs.copyFileSync(stagedFile, path.join(root, file));
  git('init', '-q');
  git('add', file);
  git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-qm', 'staged runtime');
  git('tag', `v${version}`);
  const catalog = path.join(root, 'catalog');
  const service = createModLifecycleService({
    modLoadOptions: {}, getManagedSkillRoot: () => catalog,
    managedSkillFetch: request => {
      assert.deepEqual(request, { repository, ref, path: file });
      return fetchGitSkill({ ...request, repository: root });
    }
  });
  await service.reconcileManagedSkills();
  const meta = JSON.parse(fs.readFileSync(path.join(catalog, 'burrow-runtime/.burrow-managed-skill.json')));
  assert.equal(meta.revision, git('rev-parse', ref));
  assert.equal(meta.ref, ref);
  assert.equal(meta.version, version);
  assert.deepEqual(fs.readFileSync(path.join(catalog, file)), fs.readFileSync(stagedFile));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { packageSnapshots, SKILL_IDS, SKILL_REPOSITORY } from './package-managed-skill-snapshots.mjs';

const backendRoot = process.env.BURROW_BACKEND_SOURCE || path.resolve('backend');
test('packages real Git skill directory and SKILL.md declarations at one immutable revision', { skip: !fs.existsSync(path.join(backendRoot, 'src/managed-skill-snapshots.mjs')) }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-skill-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const id of SKILL_IDS) {
    fs.mkdirSync(path.join(root, id, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, id, 'SKILL.md'), `---\nname: ${id}\nversion: 2026.10.19.1\ndescription: fixture ${id}\n---\n\n# ${id}\n`);
    fs.writeFileSync(path.join(root, id, 'assets/example.txt'), `asset for ${id}\n`);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: root });
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root });
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const outputFile = path.join(root, 'MANAGED_SKILL_SNAPSHOTS.json');
  const manifest = await packageSnapshots({ skillsRoot: path.relative(process.cwd(), root), backendRoot: path.relative(process.cwd(), backendRoot), outputFile: path.relative(process.cwd(), outputFile), revision });
  assert.deepEqual(manifest.development, { repository: 'https://github.com/NightShaman/Burrow-Skills.git', credentialLabel: 'NightShaman GitHub-PAT' });
  assert.deepEqual(manifest.sources.map(source => [source.repository, source.revision]), [[SKILL_REPOSITORY, revision]]);
  assert.equal(manifest.sources[0].skills.length, 12);
  for (const id of SKILL_IDS) {
    const packageRecord = manifest.sources[0].skills.find(skill => skill.path === id);
    const fileRecord = manifest.sources[0].skills.find(skill => skill.path === `${id}/SKILL.md`);
    assert.deepEqual(packageRecord.fetched.files.map(file => file.path), ['SKILL.md', 'assets/example.txt']);
    assert.deepEqual(fileRecord.fetched.files.map(file => file.path), ['SKILL.md']);
    assert.equal(packageRecord.fetched.content, fileRecord.fetched.content);
    assert.equal(packageRecord.fetched.revision, revision);
  }
  fs.writeFileSync(path.join(root, 'burrow-runtime/assets/example.txt'), 'https://github.com/NightShaman/Burrow-Skills.git');
  execFileSync('git', ['commit', '-qam', 'private asset'], { cwd: root });
  const changed = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  await assert.rejects(packageSnapshots({ skillsRoot: root, backendRoot, outputFile, revision: changed, publicSourceRevision: revision }), /managed_skill_private_source/);
});

test('assembly workflow checks out the pinned Development repository and packages before payload validation', async () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/assemble.yml', import.meta.url), 'utf8');
  assert.match(workflow, /repository: NightShaman\/Burrow-Skills\s+ref: \$\{\{ steps\.revisions\.outputs\.skills \}\}/);
  assert.match(workflow, /package-managed-skill-snapshots\.mjs \.\.\/skills-source \.\.\/backend-source backend\/MANAGED_SKILL_SNAPSHOTS\.json/);
  assert.match(workflow, /Burrow-Skills %s/);
  assert.match(workflow, /"skills":"%s"/);
});


test('isolated packaging workflow installs declared snapshot parser dependencies before running contracts', () => {
  const workflow = fs.readFileSync(new URL('../../.github/workflows/native-installer.yml', import.meta.url), 'utf8');
  const install = workflow.indexOf('npm ci --ignore-scripts --no-audit --no-fund --prefix backend');
  const contracts = workflow.indexOf('node --test scripts/install/*.test.mjs scripts/assembly/*.test.mjs scripts/promotion/*.test.mjs');
  assert.ok(install > 0 && install < contracts);
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { packageSnapshots, SKILL_REPOSITORY } from '../assembly/package-managed-skill-snapshots.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { COMPANION_SNAPSHOTS, exportCompanionFiles, stampCompanionSnapshot } from './companion-snapshots.mjs';
import { SNAPSHOT_TARGETS } from './companion-targets.mjs';

// Development additions must not automatically expand the Public allowlist.
export const PUBLIC_SKILL_IDS = ['burrow-runtime', 'burrow-backdoor', 'goblin-secret-store', 'node-goblin-operations', 'burrow-menagerie', 'burrow-auditor'];

export const TARGETS = {
  burrow: {
    paths: ['.github/workflows/docs.yml', '.dockerignore', '.gitignore', 'Dockerfile', 'LICENSE', 'README.md', 'SOURCE_VERSIONS', 'backend', 'burrow-logo.png', 'compose.yml', 'docker-entrypoint.sh', 'docs', 'install.sh', 'mkdocs.yml', 'requirements-docs-test.txt', 'requirements-docs.txt', 'scripts/assembly/packaged-smoke.mjs', 'scripts/docs', 'scripts/install', 'ui'],
    excludes: []
  },
  nodeGoblin: {
    paths: ['.github/workflows/docs.yml', '.gitignore', 'LICENSE', 'NG-Logo.png', 'README.md', 'burrow.mod.json', 'docs', 'gateway', 'install.sh', 'mkdocs.yml', 'requirements-docs-test.txt', 'requirements-docs.txt', 'scripts/docs', 'server', 'ui'],
    excludes: ['docs/audit-repair-pass-5.md', 'docs/repairs/lifecycle-pass-4.md']
  },
  goblinSecretStore: {
    paths: ['.github/workflows/docs.yml', 'API-CONTRACT.md', 'LICENSE', 'README.md', 'burrow.mod.json', 'docs', 'mkdocs.yml', 'package.json', 'requirements-docs.txt', 'scripts/docs', 'server', 'ui'],
    excludes: []
  },
  burrowSkills: {
    paths: ['LICENSE', 'README.md', 'docs', ...PUBLIC_SKILL_IDS.map(id => id === 'burrow-auditor' ? `${id}/SKILL.md` : id)],
    excludes: []
  },
  burrowBackdoor: {
    paths: ['.github/workflows/docs.yml', 'README.md', 'LICENSE', 'burrow.mod.json', 'docs', 'mkdocs.yml', 'package.json', 'package-lock.json', 'requirements-docs.txt', 'scripts/docs', 'src', 'test', 'ui'],
    excludes: []
  },
  burrowTutor: {
    paths: ['README.md', 'LICENSE', 'burrow.mod.json', 'docs', 'package.json', 'scripts', 'server', 'test', 'ui'],
    excludes: []
  },
  burrowTheater: {
    paths: ['README.md', 'LICENSE', 'burrow.mod.json', 'docs', 'package.json', 'server', 'test', 'ui'],
    excludes: []
  },
  burrowSwitchboard: {
    paths: ['README.md', 'LICENSE', 'burrow.mod.json', 'docs', 'package.json', 'server', 'test', 'ui'],
    excludes: []
  },
  burrowMenagerie: {
    paths: ['.gitignore', 'README.md', 'burrow.mod.json', 'docs/guide', 'docs/integration-contract.md', 'docs/native-settings-mapping.md', 'docs/resident-home-review.md', 'docs/state.md', 'package.json', 'package-lock.json', 'review', 'scripts/acceptance-host.mjs', 'scripts/native-ui-host.mjs', 'server', 'skills/burrow-menagerie', 'test', 'ui'],
    // Stage the source even before the readiness gate's required artwork and license land.
    readinessPaths: ['LICENSE', 'docs/assets/hero.png'],
    excludes: []
  },
  ...COMPANION_SNAPSHOTS
};


const DATE = /^\d{4}\.\d{2}\.\d{2}$/;
const SHA = /^[0-9a-f]{40}$/;

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options }).trim();
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function stampJson(file, version) {
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  value.version = version;
  if (value.packages?.['']) value.packages[''].version = version;
  writeJson(file, value);
}

export function validateInputs({ releaseDate, sources }) {
  if (!DATE.test(String(releaseDate || ''))) throw new Error('promotion_release_date_invalid');
  for (const [name, sha] of Object.entries(sources || {})) {
    if (!SHA.test(String(sha || ''))) throw new Error(`promotion_source_sha_invalid:${name}`);
  }
  for (const required of [...Object.keys(TARGETS), 'burrowBackend', 'burrowUi']) {
    if (!sources?.[required]) throw new Error(`promotion_source_missing:${required}`);
  }
}

function archiveTracked(root, output, spec, revision) {
  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });
  const archive = path.join(output, '.snapshot.tar');
  const readinessPaths = spec.readinessPaths || [];
  const trackedReadinessPaths = readinessPaths.length
    ? run('git', ['ls-tree', '-r', '--name-only', revision, '--', ...readinessPaths], { cwd: root }).split('\n').filter(file => readinessPaths.includes(file))
    : [];
  execFileSync('git', ['archive', '--format=tar', `--output=${archive}`, revision, '--', ...spec.paths, ...trackedReadinessPaths], { cwd: root, stdio: 'inherit' });
  execFileSync('tar', ['-xf', archive, '-C', output], { stdio: 'inherit' });
  fs.rmSync(archive);
  for (const relative of spec.excludes) fs.rmSync(path.join(output, relative), { recursive: true, force: true });
}

export function setBurrowReleaseAuthority(root, repository) {
  const file = path.join(root, 'install.sh');
  const source = fs.readFileSync(file, 'utf8');
  const authority = /^DEFAULT_REPOSITORY="[^"]+"$/m;
  if (!authority.test(source)) throw new Error('burrow_installer_authority_missing');
  fs.writeFileSync(file, source.replace(authority, `DEFAULT_REPOSITORY="${repository}"`));
}

export function stampBurrow(root, version, sources) {
  stampJson(path.join(root, 'backend/package.json'), version);
  stampJson(path.join(root, 'backend/package-lock.json'), version);
  fs.writeFileSync(path.join(root, 'backend/src/release-version.mjs'), `// Generated by public promotion. Do not edit.\nexport const releaseVersion = '${version}';\n`);
  setBurrowReleaseAuthority(root, 'GoblinKing-Burrow/Burrow');
  const lines = fs.readFileSync(path.join(root, 'SOURCE_VERSIONS'), 'utf8').trim().split(/\r?\n/);
  const publicLines = lines.filter(line => !/^Burrow-Skills\s+/.test(line));
  publicLines[0] = `Burrow-Build-Version ${version}`;
  fs.writeFileSync(path.join(root, 'SOURCE_VERSIONS'), `${publicLines.join('\n')}\n`);
  writeJson(path.join(root, 'backend/RELEASE_PROVENANCE.json'), {
    assembly: version,
    backend: sources.burrowBackend,
    ui: sources.burrowUi
  });
  writeJson(path.join(root, 'PUBLIC_RELEASE.json'), { schemaVersion: 1, releaseDate: version, sources });
}

export function checkPublicRuntimeSkill(root) {
  if (fs.existsSync(path.join(root, 'backend/global-skills/burrow-runtime/SKILL.md'))) {
    throw new Error('promotion_bundled_runtime_skill');
  }
  const file = path.join(root, 'backend/scripts/ui/mod-lifecycle-service.mjs');
  const source = fs.readFileSync(file, 'utf8');
  const fields = "id: 'burrow-runtime', repository: 'https://github.com/GoblinKing-Burrow/Burrow-Skills.git', path: 'burrow-runtime/SKILL.md'";
  const declaration = `{ ${fields} }`;
  if (source.split(declaration).length !== 2) throw new Error('promotion_runtime_skill_declaration_mismatch');
}

// Use the same Git package reader as Development without putting .git in a
// publishable tree. Identify the stamped files by their deterministic tree ID.
async function packagePublicSkills(staged) {
  const skillsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'public-skills-'));
  try {
    for (const id of PUBLIC_SKILL_IDS) {
      fs.cpSync(path.join(staged.burrowSkills, id), path.join(skillsRoot, id), { recursive: true });
    }
    const git = (...args) => run('git', args, { cwd: skillsRoot });
    git('init', '-q', '-b', 'main');
    git('add', '-f', '--', ...PUBLIC_SKILL_IDS);
    git('-c', 'user.name=Promotion', '-c', 'user.email=promotion@example.invalid', 'commit', '-qm', 'Staged Public skills');
    await packageSnapshots({ skillsRoot, backendRoot: process.env.BURROW_BACKEND_SOURCE || 'backend',
      outputFile: path.join(staged.burrow, 'backend/MANAGED_SKILL_SNAPSHOTS.json'),
      revision: git('rev-parse', 'HEAD'), publicRelease: true });
  } finally {
    fs.rmSync(skillsRoot, { recursive: true, force: true });
  }
}

export function removeDevelopmentSkillPayload(root) {
  fs.rmSync(path.join(root, 'backend/MANAGED_SKILL_SNAPSHOTS.json'), { force: true });
  const versions = path.join(root, 'SOURCE_VERSIONS');
  if (!fs.existsSync(versions)) return;
  const lines = fs.readFileSync(versions, 'utf8').trim().split(/\r?\n/).filter(line => !/^Burrow-Skills\s+/.test(line));
  fs.writeFileSync(versions, `${lines.join('\n')}\n`);
}

export function setNodeGoblinReleaseAuthority(root, repository) {
  const file = path.join(root, 'install.sh');
  const source = fs.readFileSync(file, 'utf8');
  const authority = /^REPOSITORY=\$\{NODE_GOBLIN_REPOSITORY:-[^}]+\}$/m;
  if (!authority.test(source)) throw new Error('node_goblin_installer_authority_missing');
  fs.writeFileSync(file, source.replace(authority, `REPOSITORY=\${NODE_GOBLIN_REPOSITORY:-${repository}}`));
}

function stampNodeGoblin(root, version, sources) {
  stampJson(path.join(root, 'burrow.mod.json'), version);
  stampJson(path.join(root, 'gateway/package.json'), version);
  fs.writeFileSync(path.join(root, 'gateway/VERSION'), `${version}\n`);
  setNodeGoblinReleaseAuthority(root, 'GoblinKing-Burrow/Node-Goblin');
  writeJson(path.join(root, 'PUBLIC_RELEASE.json'), { schemaVersion: 1, releaseDate: version, sources });
}

function stampGss(root, version, sources) {
  stampJson(path.join(root, 'burrow.mod.json'), version);
  stampJson(path.join(root, 'package.json'), version);
  writeJson(path.join(root, 'PUBLIC_RELEASE.json'), { schemaVersion: 1, releaseDate: version, sources });
}

export function stampSkills(root, version, sources) {
  if (!DATE.test(String(version || ''))) throw new Error('promotion_release_date_invalid');
  // Version identity belongs to the published snapshot, not its Development
  // authoring revision. Preserve every byte outside the frontmatter version.
  const skills = PUBLIC_SKILL_IDS.map(id => {
    const file = path.join(root, id, 'SKILL.md');
    const content = fs.readFileSync(file, 'utf8');
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
    if (!frontmatter || frontmatter[1].match(/^version:[^\r\n]*/gm)?.length !== 1) {
      throw new Error(`promotion_skill_version_invalid:${id}`);
    }
    const header = frontmatter[0].replace(/^version:[^\r\n]*/m, `version: ${version}`);
    return { file, content: header + content.slice(frontmatter[0].length) };
  });
  for (const skill of skills) fs.writeFileSync(skill.file, skill.content);
  writeJson(path.join(root, 'PUBLIC_RELEASE.json'), { schemaVersion: 1, releaseDate: version, sources });
}

function stampModWithLockfile(root, version, sources) {
  stampJson(path.join(root, 'burrow.mod.json'), version);
  stampJson(path.join(root, 'package.json'), version);
  stampJson(path.join(root, 'package-lock.json'), version);
  writeJson(path.join(root, 'PUBLIC_RELEASE.json'), { schemaVersion: 1, releaseDate: version, sources });
}

function stampSimpleMod(root, version, sources) {
  stampJson(path.join(root, 'burrow.mod.json'), version);
  stampJson(path.join(root, 'package.json'), version);
  writeJson(path.join(root, 'PUBLIC_RELEASE.json'), { schemaVersion: 1, releaseDate: version, sources });
}

export async function stageSnapshots({ roots, outputRoot, releaseDate, sources }) {
  validateInputs({ releaseDate, sources });
  const staged = {};
  for (const [id, spec] of Object.entries(TARGETS)) {
    const root = path.resolve(roots[id]);
    const actual = run('git', ['rev-parse', 'HEAD'], { cwd: root });
    if (actual !== sources[id]) throw new Error(`promotion_checkout_mismatch:${id}`);
    const directory = SNAPSHOT_TARGETS[id]?.repository || { burrow: 'Burrow', nodeGoblin: 'Node-Goblin', goblinSecretStore: 'Goblin-Secret-Store', burrowSkills: 'Burrow-Skills', burrowBackdoor: 'Burrow-Backdoor', burrowTutor: 'Burrow-Tutor', burrowTheater: 'Burrow-Theater', burrowSwitchboard: 'Burrow-Switchboard', burrowMenagerie: 'Burrow-Menagerie' }[id];
    const output = path.resolve(outputRoot, directory);
    if (Object.hasOwn(SNAPSHOT_TARGETS, id)) {
      fs.rmSync(output, { recursive: true, force: true });
      if (id === 'burrowPm') {
        // PM's private source has no LICENSE. Use the unmodified standard
        // Mod license from the same frozen Burrow tree, not the workspace.
        exportCompanionFiles(roots.burrow, output, sources.burrow, ['LICENSE']);
        exportCompanionFiles(root, output, actual, spec.paths.filter(file => file !== 'LICENSE'));
      } else {
        exportCompanionFiles(root, output, actual, spec.paths);
      }
      stampCompanionSnapshot(output, id, releaseDate, sources);
    } else {
      archiveTracked(root, output, spec, actual);
      if (id === 'burrow') removeDevelopmentSkillPayload(output);
    }
    staged[id] = output;
  }
  stampBurrow(staged.burrow, releaseDate, sources);
  stampNodeGoblin(staged.nodeGoblin, releaseDate, sources);
  stampGss(staged.goblinSecretStore, releaseDate, sources);
  stampSkills(staged.burrowSkills, releaseDate, sources);
  checkPublicRuntimeSkill(staged.burrow);
  stampModWithLockfile(staged.burrowBackdoor, releaseDate, sources);
  stampSimpleMod(staged.burrowTutor, releaseDate, sources);
  stampSimpleMod(staged.burrowTheater, releaseDate, sources);
  stampSimpleMod(staged.burrowSwitchboard, releaseDate, sources);
  stampModWithLockfile(staged.burrowMenagerie, releaseDate, sources);
  for (const root of Object.values(staged)) {
    const file = path.join(root, 'burrow.mod.json');
    if (!fs.existsSync(file)) continue;
    for (const skill of JSON.parse(fs.readFileSync(file, 'utf8')).managedSkills || []) {
      if (!PUBLIC_SKILL_IDS.includes(skill.id)) continue;
      if (skill.repository !== SKILL_REPOSITORY || (skill.ref !== undefined && skill.ref !== 'HEAD')) {
        throw new Error(`promotion_managed_skill_source_mismatch:${skill.id}`);
      }
    }
  }
  await packagePublicSkills(staged);
  return staged;
}

async function main() {
  const [rootsFile, outputRoot, releaseDate, sourcesFile] = process.argv.slice(2);
  if (!rootsFile || !outputRoot || !releaseDate || !sourcesFile) throw new Error('usage: node stage-snapshots.mjs ROOTS_JSON OUTPUT_ROOT RELEASE_DATE SOURCES_JSON');
  const roots = JSON.parse(fs.readFileSync(path.resolve(rootsFile), 'utf8'));
  const sources = JSON.parse(fs.readFileSync(path.resolve(sourcesFile), 'utf8'));
  const staged = await stageSnapshots({ roots, outputRoot, releaseDate, sources });
  if (process.env.GITHUB_RUN_ID) {
    if (!/^[1-9][0-9]*$/.test(process.env.GITHUB_RUN_ID)) throw new Error('promotion_run_id_invalid');
    for (const root of Object.values(staged)) {
      const file = path.join(root, 'PUBLIC_RELEASE.json');
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      writeJson(file, { ...manifest, promotionRunId: process.env.GITHUB_RUN_ID });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

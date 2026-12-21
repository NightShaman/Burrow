import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const workflow = readFileSync(new URL('../../.github/workflows/daily-public-promotion.yml', import.meta.url), 'utf8');
test('freeze assembly and component identities from the same checkout', () => {
  assert.match(workflow, /burrow=\$\(git -C orchestrator rev-parse HEAD\)/);
  assert.match(workflow, /backend=\$\(awk .*orchestrator\/SOURCE_VERSIONS\)/);
  assert.doesNotMatch(workflow, /burrow=\$\(gh api .*commits\/main/);
});
test('validation-only dispatch disables publication while retaining tests', () => {
  assert.match(workflow, /inputs.validate_only.*then validation_required=true; publishable=false; fi/);
  assert.match(workflow, /if: needs.stage.outputs.publishable == 'true'/);
});
test('all-target pending discovery runs before source freezing', () => {
  const discovery = workflow.indexOf('- name: Discover pending publication across every Public snapshot');
  assert.ok(discovery > 0 && discovery < workflow.indexOf('- name: Freeze source revisions'));
  const discoveryStep = workflow.slice(discovery, workflow.indexOf('- name: Freeze source revisions'));
  assert.match(discoveryStep, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.match(workflow, /node orchestrator\/scripts\/promotion\/discover-publication\.mjs orchestrator\/scripts\/promotion\/targets\.json previous\.json/);
  assert.doesNotMatch(workflow, /Read last public manifest|Check terminal Burrow release evidence/);
});
test('Public promotion runs only selected backend critical files and retains component checks', () => {
  const gate = workflow.slice(workflow.indexOf('- name: Run critical frozen-source test suites'), workflow.indexOf('- name: Stage allowlisted public trees'));
  assert.match(gate, /BURROW_TEST_DISPOSABLE_POSTGRES: '1'/);
  assert.match(gate, /run-critical-backend\.mjs sources\/Burrow-Backend/);
  assert.doesNotMatch(gate, /npm test.*Burrow-Backend|Run complete frozen documentation|mkdocs|playwright/);
  for (const component of ['Burrow-UI', 'Node-Goblin/gateway', 'Goblin-Secret-Store', 'Burrow-Backdoor', 'Burrow-Tutor', 'Burrow-Theater', 'Burrow-Switchboard', 'Burrow-Menagerie']) assert.ok(gate.includes(component), component);
  assert.match(workflow, /packaged-smoke\.mjs burrow-public-candidate staged\/Burrow/);
});
test('deep regression and rendered docs are manually dispatched and cannot publish', () => {
  const deep = readFileSync(new URL('../../.github/workflows/public-deep-validation.yml', import.meta.url), 'utf8');
  assert.match(deep, /workflow_dispatch:/);
  assert.doesNotMatch(deep, /cron:|publish-snapshot|publish-tested-image|docker push/);
  assert.match(deep, /npm test/);
  assert.match(deep, /check_mermaid\.py/);
  assert.match(deep, /if: failure\(\)/);
});
test('artifact handoff wraps the validated tree and checks restored executable modes before any publication', () => {
  const bundle = workflow.indexOf('tar -cpf public-promotion.tar staged sources.json plan.json release-notes release-assets executable-modes.json tested-image.json tested-image.tar.gz tested-image.tar.gz.sha256');
  const upload = workflow.indexOf('uses: actions/upload-artifact@v4');
  const download = workflow.indexOf('uses: actions/download-artifact@v4');
  const extract = workflow.indexOf('tar -xpf public-promotion.tar');
  const verify = workflow.indexOf('executable-modes.mjs verify staged executable-modes.json');
  const publish = workflow.indexOf('- name: Publish immutable Git snapshots');
  assert.ok(bundle > 0 && bundle < upload && upload < download && download < extract && extract < verify && verify < publish);
  assert.match(workflow.slice(bundle, download), /path: public-promotion\.tar\s+if-no-files-found: error/);
  assert.match(workflow.slice(0, bundle), /executable-modes\.mjs record staged executable-modes\.json/);
  assert.match(workflow.slice(verify, publish), /test -x staged\/Burrow\/install\.sh/);
  assert.match(workflow.slice(verify, publish), /test -x staged\/Node-Goblin\/install\.sh/);
});

test('promotion changes run installer, assembly and promotion regressions on push and PR', () => {
  const installerWorkflow = readFileSync(new URL('../../.github/workflows/native-installer.yml', import.meta.url), 'utf8');
  assert.equal(installerWorkflow.match(/'scripts\/promotion\/\*\*'/g)?.length, 2);
  assert.equal(installerWorkflow.match(/'scripts\/assembly\/\*\*'/g)?.length, 2);
  assert.equal(installerWorkflow.match(/'\.github\/workflows\/assemble\.yml'/g)?.length, 2);
  assert.equal(installerWorkflow.match(/'\.github\/workflows\/daily-public-promotion\.yml'/g)?.length, 2);
  assert.equal(installerWorkflow.match(/'\.github\/workflows\/public-deep-validation\.yml'/g)?.length, 2);
  assert.match(installerWorkflow, /node --test scripts\/install\/\*\.test\.mjs scripts\/assembly\/\*\.test\.mjs scripts\/promotion\/\*\.test\.mjs/);
});

test('existing Node Goblin release must carry both frozen assets before promotion continues', () => {
  const start = workflow.indexOf('      - name: Publish component releases with coordinated notes');
  const root = mkdtempSync(join(tmpdir(), 'burrow-release-assets-'));
  try {
    const bin = join(root, 'bin');
    const assets = join(root, 'release-assets/nodeGoblin');
    mkdirSync(bin); mkdirSync(assets, { recursive: true });
    writeFileSync(join(assets, 'node-goblin-2026.11.06.tar.gz'), 'frozen archive');
    writeFileSync(join(assets, 'node-goblin-2026.11.06.tar.gz.sha256'), 'frozen checksum');
    writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$1 $2" in
  'release view') exit 0 ;;
  'release download')
    pattern=''; destination=''
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --pattern) pattern=$2; shift 2 ;;
        --dir) destination=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    [ "$RELEASE_ASSET_CASE" != missing ] || [ "${'${pattern##*.}'}" = gz ] || exit 1
    if [ "$RELEASE_ASSET_CASE" = wrong ] && [ "${'${pattern##*.}'}" = sha256 ]; then
      printf 'stale checksum' > "$destination/$pattern"
    else
      cp "release-assets/nodeGoblin/$pattern" "$destination/$pattern"
    fi ;;
  *) echo 'unexpected gh invocation' >&2; exit 2 ;;
esac
` , { mode: 0o755 });
    for (const [assetCase, expected] of [['matching', 0], ['missing', 1], ['wrong', 1]]) {
      const result = spawnSync('sh', [fileURLToPath(new URL('./publish-release.sh', import.meta.url)), 'GoblinKing-Burrow/Node-Goblin', '2026.11.06', 'release-notes/nodeGoblin.md', 'release-assets/nodeGoblin/node-goblin-2026.11.06.tar.gz', 'release-assets/nodeGoblin/node-goblin-2026.11.06.tar.gz.sha256'], {
        cwd: root, encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PUBLIC_OWNER: 'GoblinKing-Burrow', VERSION: '2026.11.06', RELEASE_ASSET_CASE: assetCase },
      });
      assert.equal(result.status === 0 ? 0 : 1, expected, `${assetCase}: ${result.stderr}`);
      if (expected) assert.match(result.stderr, /Node-Goblin public release asset missing or differs/);
    }
    assert.ok(workflow.indexOf('      - name: Publish Burrow snapshot and coordinated release last') > start);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('new invocations check terminal evidence and download original frozen artifact on resume', () => {
  assert.match(workflow, /discover-publication\.mjs/);
  assert.match(workflow, /run-id: \$\{\{ needs.stage.outputs.artifact_run_id \}\}/);
  assert.match(workflow, /github-token: \$\{\{ github.token \}\}/);
  assert.match(workflow, /promotion_artifact_identity_mismatch/);
  assert.match(workflow, /steps.plan.outputs.resume != 'true'/);
});

test('freezes and gates both new mods and publishes them from the original artifact before Burrow', () => {
  const freeze = workflow.indexOf('- name: Freeze source revisions');
  assert.ok(workflow.indexOf('- name: Discover pending publication across every Public snapshot') < freeze);
  assert.match(workflow.slice(freeze), /if: env.PROMOTION_TERMINAL_COMPLETE != 'false'/);
  assert.match(workflow, /PG_BINDIR: \/usr\/lib\/postgresql\/17\/bin/);
  const skill = workflow.indexOf('publish-release.sh "$PUBLIC_OWNER/Burrow-Skills"');
  const terminal = workflow.indexOf('- name: Publish Burrow snapshot and coordinated release last');
  for (const [key, name] of [['burrowAuditor', 'Burrow-Auditor'], ['burrowPlug', 'Burrow-Plug']]) {
    assert.ok(workflow.includes(`repos/NightShaman/${name}/commits/main`));
    assert.ok(workflow.includes(`ref: \${{ steps.frozen.outputs.${key} }}`));
    const checks = workflow.slice(workflow.indexOf('- name: Validate frozen Auditor'), workflow.indexOf('- name: Stage allowlisted public trees'));
    const check = checks.split(/\n {10}\(\n/).find(block => block.includes(`cd sources/${name}`));
    assert.match(check, /npm ci[\s\S]*npm run build\s+npm test\s+timeout.*npm run test:core/);
    const snapshot = workflow.indexOf(`publish-snapshot.sh ${name} staged/${name}`);
    const release = workflow.indexOf(`publish-release.sh "$PUBLIC_OWNER/${name}"`);
    assert.ok(snapshot > 0 && snapshot < release && skill < release && release < terminal);
  }
  assert.equal(workflow.split('if [ "${{ steps.restore.outputs.publish_auditor_and_plug }}" = true ]; then').length - 1, 2);
});

test('Menagerie is frozen, validated and published from the staged promotion artifact', () => {
  assert.match(workflow, /repos\/NightShaman\/Burrow-Menagerie\/commits\/main/);
  assert.match(workflow, /ref: .*steps\.frozen\.outputs\.burrowMenagerie/);
  assert.match(workflow, /cd sources\/Burrow-Menagerie && npm ci --ignore-scripts .* && npm run build && npm test/);
  assert.match(workflow, /npm run test:files -- \.\.\/Burrow-Menagerie\/test\//);
  assert.match(workflow, /staged\/Burrow-Menagerie\/package-lock\.json/);
  const guardedPublication = workflow.match(/if .*steps\.restore\.outputs\.publish_menagerie.*; then\n\s+orchestrator\/scripts\/promotion\/publish-(?:snapshot|release)\.sh .*Burrow-Menagerie/g);
  assert.equal(guardedPublication?.length, 2);
});

test('checks the staged Core skill offline, then reads public HEAD before image publication', () => {
  const smoke = workflow.indexOf('burrow-public-candidate /check-runtime-skill.mjs');
  const publish = workflow.indexOf('publish-snapshot.sh Burrow-Skills');
  const fetch = workflow.indexOf('https://github.com/GoblinKing-Burrow/Burrow-Skills.git HEAD');
  const compare = workflow.indexOf('cmp staged/Burrow-Skills/burrow-runtime/SKILL.md');
  assert.ok(smoke > 0 && smoke < publish && publish < fetch && fetch < compare && compare < workflow.indexOf('publish-tested-image.mjs'));
});

test('PM uses the frozen source, ordinary gates and guarded snapshot/release pair', () => {
  assert.match(workflow, /repos\/NightShaman\/Burrow-PM\/commits\/main/);
  assert.match(workflow, /repository: NightShaman\/Burrow-PM\n +ref: .*steps\.frozen\.outputs\.burrowPm.*\n +token: .*\n +persist-credentials: false/);
  assert.match(workflow, /cd sources\/Burrow-PM\s+npm ci --ignore-scripts .*\s+npm run check\s+npm test\s+BURROW_CORE_ROOT=.*sources\/Burrow-Backend" npm run test:core/);
  const guarded = workflow.match(/if .*steps\.restore\.outputs\.publish_pm.*; then\n\s+orchestrator\/scripts\/promotion\/publish-(?:snapshot|release)\.sh .*Burrow-PM/g);
  assert.equal(guarded?.length, 2);
});

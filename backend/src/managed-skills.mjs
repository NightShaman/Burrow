import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fetchGitSkill } from './git-skill-fetch.mjs';
import { createBackgroundLifecycle } from './background-lifecycle.mjs';
import { operationalEvent, operationalId } from './operational-log.mjs';
import { withManagedSkillSnapshot } from './managed-skill-publication.mjs';

const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function manifestManagedSkills(modId, value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`mod_managed_skills_invalid:${modId}`);
  const ids = new Set();
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`mod_managed_skill_invalid:${modId}`);
    const id = String(entry.id || '').trim();
    const repository = String(entry.repository || '').trim();
    const skillPath = String(entry.path || '').trim();
    const ref = entry.ref === undefined ? 'HEAD' : String(entry.ref).trim();
    if (!SKILL_ID.test(id) || !repository || !skillPath || !ref || ref.startsWith('-') || /[\0\r\n:]/.test(ref)) throw new Error(`mod_managed_skill_invalid:${modId}`);
    if (ids.has(id)) throw new Error(`mod_managed_skill_duplicate:${modId}`);
    ids.add(id);
    return Object.freeze({ id, repository, path: skillPath, ref });
  });
}

const MANAGED_METADATA = '.burrow-managed-skill.json';
const ownerType = declaration => declaration.ownerType === 'mod' ? 'mod' : declaration.owner === 'core' ? 'core' : 'mod';

async function readMetadata(root, id) {
  try {
    return JSON.parse(await fs.readFile(path.join(root, id, MANAGED_METADATA), 'utf8'));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error?.code) || error instanceof SyntaxError) return null;
    throw error;
  }
}

function ownsInstalledSkill(declaration, metadata) {
  if (metadata?.id !== declaration.id || (metadata.owner ?? null) !== (declaration.owner ?? null)) return false;
  if (metadata.ownerType) return metadata.ownerType === ownerType(declaration);
  // Older metadata did not distinguish Core from a mod named 'core'. Only
  // adopt an ambiguous legacy Core copy when it came from the declared source.
  return declaration.owner !== 'core' || (ownerType(declaration) === 'core'
    && metadata.repository === declaration.repository && metadata.path === declaration.path);
}

async function writeTree(root, fetched, declaration) {
  for (const file of fetched.files) {
    if (file.path === MANAGED_METADATA) throw new Error('managed_skill_metadata_reserved');
    const destination = path.join(root, file.path);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, file.bytes, { mode: 0o444 });
    await fs.chmod(destination, 0o444);
  }
  const metadata = {
    id: declaration.id,
    owner: declaration.owner ?? null,
    ownerType: ownerType(declaration),
    repository: declaration.repository,
    channelSource: declaration.channelSource,
    path: declaration.path,
    ref: declaration.ref || 'HEAD',
    revision: fetched.revision || null,
    version: fetched.version || null,
    contentHash: fetched.contentHash || null,
    synchronizedAt: new Date().toISOString(),
  };
  const metadataPath = path.join(root, MANAGED_METADATA);
  await fs.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o444 });
  await fs.chmod(metadataPath, 0o444);
}

export async function inspectManagedSkills({ root, declarations = [] } = {}) {
  const targetRoot = path.resolve(root);
  return withManagedSkillSnapshot(targetRoot, () => Promise.all(declarations.map(async declaration => {
    const value = await readMetadata(targetRoot, declaration.id);
    if (value?.id !== declaration.id || (declaration.owner !== undefined && !ownsInstalledSkill(declaration, value))) {
      return { id: declaration.id, status: 'pending' };
    }
    return {
      id: declaration.id,
      status: 'ready',
      ...(typeof value.version === 'string' && value.version ? { version: value.version } : {}),
    };
  })));
}

async function publishOwner(targetRoot, stage, ids, installed) {
  const backupRoot = path.join(targetRoot, `.backup-${randomUUID()}`);
  await fs.mkdir(backupRoot);
  const previous = [], published = [];
  let preserveBackup = false;
  try {
    for (const id of ids) {
      const destination = path.join(targetRoot, id);
      if (installed.has(id)) {
        await fs.rename(destination, path.join(backupRoot, id));
        previous.push(id);
      }
      await fs.rename(path.join(stage, id), destination);
      published.push(id);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const id of published) {
      try { await fs.rm(path.join(targetRoot, id), { recursive: true, force: true }); }
      catch (failure) { rollbackErrors.push(failure); }
    }
    for (const id of previous) {
      try { await fs.rename(path.join(backupRoot, id), path.join(targetRoot, id)); }
      catch (failure) { rollbackErrors.push(failure); }
    }
    if (rollbackErrors.length) {
      preserveBackup = true;
      throw new AggregateError([error, ...rollbackErrors], `managed_skill_publication_rollback_failed:${backupRoot}`, { cause: error });
    }
    throw error;
  } finally {
    if (!preserveBackup) await fs.rm(backupRoot, { recursive: true, force: true });
  }
}

/** A tick reconciles a complete active inventory. Intentional removals are
 * independent of refresh; only a still-declared, same-owner copy can survive
 * a failed refresh. Owners stage independently, then publish their complete trees. */
export async function reconcileManagedSkills({ root, declarations = [], fetchSkill = fetchGitSkill, preserveUnclaimed = false, bootstrap = false } = {}) {
  if (!root) throw new Error('managed_skill_root_required');
  const targetRoot = path.resolve(root);
  const owners = new Map();
  const claims = new Map();
  for (const declaration of declarations) {
    if (typeof declaration.id !== 'string' || !SKILL_ID.test(declaration.id)) throw new Error('managed_skill_id_invalid');
    const type = ownerType(declaration);
    const key = `${type}:${declaration.owner ?? ''}`;
    if (!owners.has(key)) owners.set(key, { owner: declaration.owner ?? null, ownerType: type, declarations: [] });
    const group = owners.get(key);
    group.declarations.push(declaration);
    if (!claims.has(declaration.id)) claims.set(declaration.id, []);
    claims.get(declaration.id).push({ declaration, group });
  }
  // Core wins irrespective of declaration order. A non-Core collision rejects
  // all contested claimants, rather than choosing a winner by discovery order.
  const eligible = new Map();
  for (const [id, entries] of claims) {
    const core = entries.filter(({ group }) => group.ownerType === 'core');
    eligible.set(id, (core.length ? core : entries).map(({ declaration }) => declaration));
    if (entries.length === 1) continue;
    for (const { group } of entries) {
      if (core.length === 1 && group.ownerType === 'core') continue;
      const reason = core.length && group.ownerType === 'mod' ? 'managed_skill_core_id_reserved' : 'managed_skill_id_conflict';
      (group.conflicts ??= new Map()).set(id, reason);
    }
  }
  await fs.mkdir(targetRoot, { recursive: true });
  const stagingRoot = path.join(targetRoot, `.staging-${randomUUID()}`);
  await fs.mkdir(stagingRoot);
  try {
    let cleanupFailed = false;
    const installed = new Map();
    const channel = declarations.find(item => item.channelSource && ownerType(item) === 'core');
    const retired = path.join(stagingRoot, '.retired');
    await fs.mkdir(retired);
    await withManagedSkillSnapshot(targetRoot, async () => {
      for (const entry of await fs.readdir(targetRoot, { withFileTypes: true })) {
        if (entry.name.startsWith('.staging-') || entry.name.startsWith('.backup-')) continue;
        const candidates = eligible.get(entry.name);
        // An unavailable mod inventory cannot establish that a skill was retired.
        try {
          const metadata = entry.isDirectory() ? await readMetadata(targetRoot, entry.name) : null;
          if (preserveUnclaimed && !candidates && (!channel || metadata?.repository !== channel.repository
              || metadata.channelSource === channel.channelSource)) continue;
          if (candidates?.some(declaration => ownsInstalledSkill(declaration, metadata)
              && metadata.channelSource === declaration.channelSource
              && (!declaration.channelSource || metadata.path === declaration.path))) installed.set(entry.name, metadata);
          else await fs.rename(path.join(targetRoot, entry.name), path.join(retired, entry.name));
        } catch {
          // Unreadable metadata or a failed retirement must not allow this ID to
          // publish, but must not prevent healthy owners from publishing theirs.
          for (const { group, declaration } of claims.get(entry.name) ?? []) {
            if (candidates.includes(declaration)) {
              (group.conflicts ??= new Map()).set(entry.name, 'managed_skill_reconcile_installed_failed');
            }
          }
          if (!candidates) cleanupFailed = true;
        }
      }
    });

    const outcomes = await Promise.all([...owners.values()].map(async group => {
      const { owner, ownerType, declarations, conflicts } = group;
      const identity = { owner, ownerType };
      const ids = [...new Set(declarations.map(({ id }) => id))].sort();
      const retainedIds = ids.filter(id => declarations.some(declaration => declaration.id === id
        && ownsInstalledSkill(declaration, installed.get(id))));
      if (conflicts) return { ...identity, status: 'failed', retainedIds, failures: [...conflicts].map(([skillId, reason]) => ({ skillId, reason })) };
      // Startup is local: retain same-channel updates; the post-activation tick refreshes them.
      if (bootstrap && declarations.every(item => item.refresh && installed.has(item.id))) {
        return { ...identity, status: 'synced', ids };
      }
      // Only uncontested IDs stage, so independently fetched trees are disjoint.
      let failure = { reason: 'managed_skill_stage_failed' };
      try {
        for (const declaration of declarations) {
          failure = { skillId: declaration.id, reason: 'managed_skill_fetch_failed' };
          const request = { repository: declaration.repository, ref: declaration.ref || 'HEAD', path: declaration.path };
          let fetched;
          if (declaration.refresh && !bootstrap) {
            try { fetched = await declaration.refresh(); }
            catch (error) {
              // Do not roll back an installed update to the packaged baseline.
              if (installed.has(declaration.id)) throw error;
              fetched = await fetchSkill(request);
            }
          } else fetched = await fetchSkill(request);
          failure = { skillId: declaration.id, reason: 'managed_skill_stage_failed' };
          await writeTree(path.join(stagingRoot, declaration.id), fetched, declaration);
        }
        failure = { reason: 'managed_skill_publish_failed' };
        await withManagedSkillSnapshot(targetRoot, () => publishOwner(targetRoot, stagingRoot, ids, installed));
        return { ...identity, status: 'synced', ids };
      } catch (error) {
        // Preserve the direct Core-only publication and release snapshot error contract.
        if (owners.size === 1 && ownerType === 'core') throw error;
        if (error instanceof AggregateError && failure.reason === 'managed_skill_publish_failed') {
          return { ...identity, status: 'failed', retainedIds: [], failures: [{ reason: 'managed_skill_owner_rollback_failed' }] };
        }
        return { ...identity, status: 'failed', retainedIds, failures: [failure] };
      }
    }));
    const ids = new Set(outcomes.flatMap(outcome => outcome.ids ?? outcome.retainedIds));
    return { ids: [...ids].sort(), owners: outcomes, ...(cleanupFailed ? { cleanupFailed } : {}) };
  } finally {
    await fs.rm(stagingRoot, { recursive: true, force: true });
  }
}

export function activeManagedSkillDeclarations(mods = [], core = []) {
  return [
    ...core.map(skill => ({ ...skill, owner: 'core', ownerType: 'core' })),
    ...mods.filter(mod => mod.status === 'loaded').flatMap(mod => (mod.managedSkills || []).map(skill => ({ ...skill, owner: mod.id, ownerType: 'mod' }))),
  ];
}

export function createManagedSkillSynchronizer({ reconcile, intervalMs = 6 * 60 * 60 * 1000, logger = console } = {}) {
  if (typeof reconcile !== 'function') throw new Error('managed_skill_reconcile_required');
  let unavailable = false;
  const lifecycle = createBackgroundLifecycle({ name: 'managed_skill_sync', logger: {
    event(_type, fields) {
      // Keep every failure in lifecycle health, but emit only outage transitions.
      // An injected logger never falls back to lifecycle's raw exception output.
      if (unavailable) return;
      unavailable = true;
      operationalEvent(logger, 'managed_skill_sync_unavailable', { ...fields,
        errorCode: fields.errorCode === 'background_operation_failed' ? 'managed_skill_sync_failed' : fields.errorCode,
      }, { level: 'warn', component: 'skills' });
    },
  } });
  let timer = null;
  let running = null;
  let queued = null;
  let ownerFailures = new Set();
  async function runTick() {
    try {
      const result = await reconcile();
      const nextFailures = new Set();
      for (const owner of result?.owners ?? []) {
        const key = `${owner.ownerType}:${owner.owner ?? ''}`;
        const identity = { ownerType: owner.ownerType, ...(owner.ownerType === 'mod' ? { ownerModId: operationalId(owner.owner) } : {}) };
        if (owner.status === 'failed') {
          nextFailures.add(key);
          for (const failure of owner.failures) {
            operationalEvent(logger, 'managed_skill_owner_refresh_failed', { ...identity, ...failure, retainedIds: owner.retainedIds }, { component: 'skills' });
          }
        } else if (ownerFailures.has(key)) {
          operationalEvent(logger, 'managed_skill_owner_refresh_restored', identity, { level: 'info', component: 'skills' });
        }
      }
      ownerFailures = nextFailures;
      if (ownerFailures.size || result?.cleanupFailed) {
        const error = 'managed_skill_sync_failed';
        lifecycle.reportFailure(new Error(error));
        return { ok: false, error, result };
      }
      if (unavailable) {
        unavailable = false;
        operationalEvent(logger, 'managed_skill_sync_restored', {}, { level: 'info', component: 'skills' });
      }
      return { ok: true, result };
    }
    catch (error) { lifecycle.reportFailure(error); return { ok: false, error: String(error?.message || error) }; }
  }
  function tick({ waitForFresh = false } = {}) {
    if (lifecycle.stopped) return Promise.resolve({ ok: true, skipped: true });
    if (running) {
      if (!waitForFresh) return Promise.resolve({ ok: true, skipped: true });
      // An inventory-changing lifecycle transition must not lose its cleanup
      // because a periodic tick already captured the previous inventory.
      return queued ??= lifecycle.track(async () => {
        await running;
        queued = null;
        return tick({ waitForFresh: true });
      });
    }
    running = lifecycle.track(async () => {
      try { return await runTick(); }
      finally { running = null; }
    });
    return running;
  }
  function start() {
    if (lifecycle.stopped) return Promise.resolve({ ok: true, skipped: true });
    if (!timer) { timer = setInterval(() => { void tick().catch(() => {}); }, intervalMs); timer.unref?.(); }
    return tick();
  }
  function stop() { lifecycle.stop(); if (timer) clearInterval(timer); timer = null; }
  function close() { stop(); return lifecycle.close(); }
  return { start, stop, close, tick, health: lifecycle.health };
}

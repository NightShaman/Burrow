import { listSecretReferences, resolveSecretReference } from '../../src/secret-references.mjs';
import { openCoreOperationHolds } from '../../src/core-operation-holds.mjs';
import { cleanupMods as cleanupModHosts, loadMods as loadModHosts } from '../../src/mod-runtime.mjs';
import { publishModTools as publishLoadedModTools } from '../../src/mod-agent-tools.mjs';
import {
  activeManagedSkillDeclarations,
  createManagedSkillSynchronizer,
  reconcileManagedSkills as reconcileManagedSkillFiles,
} from '../../src/managed-skills.mjs';
import { createManagedSkillSnapshotFetcher } from '../../src/managed-skill-snapshots.mjs';
import { createAgentDeletionDispatch } from '../../src/agent-deletion-dispatch.mjs';

const CORE_MANAGED_SKILLS = Object.freeze([
  Object.freeze({ id: 'burrow-runtime', repository: 'https://github.com/GoblinKing-Burrow/Burrow-Skills.git', path: 'burrow-runtime/SKILL.md' }),
]);

/** Own the in-memory mod set and the activation/replacement transition protocol.
 * Distribution, routes, and the server remain composition owners and consume
 * getMods() rather than maintaining a competing mod-list variable. */
export function createModLifecycleService({
  modLoadOptions,
  loadMods = loadModHosts,
  cleanupMods = cleanupModHosts,
  publishModTools = publishLoadedModTools,
  logger = console,
  getManagedSkillRoot,
  managedSkillFetch = null,
  managedSkillSnapshotManifestPath,
  managedSkillSyncIntervalMs = 6 * 60 * 60 * 1000,
  managedSkillSynchronizer: managedSkillSynchronizerDependency = null,
  coreManagedSkills = CORE_MANAGED_SKILLS,
} = {}) {
  if (!modLoadOptions || typeof modLoadOptions !== 'object') throw new Error('mod_lifecycle_load_options_required');
  if (typeof loadMods !== 'function' || typeof cleanupMods !== 'function' || typeof publishModTools !== 'function') {
    throw new Error('mod_lifecycle_runtime_dependencies_required');
  }
  if (typeof getManagedSkillRoot !== 'function') throw new Error('mod_lifecycle_managed_skill_root_required');

  const managedSkillFetcher = managedSkillFetch || createManagedSkillSnapshotFetcher({ manifestPath: managedSkillSnapshotManifestPath });

  let loadedMods = [];
  const deletionDispatch = modLoadOptions.stores?.agents?.pendingIdentityDeletions
    ? createAgentDeletionDispatch({ agents: modLoadOptions.stores.agents, getHosts: () => loadedMods, logger }) : null;
  let starting = true;
  let bootstrapSkills = true;
  let initializationStarted = false;
  let initialized = false;
  let managedSkillCoreDeclarations = [...coreManagedSkills];

  async function reconcileRuntimeManagedSkills(mods = loadedMods) {
    const preserveUnclaimed = starting;
    const bootstrap = bootstrapSkills && starting;
    bootstrapSkills = false;
    const root = await getManagedSkillRoot();
    const active = activeManagedSkillDeclarations(mods, managedSkillCoreDeclarations);
    const declarations = managedSkillFetcher.forRefresh ? await managedSkillFetcher.forRefresh(active, async label => {
      const { references } = await listSecretReferences(mods, { scheme: 'gss' });
      const matches = references.filter(entry => entry.label === `${label} — token` && entry.type === 'token');
      if (matches.length !== 1) throw new Error('managed_skill_credential_unavailable');
      return resolveSecretReference(mods, matches[0].reference);
    }) : active;
    return reconcileManagedSkillFiles({
      bootstrap,
      root,
      declarations,
      fetchSkill: managedSkillFetcher,
      preserveUnclaimed,
    });
  }

  let managedSkillSynchronizer = managedSkillSynchronizerDependency || createManagedSkillSynchronizer({
    logger,
    reconcile: () => reconcileRuntimeManagedSkills(),
    intervalMs: Math.max(60_000, Number(managedSkillSyncIntervalMs) || 6 * 60 * 60 * 1000),
  });
  function setManagedSkillSynchronizer(synchronizer) {
    if (!synchronizer || typeof synchronizer.tick !== 'function') throw new Error('mod_lifecycle_skill_synchronizer_required');
    managedSkillSynchronizer = synchronizer;
  }

  function reconcileMinionCompletions(mods) {
    for (const mod of mods) {
      if (mod.host?.hasMinionCompletionHandler) modLoadOptions.minionDispatcher?.reconcile?.(mod.host);
    }
  }

  let operationHolds;
  async function initialize({ discoveredMods, signal } = {}) {
    if (!starting || initializationStarted) throw new Error('mod_lifecycle_already_initialized');

    initializationStarted = true;
    if (modLoadOptions.runtimeRoot) {
      operationHolds = openCoreOperationHolds(modLoadOptions.runtimeRoot);
    }
    loadedMods = await loadMods({ ...modLoadOptions, operationHolds, deletionDispatch, discoveredMods, signal });
    initialized = true;
    reconcileMinionCompletions(loadedMods);
    void deletionDispatch?.wake().catch(() => {});
    return getMods();
  }

  function markReady() { if (!initialized) throw new Error('mod_lifecycle_not_initialized'); starting = false; }
  function getMods() { return [...loadedMods]; }
  function setCoreManagedSkills(skills) {
    if (!Array.isArray(skills)) throw new Error('mod_lifecycle_core_skills_invalid');
    managedSkillCoreDeclarations = [...skills];
  }

  async function transition({ modId, enabled, installed, action, reactivate = false, updateStrategy, persistInstallation } = {}) {
    // Distribution's startup journal repairs durable metadata before any host
    // activation. Keep callbacks delivered during that barrier non-operative.
    if (starting) return;

    const old = loadedMods.find((entry) => entry.id === modId) || null;
    // Repeated enable is a no-op only for a genuinely active loaded host.
    // Failed/disconnected hosts must still pass through activation on retry.
    if (!reactivate && ['enable', 'enable-recovery'].includes(action) && installed && enabled
      && old?.status === 'loaded' && old.host && !old.host.child?.killed && old.host.child?.connected) return;
    if (operationHolds?.hasMod(modId) || old?.host?.activeOperationCount?.() > 0) throw Object.assign(new Error('mod_busy'), { statusCode: 409 });
    if (action === 'update-preflight') return;

    // A failed uninstall can restore files and lifecycle records after the old
    // host/catalog entry was removed. Re-discover a disabled mod as well as
    // reactivating an enabled one so memory, filesystem, and PostgreSQL converge.
    if (action === 'uninstall-recovery' && installed && !enabled && !old) {
      const [restored] = await loadMods({ ...modLoadOptions, operationHolds, deletionDispatch, onlyModIds: [modId] });
      if (!restored) throw Object.assign(new Error('mod_recovery_failed'), { statusCode: 500 });
      loadedMods = [...loadedMods, restored];
      void deletionDispatch?.wake().catch(() => {});
      return;
    }

    if (!installed || !enabled) {
      if (old) await cleanupMods([old], { logger });
      loadedMods = installed
        ? loadedMods.map((entry) => entry.id === modId
          ? { ...entry, host: null, routes: [], store: null, lifecycleCleanup: null, status: 'disabled' }
          : entry)
        : loadedMods.filter((entry) => entry.id !== modId);
      await managedSkillSynchronizer.tick({ waitForFresh: true });
      return;
    }

    // Resource-owning Mods can request an exclusive handoff. Distribution
    // supplies the validated candidate declaration, including the first update
    // from an older Mod that did not yet declare the strategy. Never infer this
    // from a Mod ID, provider name, or particular transport.
    const exclusiveUpdate = action === 'update'
      && (updateStrategy === 'stop-before-start' || old?.manifest?.updateStrategy === 'stop-before-start');
    if ((reactivate || exclusiveUpdate) && old?.host) {
      // Pause and check idle in the same synchronous admission barrier before
      // releasing sockets/processes. Ordinary staged Mods retain their current
      // activate-first/rollback-in-place behavior.
      const resume = old.host.pauseAdmissions?.();
      try { await cleanupMods([old], { logger }); }
      finally {
        resume?.();
        Object.assign(old, { host: null, routes: [], store: null, lifecycleCleanup: null, status: 'failed', error: 'mod_activation_pending' });
      }
    }

    const [next] = await loadMods({ ...modLoadOptions, operationHolds, deletionDispatch, onlyModIds: [modId], replaceExecutionProviders: action === 'update' });
    if (!next || next.status !== 'loaded') {
      if (next) await cleanupMods([next], { logger });
      if (exclusiveUpdate && old && !old.host) old.error = next?.error || 'mod_activation_failed';
      throw Object.assign(new Error(next?.error || 'mod_activation_failed'), { statusCode: 409 });
    }

    // Activation awaits child IPC; acquire an idle admission barrier before
    // the fallible asynchronous catalog write. Keep the original host tracked
    // until publication succeeds, so distribution compensation cannot orphan it.
    function assertCandidateAvailable() {
      if (next.status !== 'loaded' || next.host?.isAvailable?.({ ignoreAdmissions: true }) === false) {
        throw Object.assign(new Error(next.error || 'mod_host_unavailable'), { statusCode: 409 });
      }
    }
    let resumeAdmissions;
    let resumeCandidate;
    let published = false;
    let oldRetired = false;
    try {
      if (operationHolds?.hasMod(modId) || old?.host?.activeOperationCount?.() > 0) throw Object.assign(new Error('mod_busy'), { statusCode: 409 });
      resumeAdmissions = old?.host?.pauseAdmissions?.();
      // Tools are published by the catalog write and the provider is needed by
      // configuration hooks. Neither may accept work until the entire update,
      // including its durable installation metadata, has committed.
      resumeCandidate = next.host?.pauseAdmissions?.();
      if (action === 'update') await publishModTools(next, modLoadOptions.modCatalogWriter);
      assertCandidateAvailable();
      const finishProviderPublication = next.commitProviderReplacement?.({ deferAgentProvider: true });
      loadedMods = old
        ? loadedMods.map((entry) => entry.id === modId ? next : entry)
        : [...loadedMods, next];
      published = true;
      // Skill synchronization owns its fetch failure diagnostics and retries.
      await managedSkillSynchronizer.tick({ waitForFresh: true });
      await modLoadOptions.onExecutionProviderActivated?.(modId);
      assertCandidateAvailable();
      // Distribution supplies persistence inside the same admission barrier.
      // Validate within and after its transaction (including COMMIT) so a live
      // controller withdrawal cannot be reported as a successful installation.
      await persistInstallation?.(assertCandidateAvailable);
      if (old) {
        await cleanupMods([old], { logger });
        oldRetired = true;
      }
      assertCandidateAvailable();
      // Synchronous final publication: no work can enter between the health
      // decision and releasing the candidate's admission lease.
      resumeCandidate?.();
      finishProviderPublication?.();
    } catch (error) {
      await cleanupMods([next], { logger });
      if (published) loadedMods = old
        ? loadedMods.map((entry) => entry === next ? old : entry)
        : loadedMods.filter((entry) => entry !== next);
      if (oldRetired) Object.assign(old, { host: null, routes: [], store: null, lifecycleCleanup: null, status: 'failed', error: 'mod_replaced' });
      resumeAdmissions?.();
      if (exclusiveUpdate && old && !old.host) old.error = 'mod_publication_failed';
      throw error;
    }
    reconcileMinionCompletions([next]);
    void deletionDispatch?.wake().catch(() => {});
  }

  return Object.freeze({
    getMods,
    async close() { await deletionDispatch?.close(); await cleanupMods(loadedMods, { logger }); },
    initialize,
    markReady,
    isReady: () => !starting,
    transition,
    reconcileManagedSkills: reconcileRuntimeManagedSkills,
    setCoreManagedSkills,
    setManagedSkillSynchronizer,
    get managedSkillSynchronizer() { return managedSkillSynchronizer; },
  });
}

export { CORE_MANAGED_SKILLS };

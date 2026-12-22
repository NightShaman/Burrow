import { projectContextRoute, projectContextWrite } from './project-context-route.mjs';
import { configureProjectContext } from './project-directives.mjs';
import { coreApiCaller } from './core-api-dispatch.mjs';
import { recordMod } from './mod-observability.mjs';
import { boundaryFailure, boundaryDiagnostic } from './diagnostic-boundary.mjs';
import { createAgentDeletionDispatch } from './agent-deletion-dispatch.mjs';
import { publishModAgentProvider, unpublishModAgentProvider, revokeModAgentProvider } from './mod-agent-runtime.mjs';
import { publishModTools, unpublishModTools } from './mod-agent-tools.mjs';
import { declaredReports } from './mod-reporting.mjs';
import { createModCapabilities } from './mod-capabilities.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { emitModEvent, modLogIdentity, startModHost } from './mod-host.mjs';
import { manifestManagedSkills } from './managed-skills.mjs';
import { MOD_UI_PATH_SEGMENT, isLegacyModUiPath, modUiRoots, snapshotModUi } from './mod-ui-assets.mjs';

// Reserved for mod-owned persistent data; never a discoverable/installable mod.
export const MOD_DATA_DIRECTORY = 'mod-data';
const MOD_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Distribution owns these temporary siblings during update/uninstall. They
// deliberately retain the original manifest and are never installed mods.
const MOD_LIFECYCLE_DIRECTORY = /^[a-z0-9]+(?:-[a-z0-9]+)*\.(?:backup-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|uninstall-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:\.recovery)?)$/;
const SYSTEM_CAPABILITY_ID = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;
export const SUPPORTED_SYSTEM_MOD_CAPABILITIES = Object.freeze(['execution-provider-v1', 'mod-management-v1', 'core-api-v1', 'calling-thread-v1']);
const SUPPORTED_SYSTEM_MOD_CAPABILITY_SET = new Set(SUPPORTED_SYSTEM_MOD_CAPABILITIES);
const ACTIVATION_LOG_CODES = new Set(['mod_activation_failed', 'mod_activation_timeout', 'mod_host_unavailable', 'mod_host_exited', 'mod_host_disconnected', 'mod_host_error', 'mod_host_send_failed', 'mod_tool_description_invalid', 'mod_route_description_invalid', 'mod_route_parameter_invalid', 'system_controller_registration_failed', 'system_controller_registration_invalid']);
const MIME = Object.freeze({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' });

function manifestSystemCapabilities(id, manifest = {}) {
  const system = manifest.system === true;
  const declared = manifest.systemCapabilities;
  if (!system) {
    if (declared !== undefined) throw new Error(`system_mod_declaration_invalid:${id}`);
    return [];
  }
  if (!Array.isArray(declared) || declared.length === 0) throw new Error(`system_mod_capability_required:${id}`);
  const capabilities = declared.map((value) => String(value || '').trim());
  if (capabilities.some((value) => !SYSTEM_CAPABILITY_ID.test(value))) throw new Error(`system_mod_capability_invalid:${id}`);
  if (new Set(capabilities).size !== capabilities.length) throw new Error(`system_mod_capability_duplicate:${id}`);
  if (capabilities.some((value) => !SUPPORTED_SYSTEM_MOD_CAPABILITY_SET.has(value))) throw new Error(`system_mod_capability_unsupported:${id}`);
  return capabilities;
}

function safeRelative(value, errorCode) {
  const input = String(value || '').trim().replaceAll('\\', '/');
  if (!input || input.startsWith('/') || input.split('/').some((part) => !part || part === '.' || part === '..')) throw new Error(errorCode);
  return input;
}
function inside(root, relative) {
  const resolved = path.resolve(root, relative);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('mod_path_invalid');
  return resolved;
}
function manifestUi(root, value = {}) {
  const ui = {};
  for (const slot of ['control', 'settings', 'archive']) {
    if (!value?.[slot]) continue;
    const relative = safeRelative(value[slot], `mod_ui_${slot}_invalid`);
    inside(root, relative);
    ui[slot] = { relative };
  }
  return ui;
}
const CONTRIBUTION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SETTINGS_CAPABILITIES = new Set(['apiTargets', 'settingsUi']);

function boundedManifestText(value, { required = false, max = 240, errorCode } = {}) {
  const text = String(value ?? '').trim();
  if ((required && !text) || text.length > max) throw new Error(errorCode);
  return text || undefined;
}
const DISPLAY_ENDPOINT = /^\/api\/mods\/[a-z0-9-]+\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/;
function modEndpoint(id, value, errorCode) {
  const endpoint = String(value || '').trim();
  if (!endpoint.startsWith(`/api/mods/${id}/`) || endpoint.includes('?') || endpoint.includes('#') || endpoint.split('/').includes('..')) throw new Error(`${errorCode}:${id}`);
  return endpoint;
}
function manifestSettingsContribution(id, value, index, availableCapabilities) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`mod_settings_contribution_invalid:${id}`);
  const contributionId = String(value.id || '').trim();
  if (!CONTRIBUTION_ID.test(contributionId)) throw new Error(`mod_settings_contribution_id_invalid:${id}`);
  const navigation = value.navigation;
  const primary = value.primary;
  if (!navigation || typeof navigation !== 'object' || Array.isArray(navigation) || !primary || typeof primary !== 'object' || Array.isArray(primary)) throw new Error(`mod_settings_contribution_columns_invalid:${id}`);
  const navigationTitle = boundedManifestText(navigation.title, { required: true, errorCode: `mod_settings_navigation_title_required:${id}` });
  const navigationDescription = boundedManifestText(navigation.description, { max: 600, errorCode: `mod_settings_navigation_description_invalid:${id}` });
  const primaryTitle = boundedManifestText(primary.title, { required: true, errorCode: `mod_settings_primary_title_required:${id}` });
  const primaryDescription = boundedManifestText(primary.description, { max: 1_200, errorCode: `mod_settings_primary_description_invalid:${id}` });
  const primaryCapability = String(primary.capability || '').trim();
  if (!SETTINGS_CAPABILITIES.has(primaryCapability) || !availableCapabilities.has(primaryCapability)) throw new Error(`mod_settings_primary_capability_invalid:${id}`);
  const output = {
    id: contributionId,
    navigation: { title: navigationTitle, ...(navigationDescription ? { description: navigationDescription } : {}) },
    primary: { title: primaryTitle, ...(primaryDescription ? { description: primaryDescription } : {}), capability: primaryCapability },
  };
  if (value.inventory !== undefined) {
    const inventory = value.inventory;
    if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) throw new Error(`mod_settings_inventory_invalid:${id}`);
    const title = boundedManifestText(inventory.title, { required: true, errorCode: `mod_settings_inventory_title_required:${id}` });
    const description = boundedManifestText(inventory.description, { max: 1_200, errorCode: `mod_settings_inventory_description_invalid:${id}` });
    const capability = inventory.capability === undefined ? primaryCapability : String(inventory.capability || '').trim();
    if (!SETTINGS_CAPABILITIES.has(capability) || !availableCapabilities.has(capability)) throw new Error(`mod_settings_inventory_capability_invalid:${id}`);
    const emptyState = inventory.emptyState;
    if (emptyState !== undefined && (!emptyState || typeof emptyState !== 'object' || Array.isArray(emptyState))) throw new Error(`mod_settings_inventory_empty_state_invalid:${id}`);
    const emptyTitle = emptyState === undefined ? undefined : boundedManifestText(emptyState.title, { required: true, errorCode: `mod_settings_inventory_empty_title_required:${id}` });
    const emptyDescription = emptyState === undefined ? undefined : boundedManifestText(emptyState.description, { max: 1_200, errorCode: `mod_settings_inventory_empty_description_invalid:${id}` });
    output.inventory = { title, ...(description ? { description } : {}), capability, ...(emptyState ? { emptyState: { title: emptyTitle, ...(emptyDescription ? { description: emptyDescription } : {}) } } : {}) };
  }
  return output;
}
function manifestContributions(id, value = {}, ui = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`mod_contributions_invalid:${id}`);
  const contributions = {};
  if (value.references !== undefined) {
    if (!ui.archive || !Array.isArray(value.references) || value.references.some(type => typeof type !== 'string' || !MOD_ID.test(type))) {
      throw new Error(`mod_archive_references_invalid:${id}`);
    }
    contributions.references = [...new Set(value.references)];
  }
  const capabilities = {};
  if (ui.settings) capabilities.settingsUi = true;
  if (value.taskBoard !== undefined) {
    const view = value.taskBoard;
    const errorCode = `mod_task_board_view_invalid:${id}`;
    if (!ui.control || typeof view?.title !== 'string') throw new Error(errorCode);
    if (view.editor !== undefined && typeof view.editor !== 'boolean') throw new Error(errorCode);
    if (view.selection !== undefined && typeof view.selection !== 'boolean') throw new Error(errorCode);
    if (view.projectContext !== undefined && typeof view.projectContext !== 'boolean') throw new Error(errorCode);
    try { projectContextRoute(view); } catch { throw new Error(errorCode); }
    contributions.taskBoard = {
      ...(view.projectContext ? { projectContext:true } : {}),
      ...(view.selection ? { selection: true } : {}),
      title: boundedManifestText(view.title, { required: true, errorCode }),
      ...(view.editor ? { editor: true } : {}),
    };
  }
  if (value.sessionLabels !== undefined) {
    const endpoint = modEndpoint(id, value.sessionLabels, 'mod_session_labels_invalid');
    if (!DISPLAY_ENDPOINT.test(endpoint)) throw new Error(`mod_session_labels_invalid:${id}`);
    contributions.sessionLabels = endpoint;
  }
  if (value.panelBadge !== undefined) {
    const endpoint = value.panelBadge;
    if (!ui.control || typeof endpoint !== 'string' || !DISPLAY_ENDPOINT.test(endpoint) ||
        !endpoint.startsWith(`/api/mods/${id}/`) || endpoint.startsWith(`/api/mods/${id}/_core/`)) {
      throw new Error(`mod_panel_badge_invalid:${id}`);
    }
    contributions.panelBadge = endpoint;
  }
  if (value.apiTargets !== undefined) {
    const endpoint = modEndpoint(id, value.apiTargets, 'mod_api_targets_invalid');
    contributions.apiTargets = endpoint;
    capabilities.apiTargets = { endpoint };
  }
  if (value.settings !== undefined) {
    if (!Array.isArray(value.settings) || !value.settings.length || value.settings.length > 12) throw new Error(`mod_settings_contributions_invalid:${id}`);
    const availableCapabilities = new Set(Object.keys(capabilities));
    const settings = value.settings.map((entry, index) => manifestSettingsContribution(id, entry, index, availableCapabilities));
    if (new Set(settings.map((entry) => entry.id)).size !== settings.length) throw new Error(`mod_settings_contribution_id_duplicate:${id}`);
    contributions.settings = settings;
  }
  return contributions;
}

function manifestErrorCode(error) {
  const code = String(error?.message || '').split(':')[0];
  return /^(?:mod_|system_mod_)[a-z_]+$/.test(code) ? code : 'mod_manifest_invalid';
}

function failedMod({ id, name, root, error }) {
  return { id: id || path.basename(root), name: name || id || path.basename(root), root, manifest: null, server: null, ui: {}, contributions: {}, routes: [], store: null, status: 'failed', error: manifestErrorCode(error), diagnostic: boundaryDiagnostic(error, 'manifest_read') };
}

// Public Core releases are date-only; Development adds a dotted revision.
export function parseCoreRelease(version) {
  const match = typeof version === 'string' && /^(\d{4})\.(\d{2})\.(\d{2})(?:\.([1-9]\d*))?$/.exec(version);
  if (!match) return null;
  const [, year, month, day, revision = '0'] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return date.toISOString().slice(0, 10) === `${year}-${month}-${day}` ? [year, month, day, revision].map(BigInt) : null;
}

// Shared by installed discovery and distribution staging. Parsing never starts a host.
export async function parseModManifest(root, expectedId) {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'burrow.mod.json'), 'utf8'));
  const id = String(manifest?.id || '').trim();
  const name = String(manifest?.name || '').trim();
  if (!MOD_ID.test(id) || id !== expectedId || id === MOD_DATA_DIRECTORY) throw new Error(`mod_id_invalid:${expectedId}`);
  if (!name) throw new Error(`mod_name_required:${id}`);
  if (manifest.minCoreVersion !== undefined && !parseCoreRelease(manifest.minCoreVersion)) throw new Error(`mod_min_core_version_invalid:${id}`);
  if (manifest.restartRequired !== undefined && typeof manifest.restartRequired !== 'boolean') throw new Error(`mod_restart_required_invalid:${id}`);
  if (manifest.updateStrategy !== undefined && !['staged', 'stop-before-start'].includes(manifest.updateStrategy)) throw new Error(`mod_update_strategy_invalid:${id}`);
  declaredReports(manifest.reportingViews);
  const systemCapabilities = manifestSystemCapabilities(id, manifest);
  const server = manifest.server ? safeRelative(manifest.server, `mod_server_invalid:${id}`) : null;
  if (systemCapabilities.length && !server) throw new Error(`system_mod_server_required:${id}`);
  const ui = manifestUi(root, manifest.ui);
  const contributions = manifestContributions(id, manifest.contributions, ui);
  const managedSkills = manifestManagedSkills(id, manifest.managedSkills);
  return { id, name, root, manifest, systemCapabilities, managedSkills, server: server ? inside(root, server) : null, ui, contributions };
}

export async function discoverMods({ runtimeRoot = process.env.BURROW_RUNTIME_ROOT || '/mnt/local/burrow', logger = console, createDirectory = true } = {}) {
  const modsRoot = path.join(runtimeRoot, 'mods');
  try { if (createDirectory) await fs.mkdir(modsRoot, { recursive: true }); }
  catch (error) { emitModEvent(logger, 'mod_discovery_unavailable', { errorCode:'mod_directory_unavailable', causeCode:boundaryDiagnostic(error, 'discovery').errorCode, stage:'discovery' }, 'warn'); throw boundaryFailure('mod_directory_unavailable', error, 'discovery'); }
  let entries;
  try { entries = await fs.readdir(modsRoot, { withFileTypes: true }); }
  catch (error) { if (!createDirectory && error?.code === 'ENOENT') return []; emitModEvent(logger, 'mod_discovery_unavailable', { errorCode:'mod_directory_unreadable', causeCode:boundaryDiagnostic(error, 'discovery').errorCode, stage:'discovery' }, 'warn'); throw boundaryFailure('mod_directory_unreadable', error, 'discovery'); }
  const mods = [];
  const seen = new Map();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === MOD_DATA_DIRECTORY || MOD_LIFECYCLE_DIRECTORY.test(entry.name)) continue;
    const root = path.join(modsRoot, entry.name);
    try {
      const mod = await parseModManifest(root, entry.name);
      const id = mod.id;
      if (seen.has(id)) {
        const previous = seen.get(id);
        previous.status = 'failed'; previous.error = 'mod_id_duplicate';
        throw new Error(`mod_id_duplicate:${id}`);
      }
      seen.set(id, mod); mods.push(mod);
    } catch (error) {
      mods.push(failedMod({ id: entry.name, root, error }));
      emitModEvent(logger, 'mod_discovery_failed', { modId: modLogIdentity({ id: entry.name }), ...boundaryDiagnostic(error, 'manifest_read', 'mod_manifest_invalid') }, 'warn');
    }
  }
  return mods;
}

function escapeRegex(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function normalizedModRoutePath(value) {
  // Child registrar uses the empty path for the mod API root.
  if (value === '') return value;
  if (typeof value !== 'string' || value !== value.trim() || !value.startsWith('/') || value === '/' || value.includes('?') || value.includes('#') || value.includes('\\') || value.endsWith('/') || value.includes('//')) throw new Error('mod_route_description_invalid');
  const parts = value.slice(1).split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || decodeURIComponent(part) !== part)) throw new Error('mod_route_description_invalid');
  return value;
}
function compileRoute(routePath) {
  const names = [];
  const pattern = routePath.split('/').map((part) => {
    if (!part.startsWith(':')) return escapeRegex(part);
    const name = part.slice(1);
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) throw new Error('mod_route_parameter_invalid');
    names.push(name);
    return '([^/]+)';
  }).join('/');
  return { names, expression: new RegExp(`^${pattern}$`) };
}
function matchRoute(route, value) {
  const match = route.expression.exec(value);
  if (!match) return null;
  return Object.fromEntries(route.names.map((name, index) => [name, decodeURIComponent(match[index + 1])]));
}
async function closeModStore(mod, logger) {
  const store = mod.store;
  mod.store = null;
  if (!store) return;
  try { await store.close?.(); }
  catch { emitModEvent(logger, 'mod_cleanup_failed', { modId: modLogIdentity(mod), errorCode: 'mod_store_cleanup_failed' }, 'warn'); }
}

export async function cleanupMods(mods = [], { logger = console } = {}) {
  await mods.deletionDispatch?.close?.();
  for (const mod of mods) {
    clearInterval(mod.deletionRetryTimer);
    mod.uiAssets = null;
    unpublishModAgentProvider(mod);
    const cleanup = mod.lifecycleCleanup;
    mod.lifecycleCleanup = null;
    if (cleanup) {
      try { await cleanup(); }
      catch { emitModEvent(logger, 'mod_cleanup_failed', { modId: modLogIdentity(mod), errorCode: 'mod_cleanup_failed' }, 'warn'); }
    }
    unpublishModTools(mod);
    await closeModStore(mod, logger);
  }
}

export async function loadMods({ runtimeRoot, logger = console, executionProviders = null, replaceExecutionProviders = false, operationHolds = null, resolveAgentRuntime = null, resolveAgentWorkspaceRoot = null, capabilityFetch = fetch, capabilityTimeoutMs, modelCapabilityTimeoutMs, activationTimeoutMs, routeTimeoutMs, cleanupTimeoutMs, systemProcessWatchdogGraceMs, scheduledJobScheduler = null, externalTurnDispatcher = null, generationDispatcher = null, conversationService = null, minionDispatcher = null, stores = null, runtimeDiagnostics = null, activeAgentRuns = null, groupChannelRuns = null, pendingHttpRuns = null, modManagement = null, coreApi = null, modAuthority = null, onlyModIds = null, discoveredMods = null, signal = null, modStoreFactory = null, enabledModIds = null, modCatalogWriter = null, deletionDispatch = null, modContinuity = null, groupChannelRoot = null } = {}) {
  const discoveredAll = discoveredMods ?? await discoverMods({ runtimeRoot, logger });
  const selectedIds = onlyModIds ? new Set(onlyModIds) : null;
  const discovered = selectedIds ? discoveredAll.filter((mod) => selectedIds.has(mod.id)) : discoveredAll;
  if (typeof enabledModIds !== 'function' || typeof modStoreFactory !== 'function' || typeof modCatalogWriter !== 'function') throw new Error('postgres_mod_dependencies_required');
  const enabled = new Set(await enabledModIds());
  const loaded = [];
  // Enabled records without an install must be visible too, including targeted
  // reloads, rather than silently disappearing from operational startup output.
  for (const id of enabled) {
    if ((!selectedIds || selectedIds.has(id)) && !discovered.some(mod => mod.id === id)) {
      emitModEvent(logger, 'mod_activation_skipped', { modId: modLogIdentity({ id }), reason: 'not_found' }, 'warn');
    }
  }
  for (const mod of discovered) {
    if (signal?.aborted) break;
    if (mod.status === 'failed') {
      emitModEvent(logger, 'mod_activation_skipped', { modId: modLogIdentity(mod), reason: 'manifest_invalid' }, 'warn');
      loaded.push(mod); continue;
    }
    if (!enabled.has(mod.id)) {
      emitModEvent(logger, 'mod_activation_skipped', { modId: modLogIdentity(mod), reason: 'disabled' });
      loaded.push({ ...mod, status: 'disabled' }); continue;
    }
    let host = null;
    let store = null;
    let continuityPublished = false;
    try {
      let routes = [];
      let commitProviderReplacement = null;
      // Replacement privacy belongs to this activation transaction, not the
      // lifetime of the host. A published host can later withdraw/re-register
      // its controller through the normal API without another lifecycle commit.
      let providerPublicationPending = replaceExecutionProviders;
      let publishScheduledCallbacks = null, unpublishScheduledCallbacks = null;
      let uiAssets = null;
      if (Object.keys(mod.ui || {}).length) {
        try { uiAssets = await snapshotModUi(mod, { signal }); }
        catch (error) {
          signal?.throwIfAborted();
          const code = ['mod_ui_snapshot_limit', 'mod_ui_snapshot_changed'].includes(error?.message) ? error.message : 'mod_ui_snapshot_failed';
          emitModEvent(logger, 'mod_ui_assets_unavailable', { modId: modLogIdentity(mod), errorCode: code }, 'warn');
        }
      }
      signal?.throwIfAborted();
      if (mod.server) {
        const declaredCapabilities = mod.systemCapabilities || [];
        const grants = modAuthority ? (await modAuthority.read(mod.id)).grants : [];
        signal?.throwIfAborted();
        const effectiveCapabilities = declaredCapabilities.filter(capability => grants.includes(capability));
        const systemCapability = effectiveCapabilities.includes('execution-provider-v1') ? 'execution-provider-v1' : null;
        let unregisterController = null;
        store = await modStoreFactory(mod.id);
        signal?.throwIfAborted();
        host = startModHost({
          mod: { ...mod, systemCapabilities: effectiveCapabilities }, store, logger, deferRuntimeLogging: true, systemCapability, modAuthority, operationHolds, capabilities: resolveAgentRuntime ? createModCapabilities({ reportingViews: mod.manifest?.reportingViews, callingThreadEnabled: effectiveCapabilities.includes('calling-thread-v1'), resolveAgentRuntime, resolveAgentWorkspaceRoot, groupChannelRoot, fetchImpl: capabilityFetch, ownerModId: mod.id, scheduledJobScheduler, externalTurnDispatcher, generationDispatcher, conversationService, minionDispatcher, stores, modStore: store, runtimeDiagnostics, activeAgentRuns, groupChannelRuns, pendingHttpRuns, modAuthority, modContinuity,
            isContinuityAvailable: () => continuityPublished && mod.status === 'loaded' && host?.isAvailable(),
            modManagement: effectiveCapabilities.includes('mod-management-v1') ? modManagement : null, coreApi: effectiveCapabilities.includes('core-api-v1') ? coreApi : null,
            // Shared-context pin reads use the same Task Board store lifecycle.
            taskBoardReader: typeof stores?.tasks?.getTask === 'function' ? taskId => stores.tasks.getTask(taskId) : null }) : null, capabilityTimeoutMs, modelCapabilityTimeoutMs, activationTimeoutMs, routeTimeoutMs, cleanupTimeoutMs, systemProcessWatchdogGraceMs,
          onSystemControllerReady(controllerProxy) {
            if (!systemCapability || !executionProviders) return;
            unregisterController = executionProviders.register(mod.id, controllerProxy, { replace: providerPublicationPending });
            commitProviderReplacement = unregisterController.commit || null;
          },
          onSystemControllerUnavailable() {
            unregisterController?.();
            unregisterController = null;
          },
          onUnavailable(code) {
            unpublishScheduledCallbacks?.();
            unregisterController?.();
            unregisterController = null;
            unpublishModTools(mod);
            unpublishModAgentProvider(mod);
            mod.status = 'failed';
            mod.uiAssets = null;
            mod.error = code;
          },
        });
        const activation = await host.activated;
        signal?.throwIfAborted();
        const descriptions = activation;
        if (activation.scheduledCallbacks?.length && !scheduledJobScheduler) throw new Error('scheduled_job_scheduler_unavailable');
        if (typeof scheduledJobScheduler?.prepareModCallbacks === 'function') {
          publishScheduledCallbacks = await scheduledJobScheduler.prepareModCallbacks(mod.id, host, activation.scheduledCallbacks, () => mod.status === 'loaded' && mod.host === host);
        }
        mod.agentContextSupported = activation.agentContextSupported;
        mod.agentDeletedSupported = activation.agentDeletedSupported === true;
        mod.projectActivitySupported = activation.projectActivitySupported;
        mod.sharedContextSupported = activation.sharedContextSupported;
        mod.sharedContextParticipantTags = activation.sharedContextParticipantTags;
        mod.diagnosticsSupported = activation.diagnosticsSupported;
        mod.secretReferencePageSchemes = activation.secretReferencePageSchemes || [];
        mod.secretReferenceSchemes = activation.secretReferenceSchemes || [];
        if (!Array.isArray(activation.tools)) throw new Error(`mod_tool_description_invalid:${mod.id}`);
        const names = new Set();
        mod.tools = activation.tools.map((tool) => {
          if (typeof tool?.name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(tool.name) || names.has(tool.name) || typeof tool.description !== 'string' || !tool.description.trim() || tool.inputSchema?.type !== 'object' || !['grant-required', 'mod-authorized'].includes(tool.availability)) throw new Error(`mod_tool_description_invalid:${mod.id}`);
          names.add(tool.name);
          return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema, availability: tool.availability };
        });
        if (!Array.isArray(descriptions)) throw new Error(`mod_route_description_invalid:${mod.id}`);
        const routeIds = new Set();
        const routeKeys = new Set();
        routes = descriptions.map((route) => {
          const method = route?.method;
          const routeId = route?.routeId;
          if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || typeof routeId !== 'string' || !/^route-[1-9][0-9]*$/.test(routeId) || routeIds.has(routeId)) throw new Error(`mod_route_description_invalid:${mod.id}`);
          let routePath;
          try { routePath = normalizedModRoutePath(route?.path); }
          catch { throw new Error(`mod_route_description_invalid:${mod.id}`); }
          const routeKey = `${method} ${routePath}`;
          if (routeKeys.has(routeKey)) throw new Error(`mod_route_description_invalid:${mod.id}`);
          routeIds.add(routeId);
          routeKeys.add(routeKey);
          return { method, path: routePath, ...compileRoute(routePath), handler: (request) => host.invoke(routeId, request) };
        });
      }
      Object.assign(mod, { routes, store, uiAssets, lifecycleCleanup: host ? () => { unpublishScheduledCallbacks?.(); return host.close(); } : null, host, status: 'loaded' });
      // The transition coordinator calls this only after replacement catalog
      // persistence succeeds; failed staged hosts cannot displace a live owner.
      mod.commitProviderReplacement = ({ deferAgentProvider = false } = {}) => {
        if (mod.status !== 'loaded' || (host && !host.isAvailable({ ignoreAdmissions: true }))) {
          throw Object.assign(new Error(mod.error || 'mod_host_unavailable'), { code: mod.error || 'mod_host_unavailable' });
        }
        commitProviderReplacement?.();
        providerPublicationPending = false;
        const publishAgent = () => {
          if (host) publishModAgentProvider(mod);
          else revokeModAgentProvider(mod.id);
          unpublishScheduledCallbacks ||= publishScheduledCallbacks?.();
          continuityPublished = true;
        };
        if (deferAgentProvider) return publishAgent;
        publishAgent();
      };
      if (mod.status === 'loaded' && !replaceExecutionProviders) await publishModTools(mod, modCatalogWriter);
      if (host && !host.commitActivation()) throw Object.assign(new Error('mod_host_unavailable'), { code: 'mod_host_unavailable' });
      if (host && !replaceExecutionProviders) publishModAgentProvider(mod);
      if (host) await stores?.agents?.registerIdentityDeletionHandler?.(mod.id, mod.agentDeletedSupported);
      if (host && !replaceExecutionProviders) { unpublishScheduledCallbacks = publishScheduledCallbacks?.(); continuityPublished = true; }
      emitModEvent(logger, 'mod_activation_succeeded', { modId: modLogIdentity(mod), runtime: host ? 'child' : 'static', routeCount: routes.length, toolCount: mod.tools?.length || 0 });
      loaded.push(mod);
    } catch (error) {
      unpublishModAgentProvider(mod);
      unpublishModTools(mod);
      if (host) {
        try { await host.close(); }
        catch { emitModEvent(logger, 'mod_cleanup_failed', { modId: modLogIdentity(mod), errorCode: 'mod_cleanup_failed' }, 'warn'); }
      }
      if (store) {
        try { await store.close(); }
        catch { emitModEvent(logger, 'mod_cleanup_failed', { modId: modLogIdentity(mod), errorCode: 'mod_store_cleanup_failed' }, 'warn'); }
      }
      if (signal?.aborted) break;
      // Only Core-owned codes are operational metadata; exception messages can
      // contain secrets, SQL, paths, or arbitrary mod-controlled text.
      const candidate = String(error?.code || error?.message || '').split(':')[0];
      emitModEvent(logger, 'mod_activation_failed', { modId: modLogIdentity(mod), errorCode: ACTIVATION_LOG_CODES.has(candidate) ? candidate : 'mod_activation_failed', ...(host?.exitDetails || {}), ...(host ? { output: host.outputDiagnostics() } : {}) }, 'error');
      loaded.push({ ...mod, routes: [], store: null, host: null, uiAssets: null, status: 'failed', error: ACTIVATION_LOG_CODES.has(candidate) ? candidate : 'mod_activation_failed', diagnostic: boundaryDiagnostic(error, 'activation') });
    }
  }
  if (deletionDispatch) loaded.deletionDispatch = deletionDispatch;
  else if (stores?.agents?.pendingIdentityDeletions) loaded.deletionDispatch = createAgentDeletionDispatch({ agents: stores.agents, getHosts: () => loaded, logger });
  return loaded;
}

export function modCatalog(mods = []) {
  return mods.map((mod) => {
    const active = mod.status === 'loaded' && (!mod.host?.isAvailable || mod.host.isAvailable());
    const ui = {};
    if (active && mod.uiAssets) {
      for (const [slot, { relative }] of Object.entries(mod.ui)) {
        const url = mod.uiAssets.url(relative);
        if (url) ui[`${slot}Url`] = url;
      }
    }
    const contributions = active ? { ...mod.contributions } : {};
    if (!ui.archiveUrl) delete contributions.references;
    if (contributions.panelBadge) {
      const relative = contributions.panelBadge.slice(`/api/mods/${mod.id}/`.length);
      if (!ui.controlUrl || isLegacyModUiPath(modUiRoots(mod.ui), relative) ||
          !mod.routes?.some(route => route.method === 'GET' && matchRoute(route, `/${relative}`))) {
        delete contributions.panelBadge;
      }
    }
    return {
      id: mod.id,
      name: mod.name,
      status: mod.status || 'discovered',
      active,
      ...(mod.status === 'failed' ? { error: mod.error || 'mod_failed', ...(mod.diagnostic ? { diagnostic: mod.diagnostic } : {}) } : {}),
      ...(mod.status !== 'failed' && mod.manifest?.version ? { version: String(mod.manifest.version) } : {}),
      ...(mod.status !== 'failed' && mod.manifest?.system === true ? { system: true, systemCapabilities: [...(mod.systemCapabilities || [])] } : {}),
      ...(Object.keys(contributions).length ? { contributions } : {}),
      ...(Object.keys(ui).length ? { ui } : {}),
    };
  });
}

function sendAsset(res, relative, content) {
  res.writeHead(200, { 'content-type': MIME[path.extname(relative).toLowerCase()] || 'application/octet-stream', 'content-length': content.length, 'cache-control': 'no-store' });
  res.end(content);
}
function sendMissingModAsset(res, sendJson) {
  res.setHeader?.('cache-control', 'no-store');
  sendJson(res, 404, { ok: false, error: 'mod_asset_not_found' });
}
function serializableHeaders(headers = {}) {
  const output = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    output[String(name).toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return output;
}
function sendModResult(res, sendJson, result) {
  const status = Number(result?.status) || 200;
  const body = result?.body ?? result ?? { ok: true };
  const headers = result && typeof result === 'object' && !Array.isArray(result) && result.headers && typeof result.headers === 'object' && !Array.isArray(result.headers) ? serializableHeaders(result.headers) : null;
  if (!headers || !Object.keys(headers).length) { sendJson(res, status, body); return; }
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length, ...headers });
  res.end(payload);
}

export function createModRoute({ board = null, mods = [], getMods = null, readJsonBody, sendJson, conversationService = null } = {}) {
  const currentMods = () => getMods ? getMods() : mods;
  return async function handleModRoute({ req, res, url } = {}) {
    const activeMods = currentMods();
    const byId = new Map(activeMods.map((mod) => [mod.id, mod]));
    if (req.method === 'GET' && url.pathname === '/api/mods') {
      res.setHeader?.('cache-control', 'no-store');
      sendJson(res, 200, { ok: true, mods: modCatalog(activeMods) });
      return true;
    }
    const match = url.pathname.match(/^\/api\/mods\/([^/]+)(?:\/(.*))?$/);
    if (!match) return false;
    let id, parts;
    try {
      id = decodeURIComponent(match[1]);
      parts = (match[2] || '').split('/').map(decodeURIComponent);
    } catch {
      sendJson(res, 404, { ok: false, error: 'mod_route_not_found' });
      return true;
    }
    const mod = byId.get(id);
    if (parts[0] === MOD_UI_PATH_SEGMENT) {
      const [, generation, ...assetParts] = parts;
      const valid = assetParts.length && assetParts.every(part => part && part !== '.' && part !== '..' && !/[/\\\0]/.test(part));
      const relative = assetParts.join('/');
      const assets = mod?.status === 'loaded' ? mod.uiAssets : null;
      const content = req.method === 'GET' && valid && assets && assets.generation === generation ? assets.read(relative) : null;
      if (content) sendAsset(res, relative, content);
      else sendMissingModAsset(res, sendJson);
      return true;
    }
    if (!mod || mod.status !== 'loaded') { sendJson(res, 404, { ok: false, error: 'mod_not_found' }); return true; }
    const relative = parts.filter(Boolean).join('/');
    if (relative === '_core/telemetry') {
      if (coreApiCaller(req) || req.burrowApiToken) { sendJson(res, 403, { ok: false, error: 'boss_authorization_required' }); return true; }
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method_not_allowed' }); return true; }
      try {
        const body = await readJsonBody(req);
        const idKeys = ['turnId', 'inputId', 'conversationId'];
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).some(key => !['phase', 'status', ...idKeys].includes(key)) ||
          !['submit', 'stream', 'render'].includes(body.phase) || !['ok', 'error'].includes(body.status) ||
          idKeys.some(key => Object.hasOwn(body, key) && (typeof body[key] !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(body[key])))) {
          sendJson(res, 400, { ok: false, error: 'mod_telemetry_input_invalid' }); return true;
        }
        const ids = Object.fromEntries(idKeys.filter(key => Object.hasOwn(body, key)).map(key => [key, body[key]]));
        recordMod(id, `browser.${body.phase}`, body.status, ids);
        res.writeHead(204);
        res.end();
      } catch (error) {
        const code = String(error?.message || '');
        if (['invalid_json', 'json_structure_too_large', 'request_body_too_large', 'request_body_timeout', 'request_body_aborted'].includes(code)) {
          sendJson(res, error.statusCode, { ok: false, error: code });
        } else sendJson(res, 500, { ok: false, error: 'mod_telemetry_record_failed' });
      }
      return true;
    }
    // Core-owned control transport. HTTP is operator authority; hosted Mods use
    // their owner-bound capability. Never let an agent's Core API grant choose
    // another installed Mod's fictional conversation namespace.
    if (relative === '_core/conversations/v1') {
      if (coreApiCaller(req) || req.burrowApiToken) { sendJson(res, 403, { ok: false, error: 'boss_authorization_required' }); return true; }
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'method_not_allowed' }); return true; }
      if (!conversationService) { sendJson(res, 503, { ok: false, error: 'mod_conversations_unavailable' }); return true; }
      try { sendJson(res, 200, { ok: true, ...await conversationService.request(id, await readJsonBody(req)) }); }
      catch (error) {
        const code = String(error?.message || '');
        if (['invalid_json', 'json_structure_too_large', 'request_body_too_large', 'request_body_timeout', 'request_body_aborted'].includes(code)) {
          sendJson(res, error.statusCode, { ok: false, error: code }); return true;
        }
        const status = code === 'mod_capability_input_invalid' ? 400 : code.includes('not_found') ? 404 : /busy|conflict|retry_invalid|generation_stale|input_stopped/.test(code) ? 409 : code.includes('stopped') ? 503 : 500;
        sendJson(res, status, { ok: false, error: /^mod_(?:conversation|capability)_[a-z_]+$/.test(code) ? code : 'mod_conversation_request_failed' });
      }
      return true;
    }
    // Legacy static URLs carry no generation, even when ?v= is present. A
    // pre-migration tab must reload its catalog rather than import newer bytes.
    if (req.method === 'GET' && relative && isLegacyModUiPath(modUiRoots(mod.ui || {}), relative)) {
      sendMissingModAsset(res, sendJson);
      return true;
    }
    const routePath = relative ? `/${relative}` : '';
    let route = null; let params = null;
    for (const candidate of mod.routes) {
      if (candidate.method !== req.method) continue;
      const matched = matchRoute(candidate, routePath);
      if (matched) { route = candidate; params = matched; break; }
    }
    if (!route) { sendJson(res, 404, { ok: false, error: 'mod_route_not_found' }); return true; }
    try {
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readJsonBody(req) : null;
      const contextWrite = mod.contributions?.taskBoard?.projectContext === true &&
        projectContextWrite(projectContextRoute(mod.manifest?.contributions?.taskBoard ?? mod.contributions.taskBoard), req.method, routePath, body);
      const invoke = () => route.handler({
        auth: Object.freeze({
          enabled: req.burrowVerifiedAuth?.enabled === true,
          authenticated: req.burrowVerifiedAuth?.authenticated === true,
          ...(contextWrite?.skillAssignments !== undefined ? { projectSkillAssignments: true } : {}),
          ...(contextWrite?.revoke ? { projectContextReset: true } : {}),
        }),
        body, query: Object.fromEntries(url.searchParams), params, method: req.method, path: routePath,
        headers: Object.fromEntries(Object.entries(serializableHeaders(req.headers)).filter(([key]) =>
          !['authorization', 'cookie', 'proxy-authorization', 'x-api-key'].includes(key.toLowerCase()))),
      });
      const result = contextWrite ? await configureProjectContext({ req, owner: id, body, board, invoke, ...contextWrite }) : await invoke();
      sendModResult(res, sendJson, result);
    } catch (error) {
      const code = String(error?.code || '');
      if (code === 'mod_route_timeout') sendJson(res, 504, { ok: false, error: 'mod_route_timeout' });
      else if (['mod_host_exited', 'mod_host_disconnected', 'mod_host_error', 'mod_host_send_failed', 'mod_host_unavailable', 'mod_host_closed'].includes(code)) sendJson(res, 503, { ok: false, error: 'mod_unavailable' });
      else sendJson(res, Number(error?.statusCode) || 500, { ok: false, error: 'mod_route_failed' });
    }
    return true;
  };
}

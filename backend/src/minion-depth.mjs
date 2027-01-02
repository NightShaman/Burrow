import { DEFAULT_ELIGIBLE_HARNESSES, MINION_HARNESSES, NATIVE_HARNESSES } from './minion-harnesses.mjs';
import { normalizeAntigravityModelSelection, validateAntigravityModelSelection } from './antigravity-model-selection.mjs';
import { normalizeClaudeModelSelection, validateClaudeModelSelection } from './claude-model-selection.mjs';
import { normalizeCodexModelSelection, validateCodexModelSelection } from './codex-model-selection.mjs';
import { normalizeGeminiModelSelection, validateGeminiModelSelection } from './gemini-model-selection.mjs';

import { normalizeBurrowModelSelection } from './minion-model-selection.mjs';

const MODEL_FIELDS = MINION_HARNESSES.map(id => `${id}Model`);
const ENABLE_FIELDS = NATIVE_HARNESSES.map(id => `${id}Enabled`);
const MODEL_LOCK_FIELDS = MODEL_FIELDS.map(field => `${field}Locked`);
const SIMPLE_SETTINGS_FIELDS = ['maxDepth', 'defaultHarness', ...ENABLE_FIELDS,
  'defaultMinionProfileId', ...MODEL_FIELDS, ...MODEL_LOCK_FIELDS];

export const DEFAULT_MINION_DEPTH = 1;
// JSON integer precision is the representation boundary, not an execution policy.
export const MAX_MINION_DEPTH = Number.MAX_SAFE_INTEGER;
export const DEFAULT_MINION_HARNESS = 'burrow';

function validHarness(value) {
  return DEFAULT_ELIGIBLE_HARNESSES.includes(value); // Gemini and Antigravity are explicit per spawn.
}

function normalizeSettings(saved) {
  let burrowModel = null;
  try { burrowModel = normalizeBurrowModelSelection(saved?.burrowModel ?? null); } catch {}
  let codexModel = null;
  let claudeModel = null, geminiModel = null, antigravityModel = null;
  try { codexModel = normalizeCodexModelSelection(saved?.codexModel ?? null); } catch {}
  try { claudeModel = normalizeClaudeModelSelection(saved?.claudeModel ?? null); } catch {}
  try { geminiModel = normalizeGeminiModelSelection(saved?.geminiModel ?? null); } catch {}
  try { antigravityModel = normalizeAntigravityModelSelection(saved?.antigravityModel ?? null); } catch {}
  return {
    maxDepth: validMaxDepth(saved?.maxDepth) ? saved.maxDepth : DEFAULT_MINION_DEPTH,
    defaultHarness: validHarness(saved?.defaultHarness) ? saved.defaultHarness : DEFAULT_MINION_HARNESS,
    burrowModel,
    codexEnabled: typeof saved?.codexEnabled === 'boolean' ? saved.codexEnabled : Boolean(codexModel),
    claudeEnabled: typeof saved?.claudeEnabled === 'boolean' ? saved.claudeEnabled : Boolean(claudeModel),
    geminiEnabled: typeof saved?.geminiEnabled === 'boolean' ? saved.geminiEnabled : Boolean(geminiModel),
    antigravityEnabled: typeof saved?.antigravityEnabled === 'boolean' ? saved.antigravityEnabled : Boolean(antigravityModel),
    codexModel,
    claudeModel,
    geminiModel,
    antigravityModel,
    ...Object.fromEntries(Object.entries({ burrowModel, codexModel, claudeModel, geminiModel, antigravityModel }).map(([name, model]) => {
      const field = `${name}Locked`;
      return [field, model !== null && saved?.[field] === true];
    })),
    defaultMinionProfileId: typeof saved?.defaultMinionProfileId === 'string' ? saved.defaultMinionProfileId : null,
  };
}

function validMaxDepth(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export const MINION_GLOBAL_SETTINGS_KEY = 'minion_settings';
const settingsKey = agentId => agentId ? `minion_settings:${agentId}` : MINION_GLOBAL_SETTINGS_KEY;
export function minionOverrideEnabled(saved) {
  return typeof saved?.overrideEnabled === 'boolean' ? saved.overrideEnabled
    : Boolean(saved && Object.keys(saved).some(key => SIMPLE_SETTINGS_FIELDS.includes(key)));
}

/** Saved editor state and resolved runtime state share one resolution path. */
export async function readMinionSettingsState(metadata, agentId = null) {
  const global = normalizeSettings(await metadata?.get?.(MINION_GLOBAL_SETTINGS_KEY));
  if (!agentId) return global;
  const saved = await metadata?.get?.(settingsKey(agentId));
  const overrideEnabled = minionOverrideEnabled(saved);
  const stored = normalizeSettings(saved);
  return { ...stored, overrideEnabled, profileOverrides: saved?.profileOverrides || {},
    effective: overrideEnabled ? stored : global };
}
export async function readMinionSettings(metadata, agentId) {
  const state = await readMinionSettingsState(metadata, agentId);
  return state.effective || state;
}

export async function saveMinionSettings(metadata, agentId, input = {}, { models } = {}) {
  const object = input !== null && typeof input === 'object' && !Array.isArray(input);
  const hasDepth = object && Object.hasOwn(input, 'maxDepth');
  const hasHarness = object && Object.hasOwn(input, 'defaultHarness');
  const hasBurrow = object && Object.hasOwn(input, 'burrowModel');
  const enableFields = ENABLE_FIELDS.filter(key => object && Object.hasOwn(input, key));
  if (enableFields.some(key => typeof input[key] !== 'boolean')) throw Object.assign(new Error('minion_enabled_invalid'), { statusCode: 400 });
  const lockFields = MODEL_LOCK_FIELDS.filter(key => object && Object.hasOwn(input, key));
  if (lockFields.some(key => typeof input[key] !== 'boolean')) throw Object.assign(new Error('minion_model_lock_invalid'), { statusCode: 400 });
  const hasCodex = object && Object.hasOwn(input, 'codexModel');
  const hasClaude = object && Object.hasOwn(input, 'claudeModel');
  const hasGemini = object && Object.hasOwn(input, 'geminiModel');
  const hasAntigravity = object && Object.hasOwn(input, 'antigravityModel');
  const hasDefaultProfile = object && Object.hasOwn(input, 'defaultMinionProfileId');
  const hasOverride = object && Object.hasOwn(input, 'overrideEnabled');
  const hasProfiles = object && Object.hasOwn(input, 'profileOverrides');
  if ((hasOverride && (!agentId || typeof input.overrideEnabled !== 'boolean')) || (hasProfiles && !agentId)) throw Object.assign(new Error('minion_override_invalid'), { statusCode: 400 });
  if ((!hasBurrow && !enableFields.length && !lockFields.length && !hasDepth && !hasHarness && !hasCodex && !hasClaude && !hasGemini && !hasAntigravity && !hasDefaultProfile && !hasOverride && !hasProfiles) || (hasDepth && !validMaxDepth(input.maxDepth))) {
    throw Object.assign(new Error('minion_max_depth_invalid'), { statusCode: 400 });
  }
  if (hasHarness && !validHarness(input.defaultHarness)) {
    throw Object.assign(new Error('minion_default_harness_invalid'), { statusCode: 400 });
  }
  if (hasDefaultProfile && input.defaultMinionProfileId !== null && (typeof input.defaultMinionProfileId !== 'string' || !input.defaultMinionProfileId.trim())) throw Object.assign(new Error('minion_default_profile_invalid'), { statusCode: 400 });
  const burrowModel = hasBurrow ? normalizeBurrowModelSelection(input.burrowModel) : null;
  if (burrowModel) {
    const { validateBurrowProfileModel } = await import('./minion-profiles.mjs');
    await validateBurrowProfileModel(models, burrowModel);
  }
  const codexModel = hasCodex ? normalizeCodexModelSelection(input.codexModel) : null;
  if (codexModel) await validateCodexModelSelection(models, codexModel);
  const claudeModel = hasClaude ? normalizeClaudeModelSelection(input.claudeModel) : null;
  if (claudeModel) await validateClaudeModelSelection(models, claudeModel);
  const geminiModel = hasGemini ? normalizeGeminiModelSelection(input.geminiModel) : null;
  if (geminiModel) await validateGeminiModelSelection(models, geminiModel);
  const antigravityModel = hasAntigravity ? normalizeAntigravityModelSelection(input.antigravityModel) : null;
  if (antigravityModel) await validateAntigravityModelSelection(models, antigravityModel);
  if (hasProfiles) {
    const { validateMinionProfileOverrides } = await import('./minion-profiles.mjs');
    await validateMinionProfileOverrides(metadata, input.profileOverrides, models);
  }
  const key = settingsKey(agentId);
  // First customization starts from global defaults, not hard-coded blanks.
  // Toggle-only off does not seed: first enabling can still inherit newer globals.
  const update = saved => {
    const hasSavedDefaults = saved && SIMPLE_SETTINGS_FIELDS.some(k => Object.hasOwn(saved, k));
    const firstCustomization = agentId && !hasSavedDefaults && !(hasOverride && !input.overrideEnabled);
    const writeDefaults = firstCustomization || hasBurrow || enableFields.length > 0 || lockFields.length > 0 || hasDepth || hasHarness || hasCodex || hasClaude || hasGemini || hasAntigravity || hasDefaultProfile || (!agentId && !saved);
    const merge = seed => {
      const next = {
        ...(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}),
        ...(writeDefaults ? seed : {}),
        ...(agentId ? { overrideEnabled: hasOverride ? input.overrideEnabled : (saved ? minionOverrideEnabled(saved) : true) } : {}),
        ...(hasProfiles ? { profileOverrides: structuredClone(input.profileOverrides) } : {}),
        ...(hasDepth ? { maxDepth: input.maxDepth } : {}),
        ...(hasHarness ? { defaultHarness: input.defaultHarness } : {}),
        ...(hasBurrow ? { burrowModel } : {}),
        ...Object.fromEntries(enableFields.map(key => [key, input[key]])),
        ...(hasCodex ? { codexModel } : {}),
        ...(hasClaude ? { claudeModel } : {}),
        ...(hasGemini ? { geminiModel } : {}),
        ...(hasAntigravity ? { antigravityModel } : {}),
        ...(!Object.hasOwn(saved || {}, 'codexEnabled') && !enableFields.includes('codexEnabled') && hasCodex ? { codexEnabled: Boolean(codexModel) } : {}),
        ...(!Object.hasOwn(saved || {}, 'claudeEnabled') && !enableFields.includes('claudeEnabled') && hasClaude ? { claudeEnabled: Boolean(claudeModel) } : {}),
        ...(!Object.hasOwn(saved || {}, 'geminiEnabled') && !enableFields.includes('geminiEnabled') && hasGemini ? { geminiEnabled: Boolean(geminiModel) } : {}),
        ...(!Object.hasOwn(saved || {}, 'antigravityEnabled') && !enableFields.includes('antigravityEnabled') && hasAntigravity ? { antigravityEnabled: Boolean(antigravityModel) } : {}),
        ...(hasDefaultProfile ? { defaultMinionProfileId: input.defaultMinionProfileId } : {}),
      };
      for (const [index, field] of MODEL_FIELDS.entries()) {
        const key = MODEL_LOCK_FIELDS[index];
        if (Object.hasOwn(input, key)) {
          if (input[key] && !next[field]) throw Object.assign(new Error('minion_model_lock_requires_model'), { statusCode: 400 });
          next[key] = input[key];
        } else if (Object.hasOwn(input, field) && next[field] === null) {
          next[key] = false;
        }
      }
      return next;
    };
    return firstCustomization
      ? metadata.get(MINION_GLOBAL_SETTINGS_KEY).then(global => merge(normalizeSettings(global)))
      : merge(normalizeSettings(saved));
  };
  // The PostgreSQL metadata owner serializes partial updates, including insert.
  if (metadata.atomicUpdate) return normalizeSettings(await metadata.atomicUpdate(key, update));
  const settings = await update(await metadata.get(key));
  await metadata.set(key, settings);
  return normalizeSettings(settings);
}

// Runtime-owned lineage, never accepted from model tool arguments. At a leaf
// the spawning tool is absent and the executor independently rejects dispatch.
export function normalizeMinionDepth(input = {}) {
  const depth = Number.isInteger(input?.depth) && input.depth >= 0 ? input.depth : 0;
  return {
    depth,
    maxDepth: validMaxDepth(input?.maxDepth) ? input.maxDepth : DEFAULT_MINION_DEPTH,
    rootSessionId: typeof input?.rootSessionId === 'string' ? input.rootSessionId : null,
    rootRunId: typeof input?.rootRunId === 'string' ? input.rootRunId : null,
  };
}

export function canSpawnMinion(input) {
  const { depth, maxDepth } = normalizeMinionDepth(input);
  return depth < maxDepth;
}

export function nextMinionDepth(input, { sessionId = null, runId = null } = {}) {
  const current = normalizeMinionDepth(input);
  return {
    ...current,
    depth: current.depth + 1,
    rootSessionId: current.rootSessionId || sessionId,
    rootRunId: current.rootRunId || runId,
  };
}

export async function resolveTurnMinionDepth({ metadata, conversations, agentId, sessionId, runId } = {}) {
  const { maxDepth } = await readMinionSettings(metadata, agentId);
  const session = conversations?.getMetadata && agentId
    ? await conversations.getMetadata({ agentId, sessionId }) : null;
  if (session?.sessionKind === 'subagent' || session?.parentChild || session?.minionDepth?.depth > 0) {
    // Historical direct children have no depth marker. They remain leaves by
    // default; their identity must not become a new depth-zero root on reopen.
    const marker = session.minionDepth || {};
    const prior = normalizeMinionDepth({ ...marker, depth: Number.isInteger(marker.depth) && marker.depth > 0 ? marker.depth : 1 });
    return { ...prior, maxDepth: Math.min(maxDepth, prior.maxDepth) };
  }
  return { depth: 0, maxDepth, rootSessionId: sessionId || 'default', rootRunId: runId || null };
}

import { frontmatterMetadata } from './skill-frontmatter.mjs';
import { withManagedSkillSnapshot } from './managed-skill-publication.mjs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function sha256(text) {
  return `sha256:${createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')}`;
}

function normalizeId(value = '') {
  return String(value || '').trim();
}

function adminLifecycle(skill, overrides = {}) {
  const id = normalizeId(skill.id);
  if (skill.disabled === true || asArray(overrides.disabledSkillIds).includes(id)) return 'disabled';
  if (skill.experimental === true || asArray(overrides.experimentalSkillIds).includes(id)) return 'experimental';
  if (skill.deprecated === true || asArray(overrides.deprecatedSkillIds).includes(id)) return 'deprecated';
  return 'available';
}

async function findSkillBodies(skillsRoot, { managed = false } = {}) {
  const found = [];
  async function walk(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absolutePath = path.join(dir, entry.name);
      // Only the declared top-level directory can register a managed skill.
      // Nested SKILL.md assets must not claim other IDs (including Core IDs).
      if (entry.isDirectory()) {
        if (!managed || dir === skillsRoot) await walk(absolutePath);
      } else if (entry.isFile() && entry.name === 'SKILL.md' && (!managed || dir !== skillsRoot)) {
        found.push(absolutePath);
      }
    }
  }
  await walk(skillsRoot);
  return found.sort();
}



async function loadOwnedSkillRoot({ skillsRoot, owner, overrides = {} } = {}) {
  const root = path.resolve(skillsRoot);
  const bodies = await findSkillBodies(root, { managed: owner.scope === 'managed' });
  const skills = [];
  for (const absolutePath of bodies) {
    // The directory name is the skill ID. No registry or routing metadata exists.
    const id = normalizeId(path.basename(path.dirname(absolutePath)));
    if (!id) continue;
    const stat = await fs.stat(absolutePath);
    const header = await fs.readFile(absolutePath, 'utf8');
    const metadata = frontmatterMetadata(header);
    const lifecycle = adminLifecycle({ id }, overrides);
    skills.push({
      id,
      name: metadata.name || id,
      description: metadata.description || '',
      priority: 0,
      path: path.relative(root, absolutePath),
      sourcePath: path.relative(root, absolutePath),
      absolutePath,
      bytes: stat.size,
      // A body hash is computed only when this selected skill is actually loaded.
      version: null,
      sourceExists: true,
      owner,
      ownership: { scope: owner.scope, agentId: owner.agentId || null, skillsRoot: root },
      lifecycle,
      available: lifecycle !== 'disabled',
      portability: { memoryIndexable: true, memoryStoresBody: false },
    });
  }
  return skills;
}

function compactSkill(skill) {
  return {
    id: skill.id,
    name: skill.name || skill.id,
    description: skill.description || '',
    domains: asArray(skill.domains),
    paths: asArray(skill.paths),
    priority: Number(skill.priority || 0),
    path: skill.path,
    sourcePath: skill.sourcePath || skill.path,
    absolutePath: skill.absolutePath || null,
    version: skill.version || null,
    lifecycle: skill.lifecycle || 'available',
    available: skill.available !== false,
    owner: skill.owner || null,
    ownership: skill.ownership || null,
    memoryProjects: asArray(skill.memoryProjects),
    memoryTopics: asArray(skill.memoryTopics),
  };
}

/**
 * Build an agent's effective skill catalog from ownership only.
 * Agent-owned entries shadow shared entries with the same id.
 */
export async function loadEffectiveSkillCatalog({ workspaceRoot, agentId, agentRuntime = null, overrides = {}, skillStore = null } = {}) {
  const runtimeAgentId = agentRuntime?.agentId == null ? null : normalizeId(agentRuntime.agentId);
  const runtimeAgentWorkspace = agentRuntime?.agentWorkspaceRoot ? path.resolve(agentRuntime.agentWorkspaceRoot) : null;
  const runtimeSkillsRoot = agentRuntime?.skillsRoot ? path.resolve(agentRuntime.skillsRoot) : null;
  if (agentRuntime && (!runtimeAgentId || !runtimeAgentWorkspace || !runtimeSkillsRoot)) throw new Error('agent_runtime_context_required');
  if (!agentRuntime && !workspaceRoot) throw new Error('workspaceRoot is required');
  if (!agentRuntime && !agentId) throw new Error('agentId is required');
  const workspace = path.resolve(workspaceRoot || path.dirname(runtimeAgentWorkspace));
  const resolvedAgentId = runtimeAgentId || normalizeId(agentId);
  const globalRoot = path.join(workspace, 'global', 'skills');
  const managedRoot = path.join(workspace, 'global', 'managed-skills');
  // Historical "global" agents must not claim workspace/global/skills as private,
  // including when an older runtime context still supplies that shared path.
  const agentRoot = resolvedAgentId === 'global' && (!runtimeSkillsRoot || runtimeSkillsRoot === globalRoot)
    ? path.join(workspace, 'global', 'agent-skills')
    : runtimeSkillsRoot || path.join(workspace, resolvedAgentId, 'skills');
  const [globalSkills, managedSkills, agentSkills] = await Promise.all([
    loadOwnedSkillRoot({ skillsRoot: globalRoot, owner: { scope: 'global', agentId: null }, overrides }),
    withManagedSkillSnapshot(managedRoot, () => loadOwnedSkillRoot({ skillsRoot: managedRoot, owner: { scope: 'managed', agentId: null, readOnly: true }, overrides })),
    loadOwnedSkillRoot({ skillsRoot: agentRoot, owner: { scope: 'agent', agentId: resolvedAgentId }, overrides }),
  ]);
  let databaseSkills = [];
  if (skillStore) {
    databaseSkills = (await skillStore.effective(resolvedAgentId))
      .filter(skill => !(skill.id === 'burrow-runtime' && skill.contentOwner === 'bundled'))
      .map((skill) => ({
        ...skill,
        ...(asArray(overrides.disabledSkillIds).includes(skill.id) ? { lifecycle: 'disabled', available: false } : {}),
        priority: 0, path: skill.storage === 'filesystem' ? 'SKILL.md' : null, sourcePath: null,
        absolutePath: skill.storage === 'filesystem' && skill.installedPath ? path.join(skill.installedPath,'SKILL.md') : null,
        sourceExists: true, owner: { scope: skill.global && !skill.agentAssigned ? 'global' : 'agent', agentId: skill.global && !skill.agentAssigned ? null : resolvedAgentId },
        ownership: { scope: skill.storage || 'postgres', agentId: skill.global && !skill.agentAssigned ? null : resolvedAgentId, contentOwner: skill.contentOwner, storage: skill.storage || 'postgres' },
        portability: { memoryIndexable: true, memoryStoresBody: false },
      }));
  }
  // Only operator content can shadow managed instructions. Never elevate a
  // Git/bundled row by assignment or a Mod by its declared name. Workspace
  // files break ties within one scope; scope outranks storage.
  const effective = new Map(databaseSkills.map(skill => [skill.id, skill]));
  for (const skill of managedSkills) effective.set(skill.id, skill);
  for (const [scope, files] of [['global', globalSkills], ['agent', agentSkills]]) {
    for (const skill of databaseSkills) {
      if (skill.owner.scope === scope && skill.contentOwner === 'operator' && skill.available !== false) {
        effective.set(skill.id, skill);
      }
    }
    for (const skill of files) effective.set(skill.id, skill);
  }
  const skills = [...effective.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return {
    workspaceRoot: workspace,
    agentId: resolvedAgentId,
    roots: { global: globalRoot, managed: managedRoot, agent: agentRoot },
    overrides: {
      disabledSkillIds: asArray(overrides.disabledSkillIds).map(String),
      experimentalSkillIds: asArray(overrides.experimentalSkillIds).map(String),
      deprecatedSkillIds: asArray(overrides.deprecatedSkillIds).map(String),
    },
    skills,
    availableSkills: skills.filter((skill) => skill.available),
    unavailableSkills: skills.filter((skill) => !skill.available),
  };
}

export function skillManifest(skill) {
  return compactSkill(skill);
}

export function selectCatalogSkills({ catalog = [], ids = [], source = 'model-selected' } = {}) {
  const byId = new Map(asArray(catalog).map((skill) => [String(skill.id), skill]));
  const selected = [];
  const rejected = [];
  for (const id of unique(asArray(ids).map(String))) {
    const skill = byId.get(id);
    if (!skill) {
      rejected.push({ id, reason: 'skill_not_in_effective_catalog' });
      continue;
    }
    if (skill.available === false) {
      rejected.push({ id, reason: `skill_${skill.lifecycle || 'unavailable'}` });
      continue;
    }
    selected.push({
      ...compactSkill(skill),
      ...(skill.source === 'postgres' || skill.contentOwner === 'git' ? { source: 'postgres', skillContent: skill.content } : {}),
      selection: {
        source,
        owner: skill.owner || null,
        lifecycle: skill.lifecycle || 'available',
      },
    });
  }
  return { selected, rejected };
}

// Only explicitly loaded/requested skill bodies belong in the prompt. The catalog is advertised separately; it never guesses relevance.
export function promptEligibleSkills({ catalog = [], selected = [] } = {}) {
  const selectedById = new Map(asArray(selected).map((skill) => [String(skill.id), skill]));
  return asArray(catalog)
    .filter((skill) => skill.available !== false)
    .filter((skill) => selectedById.has(String(skill.id)))
    .map((skill) => {
      const selectedSkill = selectedById.get(String(skill.id));
      return { ...compactSkill(skill), ...(selectedSkill?.selection ? { selection: selectedSkill.selection } : {}), promptInclusion: 'agent-loaded' };
    });
}

export function buildSkillCapabilitySnapshot({ selected = [], catalog = [], rejected = [] } = {}) {
  return {
    source: 'ownership-derived-catalog',
    selected: asArray(selected).map((skill) => ({
      id: skill.id,
      selection: skill.selection || null,
      owner: skill.owner || null,
      lifecycle: skill.lifecycle || 'available',
      version: skill.version || null,
    })),
    catalog: asArray(catalog).map(skillManifest),
    rejected: asArray(rejected),
  };
}

export function buildSkillMemoryIndex(skills = [], { namespace = 'skills' } = {}) {
  return asArray(skills).map((skill) => ({
    namespace,
    type: 'skill_metadata',
    id: skill.id,
    name: skill.name || skill.id,
    description: skill.description || '',
    sourcePath: skill.sourcePath || skill.path || null,
    version: skill.version || null,
    lifecycle: skill.lifecycle || 'available',
    available: skill.available !== false,
    owner: skill.owner || null,
    ownership: skill.ownership || null,
    memoryProjects: asArray(skill.memoryProjects),
    memoryTopics: asArray(skill.memoryTopics),
    portability: { memoryStoresBody: false, ...(skill.portability || {}) },
  }));
}

export function compareMemorySkillIndex({ memoryEntries = [], filesystemSkills = [] } = {}) {
  const byId = new Map(asArray(filesystemSkills).map((skill) => [String(skill.id), skill]));
  return asArray(memoryEntries).map((entry) => {
    const fsSkill = byId.get(String(entry.id));
    const stale = Boolean(fsSkill && entry.version && fsSkill.version && entry.version !== fsSkill.version);
    return {
      ...entry,
      lifecycle: !fsSkill ? 'missing' : stale ? 'stale' : fsSkill.lifecycle || 'available',
      stale,
      missing: !fsSkill,
      filesystemVersion: fsSkill?.version || null,
      sourcePath: fsSkill?.sourcePath || entry.sourcePath || null,
    };
  });
}

export async function loadSelectedSkillText(rootDir, selected, { maxTotalChars = Infinity, maxPerSkillChars = Infinity } = {}) {
  const out = [];
  let remaining = Number.isFinite(maxTotalChars) ? Math.max(0, Number(maxTotalChars)) : Infinity;
  for (const item of asArray(selected)) {
    try {
      const sourcePath = item.absolutePath || path.resolve(rootDir, item.path || item.sourcePath || '');
      const readBody = () => fs.readFile(sourcePath, 'utf8');
      const fullContent = item.source === 'postgres' ? String(item.skillContent ?? item.content ?? '')
        : item.owner?.scope === 'managed'
          ? await withManagedSkillSnapshot(item.ownership?.skillsRoot || path.dirname(path.dirname(sourcePath)), readBody)
          : await readBody();
      const sourceBytes = Buffer.byteLength(fullContent, 'utf8');
      const allowed = Math.min(fullContent.length, remaining, Number.isFinite(maxPerSkillChars) ? Math.max(0, Number(maxPerSkillChars)) : Infinity);
      const content = fullContent.slice(0, allowed);
      remaining -= content.length;
      out.push({ ...item, content, contentTruncated: content.length < fullContent.length, sourceChars: fullContent.length, sourceBytes, version: sha256(fullContent) });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      out.push({ ...item, sourceExists: false, missing: true, error: 'skill_source_missing', content: '' });
    }
  }
  return out;
}

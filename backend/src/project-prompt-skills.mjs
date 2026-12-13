import { selectCatalogSkills } from './skill-catalog.mjs';

// Resolve operator associations by Settings identity on every turn. An agent
// workspace file of the same name must not replace a project skill. Keep the
// body out of the planner, session metadata, and discovery tool catalog.
export async function projectPromptSkills({ stores, project, existing = [], managementSkillIds = [] }) {
  if (!project?.id || (!project.skillIds?.length && !managementSkillIds.length) || !stores?.skills?.get) return existing;
  const ids = [...new Set([...(project.skillIds ?? []), ...managementSkillIds])];
  const catalog = [];
  for (const id of ids) {
    const skill = await stores.skills.get(id);
    if (skill?.id !== id || skill.lifecycle === 'disabled' || skill.available === false) continue;
    catalog.push({ ...skill, owner: { scope: 'project', projectId: project.id },
      ownership: { scope: 'project', projectId: project.id, storage: skill.storage, contentOwner: skill.contentOwner } });
  }
  const { selected } = selectCatalogSkills({ catalog, ids, source: 'operator-project' });
  const included = new Set(selected.map(s => s.id));
  return [...existing.filter(s => !included.has(s.id)), ...selected.map(s => ({ ...s, promptInclusion: 'project',
    reasons: [`Selected for project ${project.id}. Procedural guidance only; not authorization.`] }))];
}

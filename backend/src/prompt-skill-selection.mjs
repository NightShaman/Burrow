import path from 'node:path';
import { buildSkillCapabilitySnapshot, loadEffectiveSkillCatalog, promptEligibleSkills } from './skill-catalog.mjs';
import { requireAgentId, resolveSkillsConfig } from './config.mjs';

export async function resolvePromptSkillPlan({ rootDir, workspaceContext = {}, skillConfig = null, availableSkills = null, turnPlan = null } = {}) {
  const resolvedSkillConfig = skillConfig || resolveSkillsConfig({});
  // Standalone routing can run before setup, but cannot discover private skills.
  const { agentId } = resolvedSkillConfig;
  let catalog = availableSkills ?? [];
  if (!availableSkills && agentId != null) {
    catalog = (await loadEffectiveSkillCatalog({
      workspaceRoot: resolvedSkillConfig.workspaceRoot || workspaceContext.workspaceRoot || path.join(rootDir, 'workspace'),
      agentId: requireAgentId(agentId),
      overrides: resolvedSkillConfig,
    })).skills;
  }

  // A planner does not select skills. It may observe a catalog, but only an
  // explicit load or operator project binding includes a body at rendering.
  const selected = [];
  const promptSkills = promptEligibleSkills({ catalog, selected });
  const skills = {
    selected,
    catalog: catalog.map((skill) => ({
      id: skill.id,
      name: skill.name || skill.id,
      description: skill.description || '',
      owner: skill.owner,
      lifecycle: skill.lifecycle,
      available: skill.available !== false,
      version: skill.version,
    })),
    rejected: [],
    snapshot: buildSkillCapabilitySnapshot({ selected, catalog, rejected: [] }),
  };

  return {
    skillConfig: resolvedSkillConfig,
    skills,
    promptSkills,
    skillIndex: {
      total: catalog.length,
      available: catalog.filter((skill) => skill.available !== false).length,
      unavailable: catalog.filter((skill) => skill.available === false).length,
    },
  };
}

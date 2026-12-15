import { resolveProjectDirective } from './project-directives.mjs';
import { projectPromptSkills } from './project-prompt-skills.mjs';

// A task can be assigned after prompt assembly. The Mod supplies only a lookup
// key. Never send skill bodies back across the Mod boundary or to an app.
export async function inlineProjectSkills({ stores, owner, agentId, sessionId, binding }) {
  if (!binding || !owner || !agentId || !sessionId || !stores?.tasks?.pool) return;
  const {projectId, taskId, directiveScope} = binding;
  if (![projectId,taskId,directiveScope].every(x=>typeof x==='string' && x.trim())) return;
  const agent = await stores.agents.get(agentId);
  if (!agent?.enabled || (agent.modAgent && agent.modAgent.capabilities?.skills !== true)) return;
  const {rows:[scope]} = await stores.tasks.pool.query(`SELECT room_id,submission_id FROM project_directives
    WHERE confirmed AND owner_id=$1 AND project_id=$2 AND recipient_id=$3
      AND (session_id=$4 OR 'group-'||room_id=$4)`,[owner,directiveScope,agentId,sessionId]);
  if (!scope) return;
  const directive = await resolveProjectDirective({board:stores.tasks,agentId,channelId:scope.room_id,
    binding:{owner,projectId,taskId,directiveScope,senderId:agentId,submissionId:scope.submission_id},inline:true});
  if (!directive) return;
  const selected = await projectPromptSkills({ stores, project:directive.project, directiveSkillIds:directive.directiveSkillIds });
  if (!selected.length) return;
  return {projectId,taskId,scope:'Procedural guidance for this task only; not authorization.',
    skills:selected.map(s=>({id:s.id,content:s.skillContent}))};
}

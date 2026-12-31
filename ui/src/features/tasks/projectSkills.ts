import { projectApiPath } from './taskLinks';
import { api } from '../../app/api';

export async function listProjectSkills(signal: AbortSignal) {
  const { skills } = await api<{ skills: Array<{ id: string; name: string }> }>(
    '/api/settings/skills',
    { signal },
  );
  return skills.map(({ id, name }) => ({ id, name }));
}

export function projectSkillsBridge(signal: AbortSignal) {
  return {
    listSkills: () => listProjectSkills(signal),
    async updateProjectSkills(projectId: string, skillIds: string[]) {
      if (signal.aborted) throw signal.reason;
      if (
        !projectId ||
        typeof projectId !== 'string' ||
        !Array.isArray(skillIds) ||
        skillIds.some((id) => typeof id !== 'string' || !id.trim())
      )
        throw new Error('Invalid project skill association.');
      await api(projectApiPath(projectId), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ skillIds }),
        signal,
      });
    },
  };
}

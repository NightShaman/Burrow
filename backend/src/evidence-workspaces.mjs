import { normalizePostgresPool } from './postgres-foundation.mjs';
import path from 'node:path';
import { requireAgentId, resolveRuntimeStateConfig } from './config.mjs';

// The owner supplies the registry, readers attach without scanning the database.
// An alias can be a workspace child, but cannot claim another agent's root.
export function evidenceAliases(state,ids) {
  const workspace=path.resolve(state.workspaceRoot);
  const aliases=new Map();
  const env=resolveRuntimeStateConfig({args:{runtime_root:state.runtimeRoot}});
  for (const config of [env,state]) {
    if (!config.agentId || path.resolve(config.workspaceRoot)!==workspace) continue;
    const id=requireAgentId(config.agentId);
    ids.add(id);
    const root=path.resolve(config.agentWorkspaceRoot ?? config.dataRoot ?? path.join(workspace,id));
    if (root===path.join(workspace,id)) continue;
    if (root===workspace || root===path.resolve(state.runtimeRoot) ||
        (aliases.has(id) && aliases.get(id)!==root) ||
        [...aliases].some(([other,value])=>other!==id && value===root)) throw new Error('subagent_root_conflict');
    aliases.set(id,root);
  }
  for (const root of aliases.values()) {
    const relative=path.relative(workspace,root);
    if (ids.has(relative.split(path.sep)[0])) throw new Error('subagent_root_conflict');
  }
  return aliases;
}

const reserved=new WeakMap();
export function reserveAliases(pool,workspace,aliases) {
  pool=normalizePostgresPool(pool);
  const slots=reserved.get(pool) ?? new Set();
  const ids=new Set([...aliases.values()].map(root=>path.relative(workspace,root).split(path.sep)[0]));
  slots.add(ids);
  reserved.set(pool,slots);
  return ()=>slots.delete(ids);
}
export function checkAgentRoot(pool,id) {
  for (const ids of reserved.get(normalizePostgresPool(pool)) ?? []) if (ids.has(id)) {
    throw Object.assign(new Error('subagent_root_conflict'),{statusCode:409});
  }
}

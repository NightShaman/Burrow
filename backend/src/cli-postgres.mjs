import { requireAgentId } from './config.mjs';
import { createPostgresApplication } from './postgres-composition.mjs';
import { resolvePostgresRuntimeEnv } from './postgres-startup.mjs';
import { postgresConfig } from './postgres-foundation.mjs';
import { settingsKeyFromEnvironment } from './settings-key.mjs';
import { loadRuntimeConfig } from './runtime-config-loader.mjs';

// CLI readers connect to the running authority; they do not start PostgreSQL.
export async function withCliPostgres({ rootDir, args = {}, env = process.env,
  compose = createPostgresApplication, loadConfig = loadRuntimeConfig, optionalAgent = false, execution = false, resolveModelCredentials = false,
} = {}, operation) {
  const resolvedEnv = resolvePostgresRuntimeEnv({ env });
  const requested = args.agent_id ?? env.BURROW_AGENT_ID;
  const agentId = optionalAgent && !requested ? null : requireAgentId(requested);
  const application = await compose({ poolConfig: postgresConfig(resolvedEnv),
    encryptionKey: settingsKeyFromEnvironment(env),
    runtimeRoot: env.BURROW_RUNTIME_ROOT || env.BURROW_DATA_ROOT });
  let releaseEvidence;
  try {
    const agent = agentId ? await application.stores.agents.get(agentId) : null;
    if (agentId && !agent) throw new Error('agent_not_found');
    if (execution && !agent?.enabled) throw new Error('agent_disabled');
    if (execution && agent.modAgent) throw new Error('mod_agent_runtime_required');
    if (execution && agent.executionEnvironment?.kind === 'remote') throw new Error('remote_agent_runtime_required');
    const runtime = await loadConfig({ rootDir, args: { ...args, agent_id: agentId || '' }, stores: application.stores,
      tolerateModelResolutionError: !resolveModelCredentials, resolveModelCredentials });
    if (application.pool && runtime.runtimeState) {
      const { mountEvidence } = await import('./postgres-evidence.mjs');
      releaseEvidence = await mountEvidence({pool: application.pool, state: runtime.runtimeState, bindOnly: true});
    }
    return await operation({ application, runtime, agent });
  } finally {
    releaseEvidence?.();
    await application.close();
  }
}

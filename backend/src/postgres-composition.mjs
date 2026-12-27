import { PostgresMemoryEraStore } from './postgres-memory-era-store.mjs';
import { createInnerSelf } from './inner-self.mjs';
import { threadAssignmentReader } from './calling-thread-grants.mjs';
import { PostgresOperatorDecisionStore } from './postgres-operator-decision-store.mjs';
import { PostgresModConversationStore } from './postgres-mod-conversation-store.mjs';
import { PostgresGroupChannelStore } from './postgres-group-channel-store.mjs';
import { configureGroupChannelStore } from './group-channel-store.mjs';
import { resolveRuntimeStateConfig } from './config.mjs';
import { PostgresGroupChatWakeStore } from './postgres-group-chat-wake-store.mjs';
import { groupChatServiceForStores } from './group-chat-service.mjs';
import { BrainEmbeddingProvider } from './brain-embedding-provider.mjs';
import { PostgresTaskWorkflowWaitStore } from './postgres-task-workflow-wait-store.mjs';
import { PostgresWorkflowFollowThroughStore } from './postgres-workflow-follow-through-store.mjs';
import path from 'node:path';
import { createModReporting } from './mod-reporting.mjs';
import { PostgresAgentRunFeed } from './postgres-agent-run-feed.mjs';
import { createSessionRecallBackfillWorker } from './postgres-session-recall-backfill.mjs';
import { PostgresConversationEmbeddings } from './postgres-conversation-embeddings.mjs';
import { PostgresAgentReferenceImageStore } from './postgres-agent-reference-image-store.mjs';
import { startArchiveChatBackfill } from './postgres-archive-chat-backfill.mjs';
import { PostgresChatInputStore } from './postgres-chat-input-store.mjs';
import { PostgresCompletionEventSettingsStore } from './postgres-completion-event-settings-store.mjs';
import { attemptResourceClosers } from './background-lifecycle.mjs';
import { PostgresCompletionEventStore } from './postgres-completion-event-store.mjs';
import { PostgresSkillSources } from './postgres-skill-sources.mjs';
import { PostgresLiveRunSteering } from './postgres-live-run-steering.mjs';
import { startOperatorInstantBackfill } from './postgres-operator-backfill.mjs';
import { PostgresBrainEmbeddings } from './postgres-brain-embeddings.mjs';
import { PostgresBrainStore } from './postgres-brain-store.mjs';
import { PostgresMcpProviderStateStore } from './postgres-mcp-provider-state-store.mjs';
import { PostgresDreamExtractionStore } from './postgres-dream-extraction-store.mjs';
import { PostgresAlbdruckStore } from './postgres-albdruck-store.mjs';
import { createPostgresModDistributionRepository } from './postgres-mod-distribution-repository.mjs';
import { postgresModStoreFactory, enabledPostgresMods, publishPostgresModCatalog } from './postgres-mod-store.mjs';
import { createPostgresPool, closePostgresPool } from './postgres-foundation.mjs';
import { PostgresAgentRegistryStore } from './postgres-agent-registry.mjs';
import { PostgresAgentProfileStore } from './postgres-agent-profile-store.mjs';
import { PostgresModelSettingsStore } from './postgres-model-settings-store.mjs';
import { PostgresMcpAppStore } from './postgres-mcp-app-store.mjs';
import { PostgresMcpSettingsStore } from './postgres-mcp-settings-store.mjs';
import { PostgresTaskBoardStore } from './postgres-task-board-store.mjs';
import { PostgresScheduledJobStore } from './postgres-scheduled-job-store.mjs';
import { PostgresDreamSettingsStore } from './postgres-dream-settings-store.mjs';
import { PostgresDreamDiaryStore } from './postgres-dream-diary-store.mjs';
import { PostgresDreamCycleReceiptStore } from './postgres-dream-cycle-receipt-store.mjs';
import { PostgresContinuityHandoffStore } from './postgres-continuity-handoff-store.mjs';
import PostgresForgeStore from './postgres-forge-store.mjs';
import { PostgresWorkingMemoryStore } from './postgres-working-memory-store.mjs';
import { PostgresApiTokenStore } from './postgres-api-token-store.mjs';
import { PostgresSkillSettingsStore } from './postgres-skill-settings-store.mjs';
import PostgresSetupStateStore from './postgres-setup-state-store.mjs';
import PostgresSettingsMetadataStore from './postgres-settings-metadata-store.mjs';
import { PostgresSessionStore } from './postgres-session-store.mjs';
import PostgresUiAuthSecretStore from './postgres-ui-auth-secret-store.mjs';
import PostgresOtelSettingsStore from './postgres-otel-settings-store.mjs';
import PostgresRetentionSettingsStore from './postgres-retention-settings-store.mjs';
import { PostgresModGenerationStore } from './postgres-mod-generation-store.mjs';
import { PostgresModMinionStore } from './postgres-mod-minion-store.mjs';
import { PostgresModFollowThroughStore } from './postgres-mod-follow-through-store.mjs';
import { PostgresModExternalTurnStore } from './postgres-mod-external-turn-store.mjs';
import PostgresWorkingMemoryRetentionSettingsStore from './postgres-working-memory-retention-settings-store.mjs';

import { migratePostgres } from './postgres-migrations.mjs';
import './postgres-application-schema.mjs';

/** Compose PostgreSQL stores around one explicitly owned or borrowed pool.
 * CLI readers use this factory; the UI server composes its own startup stores. */
export async function createPostgresApplication({
  pool,
  poolConfig,
  PoolClass,
  encryptionKey,
  retention,
  runtimeRoot,
  evidenceState,
  groupChannelRoot = null,
  resolveAgent,
  resolveOperator,
  connections,
  resolveConfig,
  runtimeInstanceId,
  ownerId,
  clock,
  bootstrapSampleIdentities,
  operatorBackfillOptions,
  logger = console,
} = {}) {
  let releaseEvidence;
  const ownedPool = !pool;
  const sharedPool = pool || createPostgresPool({ config: poolConfig, ...(PoolClass ? { PoolClass } : {}) });
  const common = { pool: sharedPool, ownsPool: false };
  try {
    await migratePostgres(sharedPool);
    const state = resolveRuntimeStateConfig({ args: { agent_id: '', ...(runtimeRoot ? { runtime_root: runtimeRoot } : {}) } });
    const metadataRoot = (typeof groupChannelRoot === 'function' ? await groupChannelRoot() : groupChannelRoot) || state.sharedRoot;
    const rooms = new PostgresGroupChannelStore({ pool: sharedPool });
    // Only the checkpointed, read-only legacy importer uses the original directory.
    // The live store, admission gates and scheduler all share one neutral key.
    const legacyRoot = metadataRoot === state.sharedRoot
      ? process.env.BURROW_AGENT_WORKSPACE_ROOT || path.join(state.workspaceRoot, 'hatchet')
      : metadataRoot;
    await rooms.importLegacy(legacyRoot);
    await configureGroupChannelStore({ rootDir: metadataRoot, store: rooms, importLegacy: false });
    const workingMemoryRetention = new PostgresWorkingMemoryRetentionSettingsStore({ ...common, ...(clock ? { clock } : {}) });
    const referenceImages = new PostgresAgentReferenceImageStore({ pool: sharedPool, runtimeRoot, logger });
    const modStoreFactory = postgresModStoreFactory({ pool: sharedPool, key: encryptionKey });
    const memoryEras = new PostgresMemoryEraStore(common);
    const stores = {
    memoryEras,
    referenceImages,
    reporting: createModReporting(sharedPool),
    agentRuns: new PostgresAgentRunFeed(common),
    steering: new PostgresLiveRunSteering({ ...common, ...(clock ? { clock } : {}) }),
    brains: new PostgresBrainStore(common),
    agents: new PostgresAgentRegistryStore({ ...common, bootstrapSampleIdentities, referenceImages }),
    profiles: new PostgresAgentProfileStore({ ...common, ...(clock ? { clock } : {}) }),
    models: new PostgresModelSettingsStore({ ...common, key: encryptionKey, logger, ...(clock ? { clock } : {}) }),
    mcpProviderStates: new PostgresMcpProviderStateStore(common),
    mcp: new PostgresMcpSettingsStore({ ...common, key: encryptionKey }),
    mcpApps: new PostgresMcpAppStore(common),
    tasks: new PostgresTaskBoardStore({ ...common, ...(clock ? { clock } : {}) }),
    modConversations: new PostgresModConversationStore(common),
    generations: new PostgresModGenerationStore({ ...common, ...(clock ? { clock } : {}) }),
    readThreadAssignment: threadAssignmentReader(modStoreFactory),
    minions: new PostgresModMinionStore({ ...common, ...(clock ? { clock } : {}) }),
    followThrough: new PostgresModFollowThroughStore(common),
    externalTurns: new PostgresModExternalTurnStore({ ...common, ...(clock ? { clock } : {}) }),
    scheduledJobs: new PostgresScheduledJobStore({ ...common, rootDir: metadataRoot, ...(clock ? { clock } : {}) }),
    groupChatWakes: new PostgresGroupChatWakeStore(common),
    dreamSettings: new PostgresDreamSettingsStore(common),
    dreamExtractions: new PostgresDreamExtractionStore(common),
    dreamDiary: new PostgresDreamDiaryStore(common),
    dreamCycles: new PostgresDreamCycleReceiptStore({ ...common, ...(clock ? { clock } : {}), ...(runtimeInstanceId ? { runtimeInstanceId } : {}) }),
    continuity: new PostgresContinuityHandoffStore(common),
    forge: new PostgresForgeStore({ ...common, referenceImages, runtimeRoot, resolveAgent, resolveOperator, connections, resolveConfig, ...(ownerId ? { ownerId } : {}) }),
    workingMemory: new PostgresWorkingMemoryStore({ ...common, retention: retention || (client => workingMemoryRetention.read(client)), ...(clock ? { clock } : {}) }),
    apiTokens: new PostgresApiTokenStore({ pool: sharedPool, ...(clock ? { clock } : {}) }),
    skillSources: new PostgresSkillSources({ ...common, ...(clock ? { clock } : {}) }),
    skills: new PostgresSkillSettingsStore({ ...common, ...(runtimeRoot ? { packageRoot: path.join(runtimeRoot, 'skill-packages') } : {}), ...(clock ? { clock } : {}) }),
    setupState: new PostgresSetupStateStore({ ...common, ...(clock ? { clock } : {}) }),
    retentionSettings: new PostgresRetentionSettingsStore({ ...common, ...(clock ? { clock } : {}) }),
    workingMemoryRetention,
    uiAuthSecrets: new PostgresUiAuthSecretStore({ ...common, key: encryptionKey, ...(clock ? { clock } : {}) }),
    opentelemetry: new PostgresOtelSettingsStore({ ...common, key: encryptionKey, ...(clock ? { clock } : {}) }),
    metadata: new PostgresSettingsMetadataStore({ ...common, ...(clock ? { clock } : {}) }),
    chatInputs: new PostgresChatInputStore({ ...common, ...(clock ? { clock } : {}) }),
    completionEvents: new PostgresCompletionEventStore({ ...common, key: encryptionKey }),
    taskWorkflowWaits: new PostgresTaskWorkflowWaitStore(common),
    workflowFollowThrough: new PostgresWorkflowFollowThroughStore(common),
    completionEventSettings: new PostgresCompletionEventSettingsStore({ ...common, key: encryptionKey, ...(clock ? { clock } : {}) }),
    conversations: new PostgresSessionStore({ ...common, memoryEras, ...(clock ? { clock } : {}) }),
    };
    stores.innerSelf = createInnerSelf({pool:sharedPool, stores, runtimeRoot});
    stores.brainEmbeddings = new PostgresBrainEmbeddings({ pool: sharedPool, models: stores.models, provider: new BrainEmbeddingProvider({models:stores.models,workload:'brain-embedding'}), logger });
    stores.completionEvents.workflowFollowThroughWake = () => stores.workflowFollowThrough.publish();
    stores.operatorDecisions = new PostgresOperatorDecisionStore({ ...common, workflowFollowThrough: stores.workflowFollowThrough });
    stores.followThrough.workflowFollowThrough = stores.workflowFollowThrough;
    stores.brains.embeddings = stores.brainEmbeddings;
    stores.conversationEmbeddings = new PostgresConversationEmbeddings({ pool: sharedPool, models: stores.models, settings: stores.brainEmbeddings, provider: new BrainEmbeddingProvider({models:stores.models,workload:'conversation-embedding'}), logger });
    stores.brainEmbeddings.memoryEras = stores.conversationEmbeddings.memoryEras = memoryEras;
    stores.brainEmbeddings.conversations = stores.conversationEmbeddings;
    stores.conversations.embeddings = stores.conversationEmbeddings;
    stores.sessionRecallBackfill = createSessionRecallBackfillWorker({pool:sharedPool,onError:({code})=>logger?.warn?.('session_recall_backfill_unavailable',{code})});
    stores.brainEmbeddings.lexical = stores.sessionRecallBackfill;
    stores.albdruck = new PostgresAlbdruckStore({ pool: sharedPool, resolveOriginal: (ref, client) => stores.conversations.resolveOriginal(ref, client), searchHistory: input => stores.conversations.history(input) });
    await stores.agents.bootstrap();
    if (evidenceState) {
      const { mountEvidence } = await import('./postgres-evidence.mjs');
      releaseEvidence = await mountEvidence({pool: sharedPool, state: evidenceState, agents: stores.agents});
    }
    await stores.forge.init();
    stores.brainEmbeddings.start();
    stores.sessionRecallBackfill.start();
    stores.conversationEmbeddings.start();
    const operatorBackfill = startOperatorInstantBackfill(sharedPool, operatorBackfillOptions);
    const archiveChatBackfill = startArchiveChatBackfill(sharedPool);
    let closePromise = null;
    return Object.freeze({
    modDistributionRepositoryFactory: () => createPostgresModDistributionRepository({ pool: sharedPool }),
    modStoreFactory,
    enabledModIds: () => enabledPostgresMods(sharedPool),
    modCatalogWriter: mod => publishPostgresModCatalog(sharedPool, mod),
    pool: sharedPool,
    ownsPool: ownedPool,
    stores: Object.freeze(stores),
    close() {
      closePromise ||= attemptResourceClosers([
        () => groupChatServiceForStores(stores)?.close(),
        () => archiveChatBackfill.close(),
        () => operatorBackfill.close(),
        () => stores.innerSelf.close(),
        () => stores.sessionRecallBackfill.close(),
        () => stores.conversationEmbeddings.close(),
        () => stores.brainEmbeddings.close(),
        () => stores.forge.close(),
        () => stores.models.close(),
        () => stores.chatInputs.close(),
        () => stores.conversations.close(),
        () => stores.completionEvents.close(),
        () => releaseEvidence?.(),
        ...(ownedPool ? [() => closePostgresPool(sharedPool)] : []),
      ]);
      return closePromise;
    },
    });
  } catch (error) {
    releaseEvidence?.();
    if (ownedPool) await closePostgresPool(sharedPool);
    throw error;
  }
}

export default createPostgresApplication;

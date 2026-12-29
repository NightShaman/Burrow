import type { AgentExecutionConfiguration } from './types';
import { getBasicAuthHeader, hasBasicCredentials } from './auth';
import { clientBudgets } from './clientBudgets';

export type SetupStatus = {
  ok: boolean;
  installed: boolean;
  configured: boolean;
  wizardStep: 'fresh' | 'incomplete' | 'ready';
  blockers: string[];
};

export type RuntimeHealth = {
  ok: boolean;
  /** Calendar release identifier reported by the connected Burrow runtime. */
  version?: string;
  buildIdentity?: string;
  releaseProvenance?: { assembly: string; backend: string; ui: string };
  traces?: {
    count?: number;
    allocatedBytes?: number;
    logicalBytes?: number;
    warnings?: string[];
  };
};

export type RuntimeMetricFileSystem = {
  totalBytes: number | null;
  usedBytes: number | null;
  availableBytes: number | null;
  error: string | null;
};

export type RuntimeMetricCpu = {
  userMicros: number | null;
  systemMicros: number | null;
  totalMicros: number | null;
  percent: number | null;
  sampleWindowMs: number | null;
};

export type RuntimeMetrics = {
  ok: boolean;
  cache?: { ageMs?: number; ttlMs?: number };
  filesystem: RuntimeMetricFileSystem;
  process: {
    rssBytes: number | null;
    heapUsedBytes: number | null;
    heapTotalBytes: number | null;
    externalBytes: number | null;
    uptimeSeconds: number | null;
    cpu: RuntimeMetricCpu;
  };
  load: {
    oneMinute: number | null;
    fiveMinutes: number | null;
    fifteenMinutes: number | null;
  };
};

export type RuntimeAgent = AgentExecutionConfiguration & {
  modAgent?: import('./types').ModAgentMetadata | null;
  id: string;
  name: string;
  enabled: boolean;
  avatar?: string | null;
  contextConfig?: { a2aInDefault?: boolean };
};

export type MinionHarness = 'burrow' | 'codex' | 'claude' | 'gemini' | 'antigravity';

/** Runtime-owned lineage; a child keeps its spawn-time depth budget. */
export type MinionAncestry = {
  runId?: string | null;
  parentSessionId?: string | null;
  parentRunId?: string | null;
  depth?: number;
  maxDepth?: number;
  rootSessionId?: string | null;
  rootRunId?: string | null;
};

/** Agent-wide display activity; never a selected-session composer lock. */
export type AgentActivity = 'working' | 'waiting' | 'idle';

export type AgentStatus = MinionAncestry & {
  harness?: MinionHarness;
  sessionId: string;
  label?: string;
  status?: string;
  since?: string;
  subagentId?: string;
  result?: import('./minionOutcome').MinionResult;
};

export type ContextStatus = {
  recall?: {
    requested?: boolean;
    used?: boolean;
    scope?: string | null;
    sourceCount?: number;
    searchedSessionCount?: number;
  };
  context?: import('./types').ContextEvidence & {
    estimatedTokens?: number | null;
    capacityTokens?: number | null;
    usageRatio?: number | null;
    percent?: number | null;
    pressure?: 'ok' | 'watch' | 'compress' | 'blocked' | string;
    source?: string;
  };
  compaction?: {
    active?: boolean;
    summarizedTurnCount?: number;
    rawRecentTurnCount?: number;
    next?: { ready?: boolean; reason?: string; eligibleTurnCount?: number };
    last?: { sourceTurnCount?: number; reason?: string; rawTailTurnCount?: number };
  };
};

export type RuntimeModel = {
  id: string;
  selected?: boolean;
  displayName?: string;
  supportedGenerationMethods?: string[];
  googleMetadata?: {
    name?: string;
    baseModelId?: string;
    version?: string;
    description?: string;
    inputTokenLimit?: number;
    outputTokenLimit?: number;
    thinking?: boolean;
    temperature?: number;
    maxTemperature?: number;
    topP?: number;
    topK?: number;
  };
  outputTokens?: number;
  reasoningEfforts?: string[];
  supportsTemperature?: boolean;
  persistentSupported?: boolean;
  defaultReasoningEffort?: string;
  thinkingModes?: string[];
  thinkingEfforts?: Record<string, string[]>;
  anthropicMetadata?: {
    capabilities?: Record<string, unknown> | null;
    [key: string]: unknown;
  } | null;
  contextWindow?: number;
  discoveredContextWindow?: number;
  contextWindowOverride?: number;
  contextWindowMode?: 'auto' | 'manual';
  // Transient successful-discovery receipt; round-trip on save, never persisted.
  discoverySnapshot?: true;
  manual?: boolean;
  acceptedInput?: ('text' | 'image')[];
  acceptedOutput?: ('text' | 'audio' | 'image' | 'gif' | 'video' | 'file')[];
  discoveredOutput?: ('text' | 'audio' | 'image' | 'gif' | 'video' | 'file')[];
  acceptedOutputOverride?: ('text' | 'audio' | 'image' | 'gif' | 'video' | 'file')[];
  inputCapabilityOverrides?: Partial<Record<'text' | 'image', 'auto' | 'enabled' | 'disabled'>>;
  discoveredInput?: ('text' | 'image')[];
  acceptedInputOverride?: ('text' | 'image')[];
  capabilityProvenance?: {
    source?: string | null;
    snapshotAt?: string | null;
    matchedProvider?: string | null;
    matchedModel?: string | null;
  } | null;
};

export type AnthropicUsageWindow = { key: string; usedPercent: number; resetAt?: string | null };
export type AnthropicFullResets = { availableCount: number; nearestExpiresAt: string | null };
export type AnthropicFullResetsFreshness = {
  fetchedAt: string | null;
  sampleAgeMs: number | null;
  stale: boolean;
};
export type AnthropicUsage = {
  windows: AnthropicUsageWindow[];
  fullResets?: AnthropicFullResets | null;
  fullResetsFreshness?: AnthropicFullResetsFreshness;
};
export type OpenAiUsageWindow = {
  key: string;
  label: string;
  usedPercent: number | null;
  resetAt?: string | null;
  windowSeconds?: number | null;
};
export type OpenAiAccountStatus = {
  status: string;
  label: string;
  reason: string;
  scope: string;
  resetAt: string | null;
  checkedAt: string;
};
export type OpenAiResetCredits = {
  ok: boolean;
  fetchedAt: string;
  credits: {
    availableCount: number;
    nearestExpiresAt: string | null;
    available: Array<{ id: string; expiresAt: string | null }>;
  };
};
export type OpenAiUsage = {
  accountStatus?: OpenAiAccountStatus;
  planType?: string | null;
  blocked?: boolean;
  reachedType?: string | null;
  windows: OpenAiUsageWindow[];
  credits?: {
    hasCredits?: boolean | null;
    unlimited?: boolean | null;
    balance?: number | null;
    overageLimitReached?: boolean;
  } | null;
};

export type ProviderPool = {
  enabled: boolean;
  memberConnectionIds: string[];
  sticky?: boolean;
  routingStrategy?: 'balanced' | 'five_hour_first' | 'custom';
  memberPriorities?: Record<string, number>;
  headroomPercent?: number;
  preferEarlierReset?: boolean;
};

export type ModelConnection = {
  accountEmail?: string;
  disabled?: boolean;
  codexEligible?: boolean;
  claudeEligible?: boolean;
  geminiEligible?: boolean;
  enabled?: boolean;
  autoUseExpiringResets?: boolean;
  id: string;
  provider: string;
  apiType: string;
  baseUrl: string;
  models: RuntimeModel[];
  apiKeyConfigured: boolean;
  authConfigured?: boolean;
  pool?: ProviderPool;
  auth?: {
    type?: string | null;
    provider?: string | null;
    source?: string | null;
    expiresAt?: string | null;
  };
};

export type MemoryConnection = {
  id: string;
  provider: string;
  baseUrl: string;
  apiKeyConfigured: boolean;
};

export type SessionSummary = {
  id: string;
  agentId?: string;
  externalModOwnerId?: string;
  displayName?: string;
  label?: string;
  a2aPeerAgentId?: string;
  summary?: string;
  updatedAt?: string;
  archived?: boolean;
  turnCount?: number;
  parentSessionId?: string | null;
  ownerTaskId?: string | null;
  completedAt?: string | null;
  metadata?: {
    kind?: 'main' | 'task' | 'subagent' | string;
    retentionDays?: number;
    archivedAt?: string | null;
  };
};

export type RetentionPlan = {
  policy?: {
    mainMaxAgeDays?: number;
    taskMaxAgeDays?: number;
    subagentMaxAgeDays?: number;
    traceMaxAgeDays?: number;
    traceMaxBytes?: number;
    sessionPolicies?: Record<string, unknown>;
  };
  counts?: {
    sessions?: number;
    traces?: number;
    traceBytes?: number;
    traceLogicalBytes?: number;
    deleteSessions?: number;
    deleteTraces?: number;
    deleteTraceBytes?: number;
    deleteTraceLogicalBytes?: number;
  };
  delete?: {
    sessions?: Array<{ id: string; kind?: string; reasons?: string[] }>;
    traces?: Array<{
      id: string;
      allocatedBytes?: number;
      logicalBytes?: number;
      reasons?: string[];
    }>;
  };
  dryRun?: boolean;
};

export type ToolActivityItem = {
  /** Core-issued MCP App reference; never inferred from result text. */
  mcpApp?: import('../features/chat/mcpApps').McpAppDescriptor;
  id: string;
  label: string;
  detail?: string;
  /** Backend-sanitized failure diagnostic, separate from the tool target. */
  errorDetail?: string;
  status?: 'pending' | 'ok' | 'error';
};
export type ToolActivity = {
  runId?: string | null;
  status?: 'running' | 'ok' | 'warn';
  title?: string;
  summary?: string;
  /** Current live phase, separate from the list of actual tool calls. */
  liveLabel?: string;
  items?: ToolActivityItem[];
};
export type SessionToolActivity = {
  runId?: string | null;
  summary: string;
  items: Array<{
    mcpApp?: import('../features/chat/mcpApps').McpAppDescriptor;
    label: string;
    detail?: string;
    errorDetail?: string;
    status: 'pending' | 'ok' | 'error';
    count?: number;
  }>;
};
export type ProgressEntry = {
  thoughtPartial?: boolean;
  id: string;
  text: string;
  ts: string;
  modelCall?: number;
  status?: 'streaming' | 'complete';
};
export type RunProgress = {
  items: ProgressEntry[];
  status?: 'running' | 'complete' | 'failed' | 'cancelled' | 'superseded';
};
export type ActiveA2AActivity = {
  id: string;
  status: 'running' | 'streaming' | 'replied' | 'cancelled';
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
  recipient?: { agentId?: string; sessionId?: string; runId?: string };
  parentAgentId?: string;
  messageMode?: string;
  progress?: Array<{
    type?: string;
    runId?: string;
    sessionId?: string;
    data?: Record<string, unknown>;
    ts?: string;
  }>;
};
export type ActiveSubagentActivity = {
  kind?: string | null;
  status?: string | null;
  phase?: string | null;
  label?: string | null;
  sequence?: number | null;
  startedAt?: string | null;
  completedAt?: string | null;
  lastActualActivityAt?: string | null;
  heartbeatAt?: string | null;
  tool?: string | null;
  model?: string | null;
  error?: string | null;
  counts?: Record<string, unknown> | null;
};
export type ActiveSubagent = MinionAncestry & {
  harness?: MinionHarness;
  id: string;
  status?: string | null;
  phase?: string | null;
  final?: boolean;
  agentId?: string | null;
  runId?: string | null;
  sessionId?: string | null;
  parentSessionId?: string | null;
  parentRunId?: string | null;
  lastActualActivityAt?: string | null;
  activity?: ActiveSubagentActivity | null;
  progress?: ActiveChatRun['progress'];
  trace?:
    | { runId?: string | null; childSessionId?: string | null; traceDir?: string | null }
    | Record<string, unknown>
    | null;
  label?: string | null;
  purpose?: string | null;
  result?: (import('./minionOutcome').MinionResult & { warnings?: number }) | null;
};
/** GitHub workflow completion provenance, shared by saved turns and live runs. */
export type WorkflowCompletionEvent = {
  sourceType?: 'github';
  id?: string;
  repository?: string;
  workflow?: string;
  runId?: string | number;
  runAttempt?: number;
  headSha?: string;
  conclusion?: string | null;
  url?: string;
};

export type ArchiveWorkflowEvent =
  | WorkflowCompletionEvent
  | {
      sourceType: 'webhook';
      id: string;
      sourceId: string;
      sourceName: string;
      name: string;
    };

export type PersistentRun = {
  startedAt: string;
  deadline: string;
  hours: number;
  extensions: unknown[];
};

export type ActiveChatRun = MinionAncestry & {
  thoughtPartial?: boolean;
  persistent?: PersistentRun | null;
  lane?: 'main' | 'side_question';
  inputId?: string | null;
  answerText?: string;
  steeringReady?: boolean;
  runId: string;
  agentId: string;
  sessionId: string;
  status: string;
  phase?: string;
  latestUserMessage?: string | null;
  latestUserMessageMetadata?: SessionTurn['metadata'];
  progress?: Array<{
    type?: string;
    runId?: string;
    sessionId?: string;
    data?: Record<string, unknown>;
    ts?: string;
  }>;
  source?: string | null;
  completionEvent?: WorkflowCompletionEvent | null;
  a2a?: {
    senderAgentId?: string;
    inboundEntryId?: string;
    parentAgentId?: string;
    parentRunId?: string;
    messageMode?: string;
  } | null;
  a2aActivities?: ActiveA2AActivity[];
};
export type WorkflowWaitRecovery = {
  diagnostic: string | null;
  lastCheckedAt: string | null;
  lastVerifiedAt: string | null;
  nextRetryAt: string | null;
  unresolvedSince: string | null;
  elapsedMs: number;
};

/** Passive follow-through for the originating chat, never a foreground run. */
export type ActiveBackgroundFollowThrough = {
  id: string;
  agentId: string;
  sessionId: string;
  originRunId?: string;
  stageId?: string;
  cancelRunId?: string | null;
  recovery?: WorkflowWaitRecovery | null;
  kind: 'mod' | 'github' | 'decision';
  modId?: string;
  status: 'waiting' | 'running';
  progress?: ActiveChatRun['progress'];
  executionRunId?: string | null;
  executionSessionId?: string | null;
  /** Minions linked by Core to this exact continuation, including settled results. */
  subagents?: ActiveSubagent[];
};

export type ActiveChatRunsResponse = {
  ok: boolean;
  runs: ActiveChatRun[];
  subagents?: ActiveSubagent[];
  /** Pending Forge deliveries for the requested agent/session, not active model runs. */
  pendingForgeDeliveries?: number;
  backgroundFollowThrough?: ActiveBackgroundFollowThrough[];
};

export type SessionAttachment = {
  available?: boolean;
  expired?: boolean;
  index?: number;
  name: string;
  type: string;
  size?: number | null;
  encoding?: string;
  artifactPath?: string;
  /** In-memory preview for a send awaiting its persisted attachment path. */
  preview?: string;
};

export type GeneratedArtifact = {
  contractVersion?: number;
  kind: 'audio' | 'image' | 'video' | 'file' | string;
  mimeType?: string;
  name?: string;
  sizeBytes?: number;
  storageReference?: string;
  provenance?: {
    provider?: string;
    model?: string;
    requestId?: string;
    responseId?: string;
  };
};

export type ChatReplyReference = { entryId: string; authorLabel?: string; excerpt?: string };

export type SessionTurn = {
  replyEligible?: boolean;
  id?: string;
  type?: string;
  role?: string | null;
  content?: string;
  ts?: string;
  runId?: string | null;
  metadata?: {
    thoughtPartial?: boolean;
    replyTo?: ChatReplyReference;
    source?: 'workflow-event' | 'a2a' | 'mod/external' | 'mod/follow-through';
    externalTurn?: { ownerModId?: string; externalTurnId?: string };
    inboundEntryId?: string;
    completionEvent?: WorkflowCompletionEvent | null;
    lane?: 'main' | 'side_question';
    broadcast?: import('../features/chat/chatInputs').BroadcastDelivery;
    chatInput?: import('../features/chat/chatInputs').ChatInputMetadata;
    steering?: { id: string; status: string; createdAt?: string };
    toolActivity?: ToolActivity;
    workflowFollowThrough?: { subagents?: ActiveSubagent[] };
    attachments?: SessionAttachment[];
    attachmentAgentId?: string;
    sender?: string;
    outputArtifacts?: GeneratedArtifact[];
    progress?: RunProgress;
    streamedAnswer?: string;
    contextReport?: import('../features/chat/contextReport').ContextReport;
    chatResultVersion?: number;
    terminalStatus?: import('../features/chat/chatTerminal').ChatTerminalStatus;
    modelFailure?: import('../features/chat/chatTerminal').ModelFailure;
    modelRecovery?: import('../features/chat/chatTerminal').ModelRecovery;
    kind?: string;
    parentAgentId?: string;
    workerProfile?: unknown;
    subagentId?: string;
    visibility?: string;
    promptEligible?: boolean;
    fromAgentId?: string;
    fromAgentName?: string;
    toAgentId?: string;
    messageMode?: 'deliver' | 'request_reply' | 'reply' | string;
    direction?: 'inbound' | 'outbound' | string;
  };
};

export type ChatAttachment = {
  name: string;
  type: string;
  size: number;
  encoding: 'data-url';
  content: string;
};

export function attachmentDisplayName(file: File, ordinal = 1, timestamp = Date.now()): string {
  if (file.name.trim()) return file.name;
  const extension = file.type.split('/')[1]?.replace(/[^a-z0-9]+/gi, '') || 'bin';
  return `pasted-${timestamp}-${ordinal}.${extension}`;
}

export type ArchiveExecutionStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'superseded'
  | 'not_recorded';
export type ArchiveRunStatus =
  | Exclude<ArchiveExecutionStatus, 'not_recorded'>
  | 'warning'
  | 'unverified'
  | 'incomplete';
export type ArchiveExecution = {
  status: ArchiveExecutionStatus;
  reasonCode: string;
  reason: string;
  source: 'runtime_receipt' | 'assistant_metadata' | 'continuity_state' | 'not_recorded';
};
export type ArchiveToolHistory = {
  total: number;
  completed: number;
  failed: number;
  pending: number;
  unknown: number;
};
export type ArchiveEvidenceItem = {
  text: string;
  status: 'observed' | 'validated' | 'failed' | 'unresolved' | 'unknown';
  sourceRefs: string[];
};
export type ArchiveOutcomeCheck = {
  schemaVersion: 1;
  kind: 'outcome-check';
  verifier: 'github_public_release';
  status: 'verified' | 'mismatch' | 'unverified';
  expected: {
    repository: string;
    version: string;
    artifact: { sourceTreeSha: string; imageRepository?: string; imageId?: string };
  };
  observed: {
    repository: string;
    version: string | null;
    artifact: {
      sourceTreeSha: string | null;
      imageRepository?: string;
      imageId?: string | null;
      manifestDigest?: string | null;
    };
  };
  checkedAt: string;
  reasonCode: string;
  reason: string;
  evidenceSources: Array<{
    kind: string;
    url: string;
    checkedAt: string;
    statusCode: number | null;
  }>;
  intentSource: { kind: 'caller_supplied'; sourceRefs: string[] };
};
export type ArchiveVerification = ArchiveEvidenceItem & { outcomeCheck?: ArchiveOutcomeCheck };
export type ArchiveProofSection =
  | 'subagents'
  | 'failures'
  | 'unresolved'
  | 'verifications'
  | 'contextEvents'
  | 'timeline';
export type ArchiveProofPage = {
  total: number;
  returned: number;
  omitted: number;
  unavailable?: number;
  offset: number;
  hasMore: boolean;
  nextCursor: string | null;
};
export interface ArchiveStudderProof {
  status:
    | 'surfaced'
    | 'no_matches'
    | 'timed_out'
    | 'failed'
    | 'skipped'
    | 'omitted'
    | 'unavailable';
  reason: string | null;
  elapsedMs: number | null;
  candidates: number | null;
  selected: number | null;
  bytes: number | null;
  timedOut: boolean;
  failed: boolean;
  suggestions: Array<
    | {
        id: string;
        title: string;
      }
    | {
        ref: string;
        excerpt: string;
        speaker?: string;
        at?: string;
      }
  >;
}

export type ArchiveRunDetail = {
  pages?: Partial<Record<ArchiveProofSection, ArchiveProofPage>>;
  childIndexState?: 'building' | 'partial' | 'ready';
  childSourceComplete?: boolean;
  id: string;
  runId: string;
  agentId: string;
  agentName?: string | null;
  sessionId: string;
  status: ArchiveRunStatus;
  // Optional for compatibility with older Core; never infer canonical state from prose.
  execution?: ArchiveExecution;
  toolHistory?: ArchiveToolHistory;
  workflowEvent?: ArchiveWorkflowEvent | null;
  startedAt?: string | null;
  lastActivityAt?: string | null;
  completedAt?: string | null;
  objective?: string | null;
  request?: string | null;
  finalAnswer?: string | null;
  decision?: string | null;
  route?: Record<string, unknown> | null;
  counts: {
    observations: number;
    changes: number;
    verifications: number;
    unresolved: number;
    failures: number;
    toolActivities: number;
    subagents: number;
  };
  evidence: {
    observations: ArchiveEvidenceItem[];
    changes: ArchiveEvidenceItem[];
    verifications: ArchiveVerification[];
    unresolved: ArchiveEvidenceItem[];
    failures: ArchiveEvidenceItem[];
  };
  context?: {
    budget: Record<string, unknown> | null;
    compression: {
      status?: 'applied' | 'not_needed' | 'failed' | 'not_recorded';
      label?: string;
      detail?: string;
      reason?: string | null;
      summarizedTurnCount?: number | null;
      retainedTurnCount?: number | null;
      source?: string | null;
    } | null;
    attachments: number;
    summary?: string | null;
    studders?: { brain: ArchiveStudderProof; session: ArchiveStudderProof };
    contextEvents?: Array<Record<string, unknown>>;
    attachmentManifest?: Array<Record<string, unknown>>;
    currentAttachmentManifest?: Array<Record<string, unknown>>;
    retainedAttachmentManifest?: Array<Record<string, unknown>>;
  } | null;
  timeline: Array<{
    kind: 'tool_call' | 'tool_result' | 'tool_trace' | string;
    status: string;
    ts?: string | null;
    summary: string;
    evidence: 'session_execution' | 'trace_receipt' | 'archive_inference' | string;
  }>;
  references: { trace: Record<string, unknown> | null; sourceRefs: string[] };
  subagents: Array<{
    id: string;
    status: string | null;
    phase: string | null;
    purpose: string;
    label?: string | null;
    createdAt: string | null;
    completedAt: string | null;
    model: Record<string, unknown> | null;
    result: {
      ok?: boolean;
      summary?: string;
      blockers?: number | string[];
      blockerReasons?: string[];
      outcome?: string | null;
      warnings?: number;
      evidence?: number;
      artifacts?: number;
      changedFiles?: number;
      memoryWrites?: number;
      sideEffectsApplied?: boolean;
    } | null;
    verification?: {
      status: 'passed' | 'failed' | 'failed_expected' | 'not_run';
      expected: boolean;
      check: string | null;
      observed: string | null;
      actionRequired: boolean;
    } | null;
    trace: Record<string, unknown>;
  }>;
};
export type ArchiveRunSummary = Pick<
  ArchiveRunDetail,
  | 'id'
  | 'runId'
  | 'agentId'
  | 'agentName'
  | 'sessionId'
  | 'status'
  | 'execution'
  | 'toolHistory'
  | 'childSourceComplete'
  | 'childIndexState'
  | 'startedAt'
  | 'completedAt'
  | 'lastActivityAt'
  | 'objective'
  | 'decision'
  | 'route'
  | 'counts'
>;
export type ArchiveRunListResponse = { ok: true; runs: ArchiveRunSummary[] };
export type ArchiveRunResponse = { ok: true; run: ArchiveRunDetail };

export type ChatSession = {
  sessionUuid?: string;
  hasMore?: boolean;
  nextCursor?: string | null;
  id: string;
  turns?: SessionTurn[];
  activities?: SessionToolActivity[];
  metadata?: {
    label?: string;
    a2aPeerAgentId?: string;
    conversationId?: string;
    transcriptGeneration?: string;
    updatedAt?: string;
    resetAt?: string;
    resetGeneration?: number;
    resetOperationId?: string | null;
  };
};

export function createRequestHeaders(
  headers: HeadersInit = {},
  defaultAccept = 'application/json',
): Headers {
  const requestHeaders = new Headers(headers);
  if (!requestHeaders.has('accept')) requestHeaders.set('accept', defaultAccept);
  const authHeader = getBasicAuthHeader();
  if (authHeader && !requestHeaders.has('authorization'))
    requestHeaders.set('authorization', authHeader);
  return requestHeaders;
}

export type JsonMutationMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Browser API mutations are JSON requests, including actions with no payload. */
export function jsonMutation(
  method: JsonMutationMethod,
  body?: unknown,
  init: Omit<RequestInit, 'method' | 'body'> = {},
): RequestInit {
  const headers = createRequestHeaders(init.headers);
  headers.set('content-type', 'application/json');
  return {
    ...init,
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

function browserRequestInit(init: RequestInit): RequestInit {
  const method = init.method?.toUpperCase();
  if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
    const headers = createRequestHeaders(init.headers);
    headers.set('content-type', 'application/json');
    return { ...init, method, headers };
  }
  return { ...init, headers: createRequestHeaders(init.headers) };
}

export function generatedArtifactPath(agentId: string, storageReference: string): string {
  return `/api/generated-artifacts/${encodeURIComponent(agentId)}/${encodeURIComponent(storageReference)}`;
}

/** All ordinary requests have a bounded deadline composed with caller cancellation; only interactive chat streams are exempt. */
export async function fetchApi(path: string, init: RequestInit = {}): Promise<Response> {
  // Chat NDJSON is intentionally unbounded. Other raw bodies retain their budget until consumed.
  if (path === '/api/chat') return fetch(path, browserRequestInit(init));
  const controller = new AbortController();
  const signal = init.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal;
  const timeout = window.setTimeout(
    () => controller.abort(new DOMException('Request deadline exceeded', 'TimeoutError')),
    clientBudgets.requestDeadlineMs,
  );
  try {
    const response = await fetch(path, browserRequestInit({ ...init, signal }));
    if (!response.body) {
      window.clearTimeout(timeout);
      return response;
    }
    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(stream) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            window.clearTimeout(timeout);
            stream.close();
          } else stream.enqueue(value);
        } catch (error) {
          window.clearTimeout(timeout);
          stream.error(error);
        }
      },
      async cancel(reason) {
        window.clearTimeout(timeout);
        await reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (error) {
    window.clearTimeout(timeout);
    throw error;
  }
}

export async function apiLocal<T>(path: string, init: RequestInit = {}): Promise<T> {
  return api<T>(path, init);
}

export async function api<T>(
  path: string,
  init: RequestInit = {},
  options: { deadlineMs?: number; onResponse?: (response: Response) => void } = {},
): Promise<T> {
  if (path === '/api/chat') return parseApiResponse<T>(await fetchApi(path, init));
  const controller = new AbortController();
  const signal = init.signal
    ? AbortSignal.any([init.signal, controller.signal])
    : controller.signal;
  const timeout = window.setTimeout(
    () => controller.abort(new DOMException('Request deadline exceeded', 'TimeoutError')),
    options.deadlineMs ?? clientBudgets.requestDeadlineMs,
  );
  try {
    const response = await fetch(path, browserRequestInit({ ...init, signal }));
    options.onResponse?.(response);
    return await parseApiResponse<T>(response, path);
  } finally {
    window.clearTimeout(timeout);
  }
}

function boundedApiDiagnostic(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}…` : trimmed;
}

export async function parseApiResponse<T>(response: Response, path?: string): Promise<T> {
  if (response.status === 204) return undefined as T;

  // A 401 only represents an expired UI session when this tab has established Basic credentials.
  // In auth-disabled mode (or for unrelated backend authorization failures), do not invent a login prompt.
  if (response.status === 401 && hasBasicCredentials())
    window.dispatchEvent(new CustomEvent('burrow:auth-required'));
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let body: unknown = text;
  if (text && contentType.includes('application/json')) {
    try {
      body = JSON.parse(text);
    } catch {
      const error = new Error(
        response.ok ? 'invalid_json_response' : `HTTP ${response.status}`,
      ) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
  }

  if (
    !response.ok ||
    (body && typeof body === 'object' && (body as { ok?: unknown }).ok === false)
  ) {
    const structured =
      body && typeof body === 'object'
        ? (body as {
            error?: unknown;
            message?: unknown;
            code?: unknown;
            requestedImages?: unknown;
            maxImages?: unknown;
          })
        : undefined;
    const rawError = structured?.error;
    const nested =
      rawError && typeof rawError === 'object'
        ? (rawError as { message?: unknown; error?: unknown; code?: unknown; details?: unknown })
        : undefined;
    const diagnostic = [
      structured?.message,
      nested?.message,
      nested?.error,
      rawError,
      nested?.code,
      structured?.code,
    ].find((value): value is string => typeof value === 'string' && Boolean(value.trim()));
    const error = new Error(
      diagnostic ? boundedApiDiagnostic(diagnostic) : `HTTP ${response.status}`,
    ) as Error & { status: number; code?: string; details?: unknown };
    const code = [nested?.code, structured?.code, rawError, nested?.error].find(
      (value): value is string => typeof value === 'string' && /^[a-z0-9_.:-]{1,128}$/i.test(value),
    );
    if (code) error.code = code;
    // Preserve explicit structured details for API consumers, never a raw body excerpt.
    if (nested?.details !== undefined && JSON.stringify(nested.details).length <= 4096)
      error.details = nested.details;
    if (
      code === 'reference_image_limit_exceeded' &&
      Number.isInteger(structured?.requestedImages) &&
      Number.isInteger(structured?.maxImages)
    ) {
      error.details = {
        requestedImages: structured?.requestedImages,
        maxImages: structured?.maxImages,
      };
    }
    if (path === '/api/export/import') {
      const receipt = importReceipt(body);
      if (receipt) Object.assign(error, { importReceipt: receipt });
    }
    error.status = response.status;
    throw error;
  }
  return body as T;
}

export async function downloadExport(
  categories: string[],
  password?: string,
): Promise<{ blob: Blob; filename: string }> {
  const response = await fetchApi('/api/export', {
    method: 'POST',
    headers: createRequestHeaders({
      accept: 'application/octet-stream, application/gzip',
      'content-type': 'application/json',
    }),
    body: JSON.stringify({ categories, ...(password ? { password } : {}) }),
  });
  if (!response.ok) {
    await parseApiResponse(response);
  }
  const disposition = response.headers.get('content-disposition') || '';
  const filename = disposition.match(/filename="?([^";]+)"?/i)?.[1] || 'burrow-export.bin';
  return { blob: await response.blob(), filename };
}

export type ExportImportRequest = {
  payload: string;
  password?: string;
  confirm?: boolean;
  conflictPolicy?: 'error' | 'skip' | 'replace';
};

export function importReceipt(value: unknown) {
  const data = value as {
    completed?: unknown;
    deleted?: unknown;
    failed?: { item?: unknown };
    skipped?: unknown;
  } | null;
  if (!Array.isArray(data?.completed) || !data.completed.every((item) => typeof item === 'string'))
    return null;
  // A saved ID may itself begin with "delete:". Consume one matching
  // completion per explicit deletion, even when the labels collide.
  const deletions = new Map<string, number>();
  if (Array.isArray(data.deleted))
    for (const item of data.deleted) {
      if (typeof item !== 'string' || !item.startsWith('model-connections:')) continue;
      const key = item.replace(/^model-connections:/, 'model-connections:delete:');
      deletions.set(key, (deletions.get(key) ?? 0) + 1);
    }
  return {
    completed: (data.completed as string[]).map((item) => {
      const count = deletions.get(item) ?? 0;
      if (count) deletions.set(item, count - 1);
      return { item, deleted: count > 0 };
    }),
    failed: typeof data.failed?.item === 'string' ? data.failed.item : null,
    skipped: Array.isArray(data.skipped) ? data.skipped.length : 0,
  };
}

export async function importExport(
  request: ExportImportRequest,
  preview = false,
): Promise<Record<string, unknown>> {
  return api<Record<string, unknown>>(`/api/export/import${preview ? '/preview' : ''}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
}

export function createRunId(sessionId: string) {
  return `${sessionId}-${Date.now()}`;
}

export function textFromChatValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(textFromChatValue).filter(Boolean).join('');
  if (typeof value !== 'object') return String(value);

  const item = value as Record<string, any>;
  const direct = textFromChatValue(
    item.text ?? item.answerText ?? item.delta ?? item.answer ?? item.value,
  );
  if (direct) return direct;

  const content = textFromChatValue(item.content ?? item.message ?? item.output);
  if (content) return content;

  return '';
}

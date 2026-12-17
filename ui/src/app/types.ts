export type Page = 'chat' | 'tasks' | 'archive' | 'brains' | 'forge' | 'settings';
export type SettingsTab =
  | 'general'
  | 'agents'
  | 'skills'
  | 'connections'
  | 'mods'
  | `mod-settings:${string}:${string}`;
export type FileNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: FileNode[];
};
export type ContextEvidence = {
  scope?: 'latest-request' | 'historical' | 'reconstructed' | null;
  requestEstimatedTokens?: number | null;
  provenance?: string | null;
  requestId?: string | null;
  runId?: string | null;
  modelCall?: number | null;
  lastTurnAt?: string | null;
  continuation?: boolean;
  active?: boolean;
  stage?: string | null;
  providerInputTokens?: number | null;
  provider?: string | null;
  providerName?: string | null;
  connectionId?: string | null;
  logicalConnectionId?: string | null;
  model?: string | null;
  api?: string | null;
  responseModel?: string | null;
  responseId?: string | null;
  responseStatus?: number | null;
  responseOk?: boolean | null;
};
export type ContextDetails = ContextEvidence & {
  estimatedTokens: number | null;
  capacityTokens: number | null;
  pressure: string | null;
  source: string | null;
  compactionActive: boolean;
  summarizedTurnCount: number | null;
  rawRecentTurnCount: number | null;
  recallUsed?: boolean;
  recallScope?: string | null;
  recallSourceCount?: number;
};
export type Subagent = import('./api').MinionAncestry & {
  harness?: import('./api').MinionHarness;
  agentId?: string;
  outcomeReason?: string;
  retained?: boolean;
  id: string;
  name: string;
  avatar: string;
  activity: string;
  context: number | null;
  contextDetails?: ContextDetails;
  stream: string;
  subagentId?: string;
  targetId?: string;
  resourceId?: string;
};
export type ModAgentMetadata = {
  ownerModId: string;
  capabilities: {
    a2a?: boolean;
    minions?: boolean;
    forge?: boolean;
    brains?: boolean;
    mcp?: boolean;
    skills?: boolean;
  };
  visibility: { agents?: boolean; chat?: boolean };
};
export type AgentExecutionTarget = (
  | { kind: 'local' }
  | { kind: 'remote'; providerId: string; targetId: string }
) & { id: string; workspaceRoot: string };

export type AgentExecutionConfiguration = {
  executionTargets?: AgentExecutionTarget[];
  defaultExecutionTargetId?: string;
  executionEnvironment?: {
    kind: 'local' | 'remote' | 'unresolved';
    providerId?: string;
    targetId?: string;
    legacyKind?: string;
    workspaceRoot: string;
  } | null;
};
export type Agent = AgentExecutionConfiguration & {
  modAgent?: ModAgentMetadata | null;
  enabled?: boolean;
  id: string;
  name: string;
  avatar: string;
  activity: string;
  /** Complete working-session provenance when supplied by the runtime. */
  workingSessionIds?: string[];
  context: number | null;
  contextDetails?: ContextDetails;
  contextConfig?: { a2aInDefault?: boolean };
  provider: string;
  modelConnectionId?: string;
  model: string;
  effort: string;
  /** Scoped conversation override, never an agent default. */
  persistent?: { enabled: boolean; hours: number };
  thinkingMode?: string | null;
  temperature: number;
  workspace: string;
  files: FileNode[];
  subagents: Subagent[];
  minionScope?: 'agent' | 'session';
  minionCoverage?: 'current' | 'stale' | 'unavailable' | 'deferred';
  targetId?: string;
  resourceId?: string;
  targetName?: string;
};
export type Tab = {
  id: string;
  label: string;
  kind: 'chat' | 'file' | 'group';
  channelId?: string;
  path?: string;
  content?: string;
  fileLoaded?: boolean;
  fileLoading?: boolean;
  fileError?: string;
  fileLoadId?: string;
  savedContent?: string;
  workspaceAgentId?: string;
  targetId?: string;
};
export type PanelId =
  | 'none'
  | 'agents'
  | 'workspace'
  | 'accounts'
  | 'accounts-v2'
  | 'system'
  | `owner-agents:${string}`;
export type PanelSlot = 'top' | 'bottom';
export type SavedProvider = {
  enabled?: boolean;
  disabled?: boolean;
  autoUseExpiringResets?: boolean;
  pool?: import('./api').ProviderPool;
  id: string;
  provider: string;
  apiType: string;
  url: string;
  apiKey: string;
  apiKeyConfigured?: boolean;
  auth?: {
    type?: string | null;
    source?: string | null;
    provider?: string | null;
    expiresAt?: string | null;
  };
  authConfigured?: boolean;
  oauthConfigured?: boolean;
  authSource?: string | null;
  expiresAt?: string | null;
  models: string[];
  connectionModels?: import('./api').RuntimeModel[];
  manualModels?: Record<string, boolean>;
  modelLabels?: Record<string, string>;
  modelEfforts?: Record<string, string[]>;
  defaultEfforts?: Record<string, string>;
  modelContextWindows?: Record<string, number>;
  modelDiscoveredContextWindows?: Record<string, number>;
  modelContextWindowOverrides?: Record<string, number>;
  modelDiscoveredInputs?: Record<string, ('text' | 'image')[]>;
  modelInputOverrides?: Record<string, ('text' | 'image')[]>;
  modelDiscoveredOutputs?: Record<
    string,
    ('text' | 'audio' | 'image' | 'gif' | 'video' | 'file')[]
  >;
  modelOutputOverrides?: Record<string, ('text' | 'audio' | 'image' | 'gif' | 'video' | 'file')[]>;
};

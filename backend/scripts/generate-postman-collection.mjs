#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const scriptArgs = process.argv.slice(2);
const checkOnly = scriptArgs.includes('--check');
const outputPath = scriptArgs.find((arg) => arg !== '--check') || path.resolve('docs/burrow-api.postman_collection.json');

function raw(pathname, query = []) {
  const url = { raw: `{{baseUrl}}${pathname}${query.length ? `?${query.map(([k, v]) => `${k}=${v}`).join('&')}` : ''}`, host: ['{{baseUrl}}'], path: pathname.replace(/^\//, '').split('/') };
  if (query.length) url.query = query.map(([key, value, description]) => ({ key, value, description })).filter(Boolean);
  return url;
}
function body(obj) { return { mode: 'raw', raw: JSON.stringify(obj, null, 2), options: { raw: { language: 'json' } } }; }
function req(name, method, pathname, { query = [], body: requestBody = null, description = '', auth } = {}) {
  const request = { method, header: [{ key: 'Accept', value: 'application/json' }] , url: raw(pathname, query), description };
  if (auth) request.auth = auth;
  if (requestBody !== null) {
    request.header.push({ key: 'Content-Type', value: 'application/json' });
    request.body = body(requestBody);
  }
  return { name, request };
}
function folder(name, item, description = '') { return { name, description, item }; }

const collection = {
  info: {
    name: 'Burrow API',
    description: [
      'Generated from the live Burrow router (`scripts/burrow-ui.mjs`) on 2026-08-09.',
      '',
      'Auth: default local installs may have auth disabled. Current product auth modes are none, trusted-proxy, and basic; settings are managed by GET/PUT /api/settings/ui-auth. Environment variables remain an operator override path.',
      '',
      'Most responses are JSON envelopes with `ok: true|false`. Mutating examples use safe placeholder IDs; adjust before sending.',
    ].join('\n'),
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    _postman_id: 'b0f0b5af-a7dd-4c36-9b75-burrow-api',
  },
  variable: [
    { key: 'baseUrl', value: 'http://127.0.0.1:42817' },
    { key: 'agentId', value: '' },
    { key: 'otherAgentId', value: '' },
    { key: 'sessionId', value: 'default' },
    { key: 'operationId', value: '', description: 'Set a new UUID for each default conversation reset; reuse only for retries.' },
    { key: 'archiveSessionId', value: 'default.reset.2026-08-15T20-05-44-730Z' },
    { key: 'archiveDay', value: '2026-08-09' },
    { key: 'workflowEventId', value: 'replace-with-retained-delivery-uuid' },
    { key: 'runId', value: 'manual-run' },
    { key: 'inputId', value: '00000000-0000-4000-8000-000000000000' },
    { key: 'generation', value: '0' },
    { key: 'connectionId', value: 'model-connection-id' },
    { key: 'mcpConnectionId', value: 'mcp-connection-id' },
    { key: 'mcpAppId', value: 'replace-with-chat-app-id' },
    { key: 'loginId', value: 'claude-login-id' },
    { key: 'taskId', value: 'task-id' },
    { key: 'projectId', value: 'project-id' },
    { key: 'jobId', value: 'scheduled-job-id' },
    { key: 'jobRunId', value: 'scheduled-run-id' },
    { key: 'completionWatchId', value: '00000000-0000-4000-8000-000000000000' },
    { key: 'channelId', value: 'group-channel-id' },
    { key: 'roomGeneration', value: '0' },
    { key: 'groupRunId', value: 'group-run-id' },
    { key: 'workItemId', value: 'work-item-id' },
    { key: 'operatorDecisionId', value: 'operator-decision-id' },
    { key: 'traceRunId', value: 'trace-run-id' },
    { key: 'providerRequestId', value: 'provider-request-id' },
  ],
  item: [
    folder('Status / Runtime', [
      req('Browser resource budgets', 'GET', '/api/client-budgets', { description: 'Normal UI authentication required when enabled. Browser allocation/work budgets; invalid deployment tuning falls back per field. See docs/client-budgets.md.' }),
      req('Health', 'GET', '/api/health', { query: [['agentId', '{{agentId}}', 'Optional selected agent']] }),
      req('Health alias', 'GET', '/health'),
      req('Status', 'GET', '/api/status', { query: [['agentId', '{{agentId}}']] }),
      req('Metrics', 'GET', '/api/metrics'),
      req('Provider pool metrics', 'GET', '/api/metrics/provider-pools'),
      req('PostgreSQL diagnostics', 'GET', '/api/diagnostics/postgres'),
      req('Forge diagnostic jobs', 'GET', '/api/diagnostics/forge/jobs'),
      req('Forge diagnostic job', 'GET', '/api/diagnostics/forge/jobs/{{forgeJobId}}'),
      req('Agent status', 'GET', '/api/agent-status', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Extend Persistent Mode run', 'POST', '/api/chat/{{runId}}/extend', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', hours: 1 }, description: 'Extend an exact local private or group participant run with persistent authority. Returns {persistent}.' }),
      req('Steer existing chat run', 'POST', '/api/chat/{{runId}}/steer', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', idempotencyKey: 'client-steering-1', message: 'Additional instruction', generation: 0 } }),
      req('List chat inputs', 'GET', '/api/chat/inputs', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Send operator broadcast', 'POST', '/api/operator/broadcast', { body: { recipientIds:['{{agentId}}'], mode:'announcement', message:'Example notice', sendId:'{{broadcastSendId}}' }, description:'Operator only. Set broadcastSendId to a fresh UUID v4 per send. Keep it for exact retries or recipient subsets. Changed text, mode or added recipients return 409.' }),
      req('Queue next operator turn', 'POST', '/api/chat/inputs', { body: { agentId:'{{agentId}}',sessionId:'{{sessionId}}',generation:0,intent:'queue_next',idempotencyKey:'client-queue-1',message:'After this, summarize the verified result.' }, description:'Durable acceptance, not completion. Retry the same payload with the same idempotency key.' }),
      req('Ask snapshot side question', 'POST', '/api/chat/inputs', { body: { agentId:'{{agentId}}',sessionId:'{{sessionId}}',generation:0,intent:'side_question',targetRunId:'{{runId}}',idempotencyKey:'client-side-1',message:'What is the current plan?' }, description:'One frozen, tool-free answer. Does not steer or enter main context.' }),
      req('Cancel chat input', 'POST', '/api/chat/inputs/{{inputId}}/cancel', { body: {agentId:'{{agentId}}',sessionId:'{{sessionId}}',generation:0} }),
      req('Resume held main queue', 'POST', '/api/chat/inputs/{{inputId}}/resume', { body: {agentId:'{{agentId}}',sessionId:'{{sessionId}}',generation:0}, description:'Resumes all held inputs in FIFO order, not just this item.' }),
      req('Run steering status', 'GET', '/api/chat/{{runId}}/steering', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Active chat runs', 'GET', '/api/chat/runs/active', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
    ]),
    folder('Agents', [
      req('List agents', 'GET', '/api/agents', { query: [['includeDisabled', 'true']] }),
      req('List execution hosts', 'GET', '/api/execution/hosts'),
      req('Agent overview', 'POST', '/api/agents/overview', { body: { sessions: { '{{agentId}}': '{{sessionId}}' }, minionScope: 'agent' } }),
      req('Create agent', 'POST', '/api/agents', { body: { id: 'new-agent', name: 'New Agent', modelProfile: 'default' } }),
      req('Update agent', 'PATCH', '/api/agents/{{agentId}}', { body: { name: 'Updated name', enabled: true, contextConfig: { version: 1 } } }),
      req('Delete agent', 'DELETE', '/api/agents/{{agentId}}'),
      req('Get profile documents', 'GET', '/api/agents/{{agentId}}/profile-documents'),
      req('Replace profile documents', 'PUT', '/api/agents/{{agentId}}/profile-documents', { body: { documents: [
        { kind: 'SOUL', markdown: '# SOUL\n' }, { kind: 'RULES', markdown: '# RULES\n' }, { kind: 'ORIENTATION', markdown: '# ORIENTATION\n' }, { kind: 'AGENT_RULES', markdown: '# AGENT_RULES\n' }, { kind: 'TOOLS', markdown: '# TOOLS\n' },
      ], globalProfile: { useGlobalRules: false, useGlobalOrientation: false } } }),
      req('Get agent model selection', 'GET', '/api/agents/{{agentId}}/model-selection'),
      req('Get minion depth', 'GET', '/api/agents/{{agentId}}/minion-settings'),
      req('Set minion depth', 'PUT', '/api/agents/{{agentId}}/minion-settings', { body: { maxDepth: 1 } }),
      req('Get minion model default', 'GET', '/api/agents/{{agentId}}/minion-model-selection'),
      req('Set minion model default', 'PUT', '/api/agents/{{agentId}}/minion-model-selection', { body: { connectionId: '{{connectionId}}', model: 'gpt-5.6-luna', reasoningEffort: 'off', temperature: 0.2 } }),
      req('Clear minion model default', 'PUT', '/api/agents/{{agentId}}/minion-model-selection', { body: { connectionId: null, model: null } }),
      req('Set agent model selection', 'PUT', '/api/agents/{{agentId}}/model-selection', { body: { modelConnectionId: '{{connectionId}}', model: 'gpt-5.4', reasoningEffort: 'medium', autoReasoning: false, temperature: 0.4 } }),
      req('Get agent MCP tools', 'GET', '/api/agents/{{agentId}}/mcp-tools'),
      req('Set agent MCP tools', 'PUT', '/api/agents/{{agentId}}/mcp-tools', { body: { tools: [{ connectionId: '{{mcpConnectionId}}', name: 'tool_name', enabled: true }] } }),
    ]),
    folder('Dreams', [
      req('Get dream settings', 'GET', '/api/agents/{{agentId}}/dream-settings'),
      req('Update dream settings', 'PUT', '/api/agents/{{agentId}}/dream-settings', { body: { enabled: true, timezone: 'America/Chicago', schedule: '0 4 * * *', prompt: 'Write one short dream diary entry.' } }),
      req('List dream diary', 'GET', '/api/agents/{{agentId}}/dream-diary', { query: [['date', ''], ['limit', '30'], ['phase', 'rem'], ['format', 'narrative']] }),
      req('Append dream diary entry', 'POST', '/api/agents/{{agentId}}/dream-diary', { body: { date: '2026-08-09', phase: 'REM', narrative: 'A short operator-facing dream entry.', sourceRefs: [] } }),
      req('Recent dream cycles', 'GET', '/api/agents/{{agentId}}/dream-cycle', { query: [['limit', '10']] }),
      req('Run dream cycle', 'POST', '/api/agents/{{agentId}}/dream-cycle', { body: { phase: 'manual' } }),
    ]),
    folder('Settings / Identities', [
      req('Get identities', 'GET', '/api/settings/identities'),
      req('Get operator reference photo', 'GET', '/api/operator/reference-image'),
      req('Upload operator reference photo', 'PUT', '/api/operator/reference-image', { body: { fileName: 'operator.png', content: 'data:image/png;base64,REPLACE_WITH_PNG_BASE64' }, description: 'Original PNG/JPEG/WebP up to20MiB; saves independently of avatar. Replace placeholder bytes before sending.' }),
      req('Read operator reference photo bytes', 'GET', '/api/operator/reference-image/content'),
      req('Remove operator reference photo', 'DELETE', '/api/operator/reference-image'),
      req('Update identities', 'PUT', '/api/settings/identities', { body: { operator: { name: 'Operator', avatar: '' }, agents: [] } }),
      req('Get agent conversation privacy', 'GET', '/api/settings/agent-conversation-privacy'),
      req('Set agent conversation privacy', 'PUT', '/api/settings/agent-conversation-privacy', {
        body: { enabled: true },
        description: 'Requires operator administration. Internal Core API calls and scoped tokens cannot change this setting.',
      }),
      req('Get UI preferences', 'GET', '/api/settings/ui-preferences'),
      req('Merge UI preferences', 'PATCH', '/api/settings/ui-preferences', { body: { values: { 'hc.theme': 'dark' }, seedOnly: false } }),
      req('Get SQL reporting settings', 'GET', '/api/settings/sql-reporting', { description: 'Operator UI or authorized Full Core API access required. Scoped API tokens are not accepted. External databases are managed by the DBA.' }),
      req('Replace SQL reporting listener', 'PUT', '/api/settings/sql-reporting', { body: { enabled: false, listenAddress: '127.0.0.1', port: 5432, allowedNetworks: [], certFile: null, keyFile: null }, description: 'Managed mode only. Supply the full listener. Use an empty allowedNetworks array to allow reporting login attempts from any reachable source, or supply CIDRs to restrict sources. Set both TLS paths to null for unencrypted SQL or supply both absolute paths to require TLS. Restart to apply changes.' }),
      req('Create SQL reporting account', 'POST', '/api/settings/sql-reporting/accounts', { body: { action: 'create', name: 'analyst' }, description: 'Managed mode only. Use create, rotate, or revoke; omit the burrow_report_ prefix. A password may be returned.' }),
      req('Get curator settings', 'GET', '/api/settings/curator'),
      req('Update curator settings', 'PUT', '/api/settings/curator', { body: { kind: 'external', connectionId: '{{connectionId}}', model: 'gpt-5.4-mini', temperature: 0.2 } }),
      req('Get Tiddle rolling-continuity status', 'GET', '/api/settings/tiddle', { query: [['agentId', '{{agentId}}']] }),
      req('List Tiddle warm cards', 'GET', '/api/tiddle/cards', { query: [['agentId', '{{agentId}}'], ['scope', ''], ['limit', '100']] }),
      req('Read Tiddle Signal history', 'GET', '/api/tiddle/history', { query: [['agentId', '{{agentId}}'], ['cardId', ''], ['since', ''], ['limit', '100']] }),
    ]),
    folder('Settings / OpenTelemetry', [
      req('Read OpenTelemetry destinations', 'GET', '/api/settings/opentelemetry'),
      req('Save named OpenTelemetry destinations', 'PUT', '/api/settings/opentelemetry', { body: { enabled: false, destinations: [{ id: 'collector', name: 'Collector', provider: 'custom', enabled: false, endpoint: 'https://collector.example:4318', protocol: 'http/protobuf', tracesEnabled: true, metricsEnabled: true, metricsTemporality: 'cumulative', connection: {}, tls: { verify: true } }] }, description: 'Atomically replaces the saved list. Omit protected headers/credentials to preserve them for the same ID/provider. Disabled example; adjust before enabling. See docs/otel-destination-contract.md.' }),
    ]),
    folder('Settings / Skills', [
      req('List text skills', 'GET', '/api/settings/skills'),
      req('Create text skill', 'POST', '/api/settings/skills', { body: { id: 'review', name: 'Review', description: 'Review instructions', content: '# Review\n', global: false } }),
      req('Read text skill', 'GET', '/api/settings/skills/{{skillId}}'),
      req('Update text skill', 'PATCH', '/api/settings/skills/{{skillId}}', { body: { content: '# Updated review\n' } }),
      req('Delete text skill', 'DELETE', '/api/settings/skills/{{skillId}}'),
      req('Get agent skills', 'GET', '/api/agents/{{agentId}}/skills'),
      req('Replace agent skills', 'PUT', '/api/agents/{{agentId}}/skills', { body: { skillIds: ['{{skillId}}'] } }),
    ]),
    folder('Settings / Model Connections', [
      req('Read Anthropic reset inventory (manual dialog only)', 'GET', '/api/models/anthropic/reset-inventory', { query: [['connectionId', '{{connectionId}}', 'OAuth model connection ID']] }),
      req('Activate Anthropic Full reset (after explicit confirmation only)', 'POST', '/api/models/anthropic/reset-activation', { body: { connectionId: '{{connectionId}}', requestId: 'manual-reset-request-1', confirmed: true }, description: 'Manual destructive provider action. Send only after explicit confirmation. Never automatically retry with a new request ID; ambiguous outcomes must not be retried.' }),
      req('Inner Self status', 'GET', '/api/settings/inner-self'),
      req('Save Inner Self', 'PUT', '/api/settings/inner-self', {body:{revision:'replace-with-current-revision',enabled:false,questions:[]}}),
      req('Reset one Inner Self', 'POST', '/api/settings/inner-self/reset', {body:{revision:'replace-with-current-revision',agentId:'{{agentId}}',generation:'replace-with-current-generation'}}),
      req('Get tool reasoning settings', 'GET', '/api/settings/tool-reasoning'),
      req('Set tool reasoning minimum', 'POST', '/api/settings/tool-reasoning', { body: { connectionId: null, toolName: 'shell_exec', effort: 'high' }, description: 'Use null effort to remove this override.' }),
      req('List model connections', 'GET', '/api/settings/model-connections'),
      req('Discover models', 'POST', '/api/settings/model-connections/discover', { body: { id: '{{connectionId}}', provider: 'Anthropic', apiType: 'anthropic-messages', baseUrl: 'https://api.anthropic.com' } }),
      req('Save model connection', 'POST', '/api/settings/model-connections', { body: { provider: 'Anthropic Claude Code', apiType: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', auth: { type: 'oauth', token: 'access-token', refreshToken: 'refresh-token', expiresAt: 1800000000000 }, models: [{ id: 'claude-sonnet-4-6', selected: true }] } }),
      req('Delete model connection', 'DELETE', '/api/settings/model-connections/{{connectionId}}'),
      req('Detect Claude CLI credential', 'GET', '/api/settings/model-connections/claude-cli-credential'),
      req('Import Claude CLI credential', 'POST', '/api/settings/model-connections/import-claude-cli-credential', { body: { connectionId: '{{connectionId}}' } }),
      req('Start OpenAI OAuth login', 'POST', '/api/settings/model-connections/openai-oauth/start', { body: { connectionId: '{{connectionId}}' } }),
      req('Get OpenAI OAuth login status', 'GET', '/api/settings/model-connections/openai-oauth/{{loginId}}'),
      req('Submit OpenAI OAuth code', 'POST', '/api/settings/model-connections/openai-oauth/{{loginId}}/submit-code', { body: { redirectUrl: 'paste-callback-url-here' } }),
      req('Cancel OpenAI OAuth login', 'POST', '/api/settings/model-connections/openai-oauth/{{loginId}}/cancel', { body: {} }),
      req('Start Claude Code login', 'POST', '/api/settings/model-connections/claude-code-login/start', { body: {} }),
      req('Get Claude Code login status', 'GET', '/api/settings/model-connections/claude-code-login/{{loginId}}'),
      req('Submit Claude Code login code', 'POST', '/api/settings/model-connections/claude-code-login/{{loginId}}/submit-code', { body: { code: 'paste-callback-code-here' } }),
      req('Cancel Claude Code login', 'POST', '/api/settings/model-connections/claude-code-login/{{loginId}}/cancel', { body: {} }),
      req('Import Claude Code login credential', 'POST', '/api/settings/model-connections/claude-code-login/{{loginId}}/import', { body: { connectionId: '{{connectionId}}' } }),
    ]),
    folder('Settings / MCP Connections', [
      req('List MCP connections', 'GET', '/api/settings/mcp-connections'),
      req('Save MCP connection', 'POST', '/api/settings/mcp-connections', { body: { name: 'Memory API', transport: 'http', baseUrl: 'http://127.0.0.1:8100/mcp', lifecycle: 'ephemeral', apiKey: '' } }),
      req('Discover MCP tools', 'POST', '/api/settings/mcp-connections/discover', { body: { connectionId: '{{mcpConnectionId}}' } }),
      req('Delete MCP connection', 'DELETE', '/api/settings/mcp-connections/{{mcpConnectionId}}'),
    ]),
    folder('MCP Apps', [
      req('Load retained App', 'GET', '/api/mcp/apps/{{mcpAppId}}/resource', { description: 'Use the authenticated Core operator session. Returns private App HTML for the sandbox only.' }),
      req('Read bound App resource', 'POST', '/api/mcp/apps/{{mcpAppId}}/rpc', { body: { method: 'resources/read', params: { uri: 'ui://provider/resource' } } }),
      req('Call granted bound App tool', 'POST', '/api/mcp/apps/{{mcpAppId}}/rpc', { body: { method: 'tools/call', params: { name: 'replace_with_granted_tool', arguments: {} } }, description: 'May cause provider side effects. Review the tool and arguments before sending.' }),
    ]),
    folder('Chat', [
      req('Send chat', 'POST', '/api/chat', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', message: 'Hello from Postman', reasoningEffort: 'medium', temperature: 0.4 } }),
      req('Send chat with image attachment', 'POST', '/api/chat', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', message: 'Describe this image.', attachments: [{ name: 'image.png', type: 'image/png', size: 123, encoding: 'data-url', content: 'data:image/png;base64,REPLACE_ME' }] } }),
      req('Send chat with text attachment', 'POST', '/api/chat', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', message: 'Summarize the attached notes.', attachments: [{ name: 'notes.txt', type: 'text/plain', size: 44, encoding: 'utf8', content: 'A short inline note for Burrow.' }] } }),
      req('Cancel chat run', 'POST', '/api/chat/{{runId}}/cancel', { body: { agentId: '{{agentId}}', reason: 'operator_cancelled' } }),
    ]),
    folder('Workspace Files', [
      req('List workspace files', 'GET', '/api/workspace/files', { query: [['agentId', '{{agentId}}'], ['scope', 'agent']] }),
      req('Read workspace file', 'GET', '/api/workspace/file', { query: [['agentId', '{{agentId}}'], ['scope', 'agent'], ['path', 'README.md']] }),
      req('Write workspace file', 'POST', '/api/workspace/file', { body: { agentId: '{{agentId}}', scope: 'agent', path: 'README.md', content: '# Updated\n' } }),
    ]),
    folder('Session Context / Search', [
      req('Inspect session context', 'GET', '/api/session/context', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Session context status', 'GET', '/api/session/context-status', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Context alias', 'GET', '/api/context', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Search session evidence', 'GET', '/api/session/search', { query: [['scope', 'session'], ['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}'], ['q', 'search terms'], ['role', 'any'], ['limit', '50']] }),
      req('Search all HC evidence', 'GET', '/api/session/search', { query: [['scope', 'burrow'], ['q', 'search terms'], ['role', 'any'], ['limit', '50'], ['archived', 'true']] }),
    ]),
    folder('Sessions', [
      req('List Archive calendar dates', 'GET', '/api/archive/calendar', { query: [['kind', 'dreams', 'Also sessions or workflow-events'], ['month', '2026-08'], ['agentId', '{{agentId}}'], ['timezone', 'UTC']] }),
      req('List Dream day groups', 'GET', '/api/archive/dreams/groups', { query: [['agentId', '{{agentId}}'], ['date', ''], ['q', ''], ['timezone', 'UTC'], ['limit', '200'], ['cursor', '']], description: 'Pages complete agent/local-day groups; keep filters unchanged with nextCursor.' }),
      req('Read Dream day group', 'GET', '/api/archive/dreams/groups/{{agentId}}/{{archiveDay}}', { query: [['timezone', 'UTC']] }),
      req('List archived workflow events', 'GET', '/api/archive/workflow-events', { query: [['agentId', '{{agentId}}'], ['date', ''], ['q', ''], ['timezone', 'UTC'], ['limit', '100'], ['cursor', '']], description: 'Normally UI-authorized, retained snapshots; date is the event acceptance day.' }),
      req('Read exact archived workflow event', 'GET', '/api/archive/workflow-events/{{agentId}}/{{workflowEventId}}', { description: 'Exact retained delivery independent of list filters; handlingProof.target exists only for matching canonical run provenance, not publication success.' }),
      req('List archive Dreams', 'GET', '/api/archive/dreams', { query: [['agentId', '{{agentId}}'], ['limit', '200']] }),
      req('Read archive Dream', 'GET', '/api/archive/dreams/{{agentId}}/{{dreamEntryId}}'),
      req('List archive continuity cards', 'GET', '/api/archive/continuity/cards', { query: [['agentId', '{{agentId}}'], ['scope', ''], ['limit', '200']] }),
      req('Read archive continuity card', 'GET', '/api/archive/continuity/cards/{{agentId}}/{{continuityCardId}}', { query: [['limit', '200']] }),
      req('List archived sessions and reset snapshots', 'GET', '/api/archive/sessions', { query: [['archived', 'true'], ['q', ''], ['limit', '200']] }),
      req('Read archived session or reset snapshot', 'GET', '/api/archive/sessions/{{agentId}}/{{archiveSessionId}}'),
      req('List sessions', 'GET', '/api/sessions', { query: [['agentId', '{{agentId}}'], ['archived', 'false'], ['q', '']] }),
      req('Reset idle default conversations', 'POST', '/api/sessions/reset-defaults', {
        body: { operationId: '{{operationId}}' },
        description: 'Requires Core administration, not a scoped token. Set operationId to a fresh UUID for each reset and reuse it for retries of that action. Resets idle default conversations across eligible agents. Inspect each result: reset, empty, busy or failed.',
      }),
      req('Get session', 'GET', '/api/sessions/{{sessionId}}', { query: [['agentId', '{{agentId}}']] }),
      req('Export canonical session', 'GET', '/api/sessions/{{sessionId}}/export', { query: [['agentId', '{{agentId}}']] }),
      req('Reset session', 'POST', '/api/sessions/{{sessionId}}/reset', { query: [['agentId', '{{agentId}}']], body: {} }),
      req('Rename session', 'POST', '/api/sessions/{{sessionId}}/rename', { query: [['agentId', '{{agentId}}']], body: { targetSessionId: 'renamed-session' } }),
      req('Archive session', 'POST', '/api/sessions/{{sessionId}}/archive', { query: [['agentId', '{{agentId}}']], body: { archived: true } }),
      req('Unarchive session', 'POST', '/api/sessions/{{sessionId}}/unarchive', { query: [['agentId', '{{agentId}}']], body: {} }),
      req('Fork session', 'POST', '/api/sessions/{{sessionId}}/fork', { query: [['agentId', '{{agentId}}']], body: { targetSessionId: 'forked-session' } }),
      req('List session authority', 'GET', '/api/sessions/{{sessionId}}/authority', { query: [['agentId', '{{agentId}}'], ['limit', '20']] }),
      req('Latest session authority', 'GET', '/api/sessions/{{sessionId}}/authority/latest', { query: [['agentId', '{{agentId}}']] }),
    ]),
    folder('Traces', [
      req('List traces', 'GET', '/api/traces', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Get trace summary', 'GET', '/api/traces/{{traceRunId}}', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}'], ['output', 'false']] }),
      req('Get trace authority', 'GET', '/api/traces/{{traceRunId}}/authority', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('List provider requests for a trace', 'GET', '/api/traces/{{traceRunId}}/provider-requests', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Read a redacted provider request', 'GET', '/api/traces/{{traceRunId}}/provider-requests', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}'], ['requestId', '{{providerRequestId}}']] }),
    ]),
    folder('Continuity / Memory Review', [
      req('Get continuity scope', 'GET', '/api/session/continuity-scope', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Set continuity scope', 'PUT', '/api/session/continuity-scope', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', continuityScope: 'project:example' } }),
      req('Clear continuity scope', 'DELETE', '/api/session/continuity-scope', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Read session handoff', 'GET', '/api/session/handoff', { query: [['agentId', '{{agentId}}'], ['sessionId', '{{sessionId}}']] }),
      req('Write session handoff', 'POST', '/api/session/handoff', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', summary: 'Short handoff.' } }),
      req('Write handoff candidate', 'POST', '/api/session/handoff-candidate', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', summary: 'Candidate handoff.' } }),
      req('List Brain promotion candidates', 'GET', '/api/memory/brain-promotion-candidates', { query: [['agentId', '{{agentId}}'], ['limit', '50']] }),
      req('Update Brain promotion candidate', 'PATCH', '/api/memory/brain-promotion-candidates', { body: { id: 'candidate-id', status: 'dismissed' } }),
    ]),
    folder('Mods', [
      req('List mod management state', 'GET', '/api/mod-management'),
      req('Get mod source refresh config', 'GET', '/api/mod-management/source-refresh'),
      req('Update mod source refresh config', 'PUT', '/api/mod-management/source-refresh', { body: { enabled: true, intervalMs: 21600000, staleMs: 900000, concurrency: 4, maxBackoffMs: 86400000 } }),
      req('Set mod auto-update preference', 'PUT', '/api/mod-management/{{modId}}/auto-update', { body: { enabled: false } }),
      req('Refresh mod sources now', 'POST', '/api/mod-management/refresh', { body: {} }),
    ]),
    folder('Retention', [
      req('Albdruck knowledge', 'GET', '/api/albdruck/knowledge', { query: [['agentId', '{{agentId}}'], ['state', 'active']] }),
      req('Purge conversation', 'POST', '/api/albdruck/purge-conversation', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', reason: 'Explicit operator purge' } }),
      req('Albdruck retention', 'GET', '/api/albdruck/retention'),
      req('Retention policy and state (legacy alias)', 'GET', '/api/retention'),
      req('Run retention cleanup', 'POST', '/api/retention/cleanup', { body: { confirm: false } }),
    ]),
    folder('GitHub Completion Events', [
      req('Get receiver settings', 'GET', '/api/events/settings', { description: 'Normally UI-authorized. Readiness is local signature verification only, not connectivity or agent handling; no plaintext secret is returned.' }),
      req('Patch receiver settings', 'POST', '/api/events/settings', { description: 'Normally UI-authorized partial update. Blank secret preserves; clearSecret explicitly clears stored secret only. Optional environment override takes precedence. URL is metadata only. Set private githubWebhookSecret in your Postman environment; never store secrets in the collection.', body: { deliveryUrl: 'https://burrow.example/api/events/github', secret: '{{githubWebhookSecret}}' } }),
      req('List watches', 'GET', '/api/events/watches', { description: 'Normally UI-authorized.' }),
      req('Save watch', 'POST', '/api/events/watches', { description: 'Normally UI-authorized; omit id to create or provide UUID id to update.', body: { repository: 'NightShaman/Burrow', workflow: 'Backend CI', agentId: '{{agentId}}', sessionId: 'ci-releases', instruction: 'Review completed CI evidence and report verified findings; do not mutate GitHub without explicit operator approval.', enabled: true } }),
      req('Delete watch', 'DELETE', '/api/events/watches/{{completionWatchId}}', { description: 'Normally UI-authorized. Previous event snapshots remain.' }),
      req('List retained events', 'GET', '/api/events', { description: 'Normally UI-authorized; accepted is not handled. An interrupted event is not blindly replayed.', query: [['agentId', '{{agentId}}'], ['limit', '50']] }),
      req('Receive signed workflow_run completed', 'POST', '/api/events/github', { description: 'External GitHub webhook, not UI-authenticated. Sign exact raw request bytes with the effective Settings secret (or optional environment override) using HMAC-SHA256 for each delivery; do not send UI credentials. A 202 means durable acceptance, not agent execution. See docs/event-triggered-work.md.', body: { action: 'completed', repository: { full_name: 'NightShaman/Burrow' }, workflow_run: { id: 1234567, name: 'Backend CI', status: 'completed', run_attempt: 1, head_sha: '0123456789abcdef0123456789abcdef01234567', conclusion: 'success', html_url: 'https://github.com/NightShaman/Burrow/actions/runs/1234567', updated_at: '2026-10-26T12:00:00Z' } } }),
    ]),
    folder('Scheduled Jobs', [
      req('List scheduled jobs', 'GET', '/api/scheduled-jobs', { query: [['agentId', '{{agentId}}'], ['enabled', 'true']] }),
      req('List global schedules', 'GET', '/api/scheduled-jobs', { query: [['scope', 'global']] }),
      req('Create global scheduled prompt', 'POST', '/api/scheduled-jobs', { body: { agentId: null, name: 'Shared reminder', jobKind: 'global_prompt', targetMode: 'all', targetAgentIds: [], prompt: 'Review your own schedule.', scheduleKind: 'cron', cron: '0 9 * * 1', enabled: false }, description: 'One private prompt per eligible agent. Use selected with a list of agent IDs to narrow membership.' }),
      req('Create scheduled prompt job (cron)', 'POST', '/api/scheduled-jobs', { body: { agentId: '{{agentId}}', name: 'Daily check', jobKind: 'prompt', prompt: 'Run a daily check.', scheduleKind: 'cron', cron: '0 8 * * *', enabled: false }, description: 'Prompt/cron are the defaults; five-field cron uses the configured operator IANA timezone. Recurring prompt jobs retain existing behavior. Jobs are disabled unless explicitly enabled.' }),
      req('Create scheduled task job (once)', 'POST', '/api/scheduled-jobs', { body: { agentId: '{{agentId}}', name: 'Review task once', jobKind: 'task', taskId: '{{taskId}}', extraInstructions: 'Report blockers.', scheduleKind: 'once', runAt: '2026-11-03T09:30', enabled: false }, description: 'Target must be assigned to this agent and ToDo; execution uses default session/continue and the task instructions plus extras. Offsetless runAt is operator-local; ISO offsets also accepted. A true once job is disabled on occurrence or manual trigger, even when skipped.' }),
      req('Get scheduled job', 'GET', '/api/scheduled-jobs/{{jobId}}', { description: 'A job may include nullable lastRun (most recent durable run status, IDs, error and completion time).' }),
      req('Update scheduled job', 'PATCH', '/api/scheduled-jobs/{{jobId}}', { body: { enabled: false, name: 'Daily check updated' }, description: 'Partial patch; unchanged ineligible or missing task targets may be paused/edited; a new task target must be assigned ToDo.' }),
      req('Delete scheduled job', 'DELETE', '/api/scheduled-jobs/{{jobId}}'),
      req('List scheduled job runs', 'GET', '/api/scheduled-jobs/{{jobId}}/runs', { query: [['limit', '20']] }),
      req('Trigger scheduled job', 'POST', '/api/scheduled-jobs/{{jobId}}/trigger', { body: {}, description: '202 is admission, not completion. Ineligible task targets return ok:true, skipped:true, reason and a skipped run without task status mutation. Trigger consumes/disables a true once job; missed downtime occurrences are not replayed.' }),
      req('Cancel scheduled job run', 'POST', '/api/scheduled-jobs/{{jobId}}/runs/{{jobRunId}}/cancel', { body: { reason: 'operator_cancelled' } }),
    ]),
    folder('Task Board', [
      req('List task statuses', 'GET', '/api/task-board/statuses'),
      req('List task priorities', 'GET', '/api/task-board/priorities'),
      req('List projects', 'GET', '/api/task-board/projects'),
      req('Create project', 'POST', '/api/task-board/projects', { body: { name: 'Project', description: 'Tracked work' } }),
      req('Update project', 'PATCH', '/api/task-board/projects/{{projectId}}', { body: { name: 'Project updated' } }),
      req('Delete project', 'DELETE', '/api/task-board/projects/{{projectId}}'),
      req('List tasks', 'GET', '/api/task-board/tasks', { query: [['projectId', '{{projectId}}'], ['status', 'todo'], ['priority', 'normal'], ['assignedAgentId', '{{agentId}}']] }),
      req('Create task', 'POST', '/api/task-board/tasks', { body: { projectId: '{{projectId}}', title: 'Task title', description: 'Task details', priority: 'normal', status: 'todo', assignedAgentId: '{{agentId}}' } }),
      req('Get task', 'GET', '/api/task-board/tasks/{{taskId}}'),
      req('Read task audit history', 'GET', '/api/task-board/tasks/{{taskId}}/history', { query: [['limit', '50'], ['before', '']] }),
      req('Read task workflow checkpoints', 'GET', '/api/task-board/tasks/{{taskId}}/workflow-waits', { query: [['limit', '50'], ['cursor', '']], description: 'Read durable waits, exact targets/triggers, skip reasons and canonical continuation outcomes. A resumed wait is admission, not success; no polling or dispatch.' }),
      req('List task documents', 'GET', '/api/task-board/tasks/{{taskId}}/attachments'),
      req('Attach task document', 'POST', '/api/task-board/tasks/{{taskId}}/attachments', { body: { name: 'notes.txt', mimeType: 'text/plain', content: 'data:text/plain;base64,bm90ZXM=' } }),
      req('Download task document', 'GET', '/api/task-board/tasks/{{taskId}}/attachments/{{taskAttachmentId}}'),
      req('Remove task document', 'DELETE', '/api/task-board/tasks/{{taskId}}/attachments/{{taskAttachmentId}}'),
      req('Update task', 'PATCH', '/api/task-board/tasks/{{taskId}}', { body: { status: 'in_progress' } }),
      req('Delete task', 'DELETE', '/api/task-board/tasks/{{taskId}}'),
      req('Execute task', 'POST', '/api/task-board/tasks/{{taskId}}/execute', { body: {} }),
    ]),
    folder('Operator Decisions', [
      req('List pending decisions', 'GET', '/api/operator-decisions', { query: [['status', 'pending', 'pending or answered'], ['cursor', '', 'nextCursor from the previous page']], description: 'Operator-only. pendingCount counts all pending decisions, not this page.' }),
      req('List answered decisions', 'GET', '/api/operator-decisions', { query: [['status', 'answered']] }),
      req('Decision change events', 'GET', '/api/operator-decisions/events', { description: 'SSE invalidation stream. Standard message frames carry no decision data; refetch the list on each one.' }),
      req('Answer with a listed option', 'POST', '/api/operator-decisions/{{operatorDecisionId}}/answer', { body: { optionIndex: 0 }, description: 'Zero-based index into the decision options. Already-answered decisions return 409.' }),
      req('Answer with free text', 'POST', '/api/operator-decisions/{{operatorDecisionId}}/answer', { body: { text: 'Proceed with the second option, but keep the current budget.' }, description: 'Send exactly one of optionIndex or text. answeredBy comes from the verified session and cannot be set here.' }),
    ], 'Core Operator Decisions. These routes require a real authorized UI session; internal Core API callers, agents, mods and scoped API tokens are refused.'),
    folder('Legacy Work Items / Workbench', [
      req('List work items', 'GET', '/api/tasks', { query: [['agentId', '{{agentId}}']] }),
      req('Create work item', 'POST', '/api/tasks', { body: { agentId: '{{agentId}}', title: 'Work item', description: 'Do work', workspaceRoot: '/path/to/workspace' } }),
      req('Get work item', 'GET', '/api/tasks/{{workItemId}}', { query: [['agentId', '{{agentId}}']] }),
      req('Run work item step', 'POST', '/api/tasks/{{workItemId}}/step', { body: { agentId: '{{agentId}}', step: 'inspect' } }),
      req('Continue work item', 'POST', '/api/tasks/{{workItemId}}/continue', { body: { agentId: '{{agentId}}', message: 'Continue.' } }),
      req('Archive work item', 'POST', '/api/tasks/{{workItemId}}/archive', { body: { agentId: '{{agentId}}' } }),
      req('Plan workbench turn', 'POST', '/api/workbench', { body: { agentId: '{{agentId}}', message: 'Plan this change.', workspaceRoot: '/path/to/workspace' } }),
      req('Run workbench step', 'POST', '/api/workbench/run', { body: { agentId: '{{agentId}}', step: 'inspect', message: 'Inspect.' } }),
    ]),
    folder('Forge', [
      req('Forge retained archive', 'GET', '/api/archive/forge'),
      req('Forge reference preview', 'GET', '/api/forge/jobs/{{forgeJobId}}/references/0'),
      req('Delete terminal Forge job', 'DELETE', '/api/forge/jobs/{{forgeJobId}}'),
      req('Forge catalog', 'GET', '/api/forge/catalog'),
      req('Forge history', 'GET', '/api/forge/jobs', { query: [['agentId', '{{agentId}}']] }),
      req('Generate media (paid)', 'POST', '/api/forge/jobs', { body: { connectionId: '{{connectionId}}', modelId: '{{modelId}}', prompt: 'A quiet garden', idempotencyKey: 'replace-with-unique-request-key' } }),
      req('Generate animated GIF (paid)', 'POST', '/api/forge/jobs', { body: { mode: 'image', connectionId: '{{connectionId}}', modelId: '{{modelId}}', prompt: 'A garden butterfly flapping in a seamless loop', idempotencyKey: 'replace-with-unique-gif-request-key', imageOptions: { outputFormat: 'gif', frameCount: 9, frameDurationMs: 200, size: 'auto' } }, description: 'Potentially paid generation. First choose an available model advertising gif in catalog imageOptions; this example does not imply your account has access. Optional referenceAgentIds and useOperatorReferenceImage select saved portraits.' }),
      req('Generate configured video (paid)', 'POST', '/api/forge/jobs', { body: { mode: 'video', connectionId: '{{connectionId}}', modelId: '{{modelId}}', prompt: 'A paper boat drifts through reflected neon', idempotencyKey: 'replace-with-unique-video-request-key', videoOptions: { durationSeconds: 5, aspectRatio: '9:16', resolution: '720p' } }, description: 'Potentially paid generation. First consult the selected model catalog videoOptions; this example does not imply your account has access. Omit options for provider defaults. Starting-frame image-to-video requires exactly one existing image selector and no aspectRatio. Subject-reference workflows have their own resolution/duration limits; unsupported combinations fail, never silently fall back.' }),
      req('Forge job', 'GET', '/api/forge/jobs/{{forgeJobId}}', { query: [['agentId', '{{agentId}}']] }),
      req('Forge artifact', 'GET', '/api/forge/jobs/{{forgeJobId}}/artifacts/{{forgeArtifactId}}', { query: [['agentId', '{{agentId}}'], ['download', '1']] }),
      req('Attach Forge artifact', 'POST', '/api/forge/jobs/{{forgeJobId}}/attach', { body: { agentId: '{{agentId}}', sessionId: '{{sessionId}}', artifactId: '{{forgeArtifactId}}' } }),
    ]),
    folder('Brains Embeddings', [
      req('Embedding settings and status', 'GET', '/api/settings/brain-embeddings'),
      req('Configure optional embeddings', 'PUT', '/api/settings/brain-embeddings', { body: { enabled: false, connectionId: null, model: null } }),
      req('Discover embedding models', 'GET', '/api/settings/brain-embeddings/models', { query: [['connectionId', '{{connectionId}}']] }),
      req('Test embedding model', 'POST', '/api/settings/brain-embeddings/test', { body: { connectionId: '{{connectionId}}', model: 'embedding-model' } }),
      req('Reindex Brains', 'POST', '/api/settings/brain-embeddings/reindex'),
    ]),
    folder('Group Channels', [
      req('Get conversation settings', 'GET', '/api/conversation-settings', { query: [['agentId', '{{agentId}}'], ['sessionId', 'chat']] }),
      req('Patch conversation settings', 'PATCH', '/api/conversation-settings', { query: [['channelId', '{{channelId}}']], body: { models: {}, projectId: null } }),
      req('Add group participants', 'POST', '/api/group-channels/{{channelId}}/participants', { body: { participantAgentIds: ['{{agentId}}'] } }),
      req('Group change events', 'GET', '/api/group-channels/{{channelId}}/events'),
      req('List group channels', 'GET', '/api/group-channels'),
      req('Create group channel', 'POST', '/api/group-channels', { body: { name: 'Room', participantAgentIds: ['{{agentId}}', '{{otherAgentId}}'] } }),
      req('Delete group channel', 'DELETE', '/api/group-channels/{{channelId}}'),
      req('Get group channel', 'GET', '/api/group-channels/{{channelId}}'),
      req('Reset group session', 'POST', '/api/group-channels/{{channelId}}/reset', { body: { expectedGeneration: '{{roomGeneration}}' } }),
      req('Post group message', 'POST', '/api/group-channels/{{channelId}}/messages', { body: { expectedGeneration: '{{roomGeneration}}', message: 'Hello group', attachments: [], replyToEntryId: '{{entryId}}' } }),
      req('Cancel group run', 'POST', '/api/group-channels/{{channelId}}/runs/{{groupRunId}}/cancel', { body: { reason: 'operator_cancelled' } }),
    ]),
  ],
};

// The private secret belongs in the operator's Postman environment, never in the collection.
const webhook = collection.item.find((entry) => entry.name === 'GitHub Completion Events').item.at(-1);
webhook.request.header.push({ key: 'X-GitHub-Event', value: 'workflow_run' }, { key: 'X-Hub-Signature-256', value: '{{githubSignature256}}' });
webhook.event = [{ listen: 'prerequest', script: { type: 'text/javascript', exec: [
  '// Set githubWebhookSecret in a private Postman environment (never in this collection).',
  'const secret = pm.environment.get("githubWebhookSecret");',
  'if (!secret) throw new Error("Private githubWebhookSecret environment value required");',
  'pm.variables.set("githubSignature256", "sha256=" + CryptoJS.HmacSHA256(pm.request.body.raw, secret).toString(CryptoJS.enc.Hex));',
] } }];

const generated = `${JSON.stringify(collection, null, 2)}\n`;
if (checkOnly) {
  const current = await readFile(outputPath, 'utf8').catch((error) => { if (error?.code === 'ENOENT') return null; throw error; });
  if (current !== generated) {
    console.error(`Postman collection is stale: ${outputPath}`);
    process.exitCode = 1;
  } else {
    console.log(`Postman collection is current: ${outputPath}`);
  }
} else {
  await writeFile(outputPath, generated, 'utf8');
  console.log(outputPath);
}

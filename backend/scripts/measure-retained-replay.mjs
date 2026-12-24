// Run from the Backend checkout under test (including an older baseline).
// No provider/network, database, credentials or real conversations involved.
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const mode = process.argv[2] || 'projected';
assert.ok(['unprojected', 'projected'].includes(mode));
const root = pathToFileURL(process.cwd() + '/src/').href;
const { createOpenAICompatibleModelAdapter } = await import(root + 'model-adapter.mjs');
const { nativeToolSchemas } = await import(root + 'action-proposal.mjs');
const { buildConversationContext } = await import(root + 'conversation-context.mjs');
const { conversationProviderMessages, normalizeProviderMessages } = await import(root + 'provider-messages.mjs');
const tools = nativeToolSchemas({ includeWorkingMemory: true });
const config = {
  api: 'openai-responses',
  baseUrl: 'https://chatgpt.com/backend-api',
  model: 'gpt-test',
  connectionId: 'owner',
};
let wire;
const adapter = createOpenAICompatibleModelAdapter({
  config,
  fetchImpl: async (_, init) => {
    wire = JSON.parse(init.body);
    return Response.json({
      id: 'resp',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'test' }] }],
    });
  },
});
const exec = {
  kind: 'remote',
  providerId: 'node-goblin',
  executionTargetId: 'default',
  targetId: 'hat',
  workspaceRoot: '/tmp',
};
const ctx = {
  sessionId: 'default',
  agentId: 'a',
  toolSchemas: tools,
  executionTargets: [{ id: 'default', ...exec }],
  conversationStore: { readActiveEntryById() {} },
};
const evidenceReplay =
  mode === 'projected' ? (await import(root + 'retained-tool-evidence.mjs')).createEvidenceReplay(ctx) : null;
const transcript = [];
const pair = (n) => [
  {
    role: 'assistant',
    content: '',
    responsesOutputOrder: [{ kind: 'call' }],
    tool_calls: [
      { id: 'call-' + n, type: 'function', function: { name: 'files_read', arguments: '{"filePath":"/tmp/doc"}' } },
    ],
  },
  {
    role: 'tool',
    tool_call_id: 'call-' + n,
    content: JSON.stringify({
      tool: 'files_read',
      ok: true,
      filePath: '/tmp/doc',
      execution: { ...exec, toolCallId: 'call-' + n },
      content: Array.from(
        { length: 150 },
        (_, j) => `function read${n}_${j}() { return { fields: [${j}], name: 'sample' }; }`,
      ).join('\n'),
    }),
  },
];
for (let i = 0; i < 12; i++) {
  const runId = 'run-' + i;
  const push = (type, role, content, metadata = {}) =>
    transcript.push({
      type,
      role,
      runId,
      content,
      metadata,
      sessionId: 'default',
      visibility: role ? 'chat' : 'debug',
      entersPrompt: !!role,
      id: 'e' + transcript.length,
    });
  push('message', 'user', `What is in document ${i}?`);
  const answer = `Document ${i} contents, summary and observations. `.repeat(12).trim();
  const messages = [
    ...pair(i * 2),
    ...pair(i * 2 + 1),
    { role: 'assistant', content: answer, responsesOutputOrder: [{ kind: 'text', text: answer }] },
  ];
  push('provider_history', null, JSON.stringify({ version: 1, messages }));
  push('message', 'assistant', answer, { decision: 'answered', terminalStatus: 'completed' });
}
let previous = '';
// Compare two increasing completed histories with different support, then
// append an active tool exchange without changing that second request.
const out = [];
for (let i = 0; i < 3; i++) {
  const recent = buildConversationContext({
    transcript: transcript.slice(0, 33 + (i ? 3 : 0)),
    evidenceReplay,
    limits: { rawRecentChars: Infinity },
  });
  const history = conversationProviderMessages({ ...recent, task: 'current' }).slice(0, -1);
  const support = (role, source, content) => ({ role, content, metadata: { providerMessageSource: source } });
  const messages = normalizeProviderMessages([
    { role: 'system', content: 'Stable identity. '.repeat(360) },
    ...history,
    support('developer', 'support-context-provider', 'Working state ' + Number(i > 0)),
    support('user', 'mod-shared-context-provider', 'Current data ' + Number(i > 0)),
    support('user', 'current-task', 'Question ' + Number(i > 0)),
    ...(i === 2 ? pair(25) : []),
  ]);
  const estimate = adapter.estimateRequest({ messages, tools });
  await adapter.complete({ messages, tools });
  const text = JSON.stringify([wire.tools, wire.instructions, wire.input]);
  let n = 0;
  while (n < text.length && text[n] === previous[n]) ++n;
  out.push({
    chars: text.length,
    common: n,
    estimate: estimate.estimatedTokens,
    tools: wire.input.filter((x) => x.type === 'function_call_output' && !x.output.includes('run_evidence_read')).length,
    locators: wire.input.filter((x) => x.type === 'function_call_output' && x.output.includes('run_evidence_read')).length,
  });
  assert.equal(
    wire.input.some((x) => x.role && JSON.stringify(x).includes('run_evidence_read')),
    false,
  );
  previous = text;
  if (i === 2) assert.ok(n >= out[1].chars - 2);
}
assert.deepEqual(
  out.map((item) => item.tools),
  mode === 'projected' ? [0, 0, 1] : [22, 24, 25],
);
assert.deepEqual(
  out.map((item) => item.locators),
  mode === 'projected' ? [22, 24, 24] : [0, 0, 0],
);
console.log(JSON.stringify({ mode, requests: out }, null, 2));

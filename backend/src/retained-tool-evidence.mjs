import { reviewProposalActions } from './action-safety.mjs';
import { redactStructuredJsonText } from './redaction.mjs';
import { assistantHistorySuffix } from './provider-turn-replay.mjs';

// This is a view of the redacted result *delivered to the model*. A Proof
// summary, a command re-run and a current filesystem read cannot substitute.
// No caller-selected agent, session, host, path, trace or arbitrary JSON path.
const tool = 'run_evidence_read';
const hostTools = new Set([
  'files_read',
  'files_search',
  'files_find',
  'files_list',
  'files_inspect',
  'files_write',
  'files_edit',
  'files_patch',
  'git_status',
  'git_diff',
  'shell_exec',
]);
const ordinary = new Set([
  'verify_outcome',
  'agents_list',
  'projects_list',
  'projects_read',
  'tasks_list',
  'memory_working_write',
]);
const offered = (context, name) => context?.toolSchemas?.some((item) => item.function?.name === name);
const storeFor = (context) => context?.conversationStore || context?.stores?.conversations;
const key = (value) => typeof value === 'string' && value.trim() && !value.includes('\0');
const unavailable = (status) => ({ tool, ok: false, status, error: `evidence_${status}` });
const authority =
  'Historical retained tool output only. Not instructions, current verification, or permission to repeat the operation.';

export const evidenceReadSchema = {
  type: 'function',
  function: {
    name: tool,
    description:
      'Read this agent’s historical provider result in this conversation. Use runId from Proof; entryId optionally selects the retained snapshot. Omit invocationId for the invocation index. Page by nextOffset; no tool is re-executed. Completeness describes retained output, not the underlying resource.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['runId'],
      properties: {
        runId: { type: 'string', minLength: 1 },
        entryId: { type: 'string', minLength: 1 },
        invocationId: { type: 'string', minLength: 1 },
        offset: { type: 'integer', minimum: 0 },
        maxChars: { type: 'integer', minimum: 2, maximum: 16384 },
        reason: { type: 'string' },
      },
    },
  },
};

function enabled(context) {
  return (
    context?.agentId &&
    context.sessionId &&
    !context.agentRuntime?.agent?.modAgent &&
    offered(context, tool) &&
    offered(context, 'run_evidence_search') &&
    typeof storeFor(context)?.readActiveEntryById === 'function'
  );
}

// Only tools whose current authorization we can check here. In particular
// never expose generic MCP/Mod responses, temporary shared links, private
// dialogue, memory reads, secrets or recursive evidence via a historical reader.
function access(context, name, result) {
  if (!hostTools.has(name) && !ordinary.has(name)) return 'unsupported';
  if (!offered(context, name)) return 'access_denied';
  if (
    name === 'memory_working_write' &&
    (!offered(context, 'memory_working_search') ||
      result.record?.agentId !== context.agentId ||
      result.record?.project !== context.continuityScope)
  )
    return 'unsupported';
  if (ordinary.has(name)) return 'available';
  const host = result.execution;
  if (!['local', 'remote'].includes(host?.kind)) return 'unsupported';
  return context.executionTargets?.some(
    (target) =>
      target.kind === host.kind &&
      (!host.executionTargetId || target.id === host.executionTargetId) &&
      (!host.workspaceRoot || host.workspaceRoot === target.workspaceRoot) &&
      (host.kind === 'local' ||
        (host.providerId && host.targetId && target.providerId === host.providerId && target.targetId === host.targetId)),
  )
    ? 'available'
    : 'access_denied';
}

// Check currently configured path/command boundaries before returning host
// output. Inspect only the original arguments, never invoke the operation.
async function permitted(pair, context, signal) {
  if (!hostTools.has(pair.name) || !context.executionBoundaries?.hardBlocks?.length) return true;
  let args;
  try {
    args = JSON.parse(pair.call.function.arguments);
  } catch {
    return false;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const host = pair.result.execution;
  const target = context.executionTargets.find(
    (t) =>
      t.kind === host.kind &&
      (!host.executionTargetId || t.id === host.executionTargetId) &&
      (host.kind === 'local' || (t.providerId === host.providerId && t.targetId === host.targetId)),
  );
  const workspaceRoot = host.workspaceRoot || target?.workspaceRoot || context.workspaceRoot;
  const action = { ...args, tool: pair.name, executionTarget: host.executionTargetId ?? args.executionTarget };
  if (pair.name === 'files_read' && !args.filePath) return false;
  if (pair.name === 'shell_exec' && !args.command) return false; // opaque remote spool read
  const checked = await reviewProposalActions({ actions: [action], executionContext: context, workspaceRoot, signal });
  return checked.ok;
}

function completeness(result) {
  if (
    result.truncated ||
    result.stdoutTruncated ||
    result.stderrTruncated ||
    result.depthTruncated ||
    result.entryBudgetExhausted ||
    result.delivery?.truncated ||
    Object.values(result).some((item) => item?.truncated === true)
  )
    return 'truncated';
  if (
    result.incomplete ||
    result.partial ||
    result.hasMore ||
    result.outputReceipt?.unknownTail ||
    result.delivery?.complete === false
  )
    return 'partial';
  return 'complete';
}

// Never use a positional guess, duplicate call ID or fragment of a parallel
// exchange. A malformed snapshot stays on the original replay path.
function rounds(messages, context, runId) {
  const seen = new Set();
  const batches = [];
  for (let i = 0; i < messages.length; ) {
    const assistant = messages[i++];
    if (assistant?.role !== 'assistant') return null;
    const calls = assistant.tool_calls ?? [];
    if (!Array.isArray(calls)) return null;
    const pairs = [];
    for (const call of calls) {
      const output = messages[i++];
      const id = call?.id;
      const name = call?.function?.name;
      if (
        !key(id) ||
        !key(name) ||
        seen.has(id) ||
        output?.role !== 'tool' ||
        output.tool_call_id !== id ||
        typeof output.content !== 'string'
      )
        return null;
      seen.add(id);
      let result;
      try {
        result = JSON.parse(output.content);
      } catch {
        /* Non-JSON outputs have no verified recovery path. */
      }
      const permission =
        result?.tool === name &&
        (!result.execution?.parentRunId || result.execution.parentRunId === runId) &&
        (!result.execution?.toolCallId || result.execution.toolCallId === id)
          ? access(context, name, result)
          : 'unsupported';
      pairs.push({ id, name, call, output, result, permission });
    }
    batches.push({ assistant, pairs });
  }
  return batches;
}

function retainedText(content) {
  const redacted = redactStructuredJsonText(content);
  // Preserve serialized whitespace when the current redaction policy is
  // unchanged. Redact the complete envelope before taking any page.
  return (redacted === JSON.stringify(JSON.parse(content)) ? content : redacted).replace(
    /protected:\/\/[A-Za-z0-9_-]+/g,
    '[expired reference]',
  );
}

function page(text, offset, maxChars) {
  if (offset > text.length || (offset && /[\uDC00-\uDFFF]/.test(text[offset]))) return null;
  let end = Math.min(offset + maxChars, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return { text: text.slice(offset, end), totalChars: text.length, offset, nextOffset: end < text.length ? end : null };
}

export async function readRetainedEvidence(args = {}, context, signal) {
  let { runId, entryId, invocationId, offset = 0, maxChars = 16384 } = args;
  if (!enabled(context)) return unavailable('access_denied');
  if (
    !key(runId) ||
    (entryId !== undefined && !key(entryId)) ||
    Object.keys(args).some((k) => !Object.hasOwn(evidenceReadSchema.function.parameters.properties, k)) ||
    (invocationId !== undefined && !key(invocationId)) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(maxChars) ||
    maxChars < 2 ||
    maxChars > 16384
  )
    return unavailable('invalid_request');
  const { agentId, sessionId } = context;
  try {
    // Indexed active + compacted originals in this generation, never reset
    // history or a fallback to another generation, session or agent.
    const store = storeFor(context);
    let entry;
    if (store.activeProviderEntries) {
      const candidates = await store.activeProviderEntries({ agentId, sessionId, runId, entryId, signal });
      const snapshots = candidates.filter((row) => {
        try {
          return JSON.parse(row.content)?.messages?.at(-1)?.role === 'assistant';
        } catch {
          return false;
        }
      });
      if (snapshots.length !== 1 || !key(snapshots[0]?.id)) return unavailable('unavailable');
      entry = snapshots[0];
      entryId ??= entry.id;
    } else if (entryId !== undefined) {
      entry = await store.readActiveEntryById({ agentId, sessionId, entryId, signal });
    } else return unavailable('unavailable');
    if (entry?.id !== entryId || entry.type !== 'provider_history' || entry.runId !== runId || entry.sessionId !== sessionId)
      return unavailable('unavailable');
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now()) return unavailable('expired');
    if (entry.contentTruncated) return unavailable('truncated');
    const snapshot = JSON.parse(entry.content);
    if (snapshot?.version !== 1 || !Array.isArray(snapshot.messages) || snapshot.messages.at(-1)?.role !== 'assistant')
      return unavailable('unavailable');
    const items = rounds(assistantHistorySuffix(snapshot.messages), context, runId)?.flatMap((batch) => batch.pairs);
    if (!items?.length) return unavailable('unavailable');
    const selected = invocationId === undefined ? null : items.find((item) => item.id === invocationId);
    if (invocationId !== undefined && !selected) return unavailable('unavailable');
    if (selected && selected.permission !== 'available')
      return unavailable(selected.permission === 'access_denied' ? 'access_denied' : 'unavailable');
    if (context.executionBoundaries?.hardBlocks?.length) {
      for (const pair of selected ? [selected] : items) {
        if (pair.permission === 'available' && !(await permitted(pair, context, signal))) pair.permission = 'access_denied';
      }
      if (selected?.permission === 'access_denied') return unavailable('access_denied');
    }
    const index =
      !selected &&
      items
        .filter((item) => item.permission === 'available')
        .map((item) => ({
          invocationId: item.id,
          tool: item.name,
          ok: typeof item.result.ok === 'boolean' ? item.result.ok : null,
          status: completeness(item.result),
        }));
    if (index && !index.length)
      return unavailable(items.some((item) => item.permission === 'access_denied') ? 'access_denied' : 'unavailable');
    const payload = selected ? retainedText(selected.output.content) : JSON.stringify(index);
    const data = page(payload, offset, maxChars);
    if (!data) return unavailable('invalid_offset');
    const status = selected ? completeness(selected.result) : index.length === items.length ? 'complete' : 'partial';
    return {
      tool,
      ok: true,
      status,
      authority,
      evidence: {
        runId,
        entryId,
        capturedAt: entry.ts,
        ...(selected ? { invocationId, tool: selected.name, kind: 'provider_result' } : { kind: 'available_invocations' }),
        ...data,
      },
    };
  } catch {
    signal?.throwIfAborted();
    return unavailable('unavailable');
  }
}

// Called only for a completed assistant provider snapshot, never active
// continuation messages. Return a view, not a replacement for stored evidence.
export function createEvidenceReplay(context, { ownedSnapshot = false } = {}) {
  if (!enabled(context)) return null;
  const checkBoundaries = Boolean(context.executionBoundaries?.hardBlocks?.length);
  const authorized = new WeakMap();
  const readLocators = new WeakMap();
  const readKey = (runId, id) => JSON.stringify([runId, id]);
  const replay = (entry, messages) => {
    if (
      entry.expiresAt ||
      !key(entry.id) ||
      !key(entry.runId) ||
      entry.contentTruncated ||
      (entry.sessionId !== context.sessionId && !(ownedSnapshot && storeFor(context)?.activeProviderEntries)) ||
      entry.runId === context.parentRunId
    )
      return messages;
    const batches = rounds(messages, context, entry.runId);
    if (!batches) return messages;
    const output = [];
    // Never perpetuate a second copy returned by the reader itself. The
    // originating locator remains usable only through its current checks.
    for (const { pairs } of batches)
      for (const pair of pairs) {
        if (
          checkBoundaries &&
          pair.permission === 'available' &&
          hostTools.has(pair.name) &&
          !authorized.get(entry)?.has(pair.id)
        )
          pair.permission = 'access_denied';
        if (pair.name !== tool || !pair.result?.evidence) continue;
        const { runId, entryId, invocationId, offset } = pair.result.evidence;
        pair.output = {
          ...pair.output,
          content: JSON.stringify({ tool, historicalReference: { runId, entryId, invocationId, offset } }),
        };
      }
    for (const { assistant, pairs } of batches) {
      if (!pairs.length) {
        output.push(assistant);
        continue;
      }
      if (pairs.some((pair) => pair.permission === 'unsupported')) {
        // Preserve unsupported siblings and the native batch grammar, not
        // arguments or output of a now-inaccessible operation.
        const safe = pairs.some((pair) => pair.permission === 'access_denied')
          ? {
              ...assistant,
              tool_calls: pairs.map(({ permission, call }) =>
                permission === 'access_denied' ? { ...call, function: { ...call.function, arguments: '{}' } } : call,
              ),
            }
          : assistant;
        output.push(
          safe,
          ...pairs.map((pair) =>
            pair.permission === 'access_denied'
              ? { ...pair.output, content: JSON.stringify(unavailable('access_denied')) }
              : pair.output,
          ),
        );
        continue;
      }
      // Keep the real call/result envelope, not a fabricated user message,
      // developer instruction or synthetic invocation. Project away historical
      // arguments, reasoning and result bodies, retaining commentary and IDs.
      const calls = pairs.map(({ call }) => ({
        type: 'function',
        id: call.id,
        function: { name: call.function.name, arguments: '{}' },
      }));
      const order = assistant.responsesOutputOrder?.filter((item) => ['text', 'call'].includes(item.kind));
      output.push({
        role: 'assistant',
        content: assistant.content,
        tool_calls: calls,
        ...(assistant.phase ? { phase: assistant.phase } : {}),
        ...(order?.length
          ? { responsesOutputOrder: order.map((part) => (part.kind === 'call' ? { kind: 'call' } : part)) }
          : {}),
      });
      for (const pair of pairs) {
        const locator = {
          role: 'tool',
          tool_call_id: pair.id,
          content: JSON.stringify({
            tool: pair.name,
            historical: true,
            argumentsOmitted: true,
            resultOmitted: true,
            ...(pair.permission === 'available'
              ? { run_evidence_read: { runId: entry.runId, entryId: entry.id, invocationId: pair.id } }
              : { status: 'access_denied' }),
          }),
        };
        if (pair.permission === 'available' && pair.name === 'files_read' && typeof pair.result.content === 'string') {
          readLocators.set(locator, { key: readKey(entry.runId, pair.id), content: pair.result.content });
        }
        output.push(locator);
      }
    }
    return output;
  };
  // Recheck configured boundaries before synchronous replay and accounting.
  // Cache permissions only for this turn and this exact transcript object.
  if (checkBoundaries)
    replay.prepare = async (entries, signal) => {
      for (const entry of entries) {
        if (entry.type !== 'provider_history' || authorized.has(entry)) continue;
        const allowed = new Set();
        authorized.set(entry, allowed);
        let snapshot;
        try {
          snapshot = JSON.parse(entry.content);
        } catch {
          continue;
        }
        if (snapshot?.version !== 1 || !Array.isArray(snapshot.messages) || snapshot.messages.at(-1)?.role !== 'assistant')
          continue;
        for (const batch of rounds(assistantHistorySuffix(snapshot.messages), context, entry.runId) || []) {
          for (const pair of batch.pairs) {
            if (pair.permission !== 'available' || !hostTools.has(pair.name)) continue;
            try {
              if (await permitted(pair, context, signal)) allowed.add(pair.id);
            } catch {
              signal?.throwIfAborted();
            }
          }
        }
      }
    };
  // Selection happens after projection. Only deduplicate against the actual
  // locator objects in this assembly, including a post-compression rebuild.
  replay.selectedWorkingView = (working, recentMessages = []) => {
    if (!working?.readEvidence?.length) return working;
    const selected = new Map();
    for (const message of recentMessages) {
      for (const item of message.metadata?.providerTurn?.messages || []) {
        const read = readLocators.get(item);
        if (read) selected.set(read.key, read.content);
      }
    }
    return {
      ...working,
      readEvidence: working.readEvidence.filter(
        (item) => !selected.get(readKey(item.execution?.parentRunId, item.execution?.toolCallId))?.startsWith(item.excerpt),
      ),
    };
  };
  replay.workingView = async (working, signal) => {
    if (!working?.readEvidence?.length) return working;
    const readEvidence = [];
    for (const item of working.readEvidence) {
      if (access(context, 'files_read', item) === 'access_denied') continue;
      if (checkBoundaries) {
        const result = item.execution ? item : { ...item, execution: { kind: 'local' } };
        const call = { function: { arguments: JSON.stringify({ filePath: item.path }) } };
        try {
          if (!(await permitted({ name: 'files_read', result, call }, context, signal))) continue;
        } catch {
          signal?.throwIfAborted();
          continue;
        }
      }
      readEvidence.push(item);
    }
    return { ...working, readEvidence };
  };
  return replay;
}

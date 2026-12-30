import { NATIVE_HARNESSES } from './minion-harnesses.mjs';
import { selectOperationExecutionContext } from './operation-execution-context.mjs';
import { renderRuntimeRecovery } from './recovery-prompt.mjs';
import { minionProfileAction } from './minion-profiles.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { runCodexMinion } from './codex-minion-runner.mjs';
import { runClaudeMinion } from './claude-minion-runner.mjs';
import { runGeminiMinion } from './gemini-minion-runner.mjs';
import { runAntigravityMinion } from './antigravity-minion-runner.mjs';

/** Called inside ordinary session serialization and PostgreSQL continuity ownership.
 * Only server-owned metadata selects the harness, target and native identity.
 */
export async function runCodexSessionFollowup({ stores, executionContext, agentId, sessionId,
  runId, message, recoveryManifest = null, dataRoot, traceDir, signal, onTraceRecord = null, attachments = [], noCallModel = false,
  runner = runCodexMinion } = {}) {
  const authority = conversationAuthority({ store: stores.conversations, agentId });
  const metadata = await authority.metadata(sessionId);
  const harness = metadata?.harness;
  if (!NATIVE_HARNESSES.includes(harness)) return null;
  const native = harness === 'claude' ? metadata.claudeSession : harness === 'gemini' ? metadata.geminiSession : harness === 'antigravity' ? metadata.antigravitySession : metadata.codexSession;
  if (!recoveryManifest) await authority.append({ sessionId, runId, traceDir, type: 'message', role: 'user', content: message,
    metadata: { kind: `${harness}-minion-followup` } });
  let result;
  // Restore the durable host before dispatch; current defaults cannot move a session.
  let followupContext = executionContext;
  let hostBlocker = null;
  try {
    const saved = native?.executionHost;
    if (!saved) throw new Error(`${harness}_session_host_unavailable`);
    const assignments = executionContext?.executionTargets || [];
    const matches = assignments.filter(target => target.kind === saved.kind
      && (saved.kind === 'local' || (target.providerId === saved.providerId && target.targetId === saved.targetId)));
    const id = native.executionTargetId || (matches.length === 1 ? matches[0].id : null);
    if (!id) throw new Error(`${harness}_session_host_unavailable`);
    followupContext = selectOperationExecutionContext(executionContext, id);
    const selected = followupContext.processExecutionTarget;
    if (selected.kind !== saved.kind || selected.providerId !== saved.providerId || selected.targetId !== saved.targetId) {
      throw new Error(`${harness}_session_host_changed`);
    }
  } catch (error) { hostBlocker = error.message; }
  const blocker = hostBlocker || (harness === 'codex' && !native?.threadId ? 'codex_session_unavailable'
    : harness !== 'codex' && !native?.sessionId ? `${harness}_session_unavailable`
    : native?.state === 'running' ? `${harness}_session_reconciliation_required`
    : attachments.length ? `${harness}_followup_attachments_unsupported`
    : noCallModel ? `${harness}_model_call_disabled` : null);
  if (blocker) {
    result = { ok: false, summary: minionProfileAction(blocker) || `${harness === 'claude' ? 'Claude' : harness === 'gemini' ? 'Gemini' : harness === 'antigravity' ? 'Antigravity' : 'Codex'} follow-up cannot run in this session.`, blockers: [blocker], warnings: [] };
  } else {
    const execute = runner === runCodexMinion ? (harness === 'claude' ? runClaudeMinion : harness === 'gemini' ? runGeminiMinion : harness === 'antigravity' ? runAntigravityMinion : runner) : runner;
    // Native CLIs accept a task string. Keep its runtime origin explicit and
    // never project this transport input as operator dialogue in Burrow.
    const task = recoveryManifest ? `# Burrow runtime recovery\n\n${renderRuntimeRecovery(message, recoveryManifest)}` : message;
    result = await execute({ id: runId, task, target: native.target, modelConfig: native.modelConfig || { connectionId: native.connectionId, model: native.model },
      executionPolicy: native.executionPolicy, continuation: native, dataRoot, childSessionId: sessionId,
      owner: { agentId }, traceDir, signal, onTraceRecord, parentExecutionContext: followupContext });
  }
  // Successful native responses are already durably appended by the runner.
  if (!result.ok) await authority.append({ sessionId, runId, traceDir, type: 'message', role: 'assistant',
    content: result.summary, metadata: { kind: `${harness}-minion-followup-failure`, blockers: result.blockers } });
  return { ...result, answerText: result.summary,
    decision: result.cancelled ? 'cancelled' : result.ok ? 'answered' : 'failed',
    session: { kind: 'subagent', harness } };
}

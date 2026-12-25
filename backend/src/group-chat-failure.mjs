import { chatResultMetadata, promptBudgetMessage, TIME_BUDGET_MESSAGE } from './chat-result-metadata.mjs';
import { classifyModelFailure } from './model-failure.mjs';
import { safeOperationalError } from './runtime-server-log.mjs';

// Unlike upstream diagnostics, arbitrary runtime exceptions can include private
// participant data, file paths or nested causes even after credential redaction.
// Generate room explanations from recognized codes and structured counts only.
const explanations = new Map([
  ['group_chat_agent_unavailable', 'The room participant is disabled or unavailable.'],
  ['group_chat_run_mismatch', 'The participant returned a result for a different run.'],
  ['group_chat_wake_not_admitted', 'The room wake was not admitted for execution.'],
  ['invalid_wake_override', 'The model override for this room wake is invalid.'],
  ['agent_message_a2a_disabled', 'Agent messaging is disabled for this participant.'],
  ['model_selection_required', 'No chat model is selected.'],
  ['model_selection_incomplete', 'A model connection and model must be selected together.'],
  ['model_connection_not_found', 'The selected model connection no longer exists.'],
  ['model_not_enabled_for_connection', 'The selected model is not enabled on this connection.'],
  ['provider_pool_disabled', 'The selected provider pool is disabled.'],
  ['provider_pool_no_eligible_members', 'No account in the provider pool is eligible for this request.'],
  ['provider_pool_continuation_owner_unavailable', 'The account required to continue this request is unavailable.'],
  ['provider_diagnostic_persistence_failed', 'Burrow could not save provider diagnostics.'],
  ['empty_answer_after_tool_use', 'The model used tools but produced no final answer.'],
  ['time_budget_exhausted', TIME_BUDGET_MESSAGE],
  ['context_preparation_prompt_over_budget', promptBudgetMessage()],
  ['context_compression_failed', 'Burrow could not compress the conversation.'],
  ['context_compression_unavailable', 'Conversation compression is unavailable.'],
  ['context_preparation_uncovered_history', 'Some conversation history could not be included in the request.'],
]);
const count = value => Number.isSafeInteger(value) && value >= 0;
const read = (value, key) => { try { return value?.[key]; } catch { return undefined; } };

function localMessage(failure, { phase, runId }, error) {
  const details = read(error, 'details');
  if (failure.code === 'context_preparation_prompt_over_budget') {
    const estimate = read(details, 'estimatedTokens'), limit = read(details, 'contextTokens');
    if (count(estimate) && count(limit)) {
      const subject = read(details, 'continuation') === true ? 'The tool continuation' : 'The prompt';
      const images = read(details, 'images'), without = read(details, 'imageFreeTokens');
      const imageDetail = count(images) && images && count(without)
        ? ` Without the ${images} retained image${images === 1 ? '' : 's'}: ${without} tokens.` : '';
      return `${subject} needs an estimated ${estimate} input tokens; the model allows ${limit}.${imageDetail}`;
    }
  }
  if (failure.code === 'continuation_evidence_preservation_budget_exceeded') {
    const estimate = read(error, 'estimatedTokens'), limit = read(error, 'limitTokens');
    if (count(estimate) && count(limit)) return `Retaining the tool evidence needs an estimated ${estimate} tokens; the continuation budget is ${limit}.`;
  }
  const stage = phase === 'queued' ? 'preparing the room turn' : phase === 'streaming' ? 'streaming the reply' : 'executing the room turn';
  const { errorCode, errorType } = safeOperationalError(error ?? failure);
  const reason = explanations.get(failure.code) ?? (failure.origin === 'burrow'
    ? `Burrow reported ${failure.code.replaceAll('_', ' ').toLowerCase()} while ${stage}.` : null);
  if (errorCode !== 'operation_failed' && errorCode !== failure.code) {
    return reason ? `${reason} (${errorCode})` : `Burrow reported ${errorCode} while ${stage}.`;
  }
  if (reason) return reason;
  if (!error) return `No provider or runtime reason was recorded while ${stage}. Run ID: ${runId}`;
  return `Burrow raised ${errorType === 'Error' ? 'an unclassified exception' : errorType} while ${stage}. Run ID: ${runId}`;
}

export function roomFailureMetadata(result, record, error = result?.model?.cause) {
  const metadata = chatResultMetadata(result ?? { ok: false, decision: 'failed', modelFailure: classifyModelFailure(error) });
  // chatResultMetadata returns fresh projections, not references to the private
  // result. Include local recovery faults in the same privacy boundary.
  function explain(failure, cause) {
    if (failure && ['unknown', 'burrow'].includes(failure.origin)) failure.message = localMessage(failure, record, cause);
  }
  if (result?.blockedReason === 'prompt_context_over_budget' && metadata.modelFailure?.code === 'context_preparation_prompt_over_budget') {
    // Rebuild from typed counts only, even for pre-dispatch failures.
    const compression = result.debug?.contextCompression;
    const budget = compression?.promptPressure?.finalPromptInspection ?? compression;
    metadata.modelFailure.message = promptBudgetMessage(budget?.estimatedTokens, budget?.contextTokens);
  } else explain(metadata.modelFailure, error);
  for (const request of metadata.modelRecovery?.requests || []) {
    explain(request.originalFailure);
    explain(request.lastFailure);
  }
  return metadata;
}

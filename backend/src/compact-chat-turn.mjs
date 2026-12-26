import { chatTurnResultProjection } from './chat-result-metadata.mjs';
import { compactDelegationMetadata } from './compact-delegation-metadata.mjs';
import { publicFollowThroughSubagent } from './workflow-follow-through-progress.mjs';
import { normalizeModelOutputArtifacts } from './model-output-artifacts.mjs';
import { redactText } from './redaction.mjs';

function compactAttachmentMetadata(attachment = {}, index = 0) {
  if (!attachment || typeof attachment !== 'object') return null;
  const projected = {
    index,
    name: String(attachment.name || `attachment-${index + 1}`),
    type: String(attachment.type || attachment.mimeType || 'application/octet-stream'),
    size: attachment.size ?? null,
    encoding: String(attachment.encoding || 'utf8'),
  };
  for (const key of ['artifactPath', 'storedAt']) {
    if (attachment[key] !== undefined && attachment[key] !== null) projected[key] = attachment[key];
  }
  return projected;
}


export function compactChatTurn(turn = {}) {
  const result = chatTurnResultProjection(turn);
  const metadata = { ...compactDelegationMetadata(turn.metadata), ...result.metadata };
  if (typeof turn.metadata?.streamedAnswer === 'string') metadata.streamedAnswer = turn.metadata.streamedAnswer;
  if (turn.metadata?.progress && typeof turn.metadata.progress === 'object' && !Array.isArray(turn.metadata.progress)) metadata.progress = turn.metadata.progress;
  if (turn.metadata?.toolActivity) metadata.toolActivity = turn.metadata.toolActivity;
  const followThrough = turn.metadata?.workflowFollowThrough;
  if (followThrough && typeof followThrough === 'object' && !Array.isArray(followThrough)) {
    // Keep runtime attribution and the existing public child projection, not
    // the receipt completion, checkpoint or execution's private metadata.
    const projected = {};
    for (const key of ['waitId', 'originRunId', 'isolatedExecutionSessionId', 'isolatedExecutionRunId']) {
      const value = followThrough[key];
      if (typeof value === 'string' && redactText(value) === value) projected[key] = value;
    }
    if (followThrough.commentary === true) projected.commentary = true;
    if (Array.isArray(followThrough.subagents)) projected.subagents = followThrough.subagents.map(publicFollowThroughSubagent).filter(Boolean);
    if (Object.keys(projected).length) metadata.workflowFollowThrough = projected;
  }
  if (Array.isArray(turn.metadata?.attachments)) {
    const attachments = turn.metadata.attachments.map(compactAttachmentMetadata).filter(Boolean);
    if (attachments.length) metadata.attachments = attachments;
  }
  // Keep durable generated-artifact references through hydration, never the
  // adapter's private byte/local-file sources or other provider payloads.
  const outputArtifacts = normalizeModelOutputArtifacts(turn.metadata?.outputArtifacts);
  if (outputArtifacts.length) metadata.outputArtifacts = outputArtifacts;
  const replyTo = turn.metadata?.replyTo;
  if (typeof replyTo?.entryId === 'string' && replyTo.entryId) {
    metadata.replyTo = { entryId: replyTo.entryId };
    for (const key of ['authorLabel', 'excerpt']) {
      if (typeof replyTo[key] === 'string') metadata.replyTo[key] = replyTo[key];
    }
  }
  for (const key of ['fromAgentName', 'fromAgentId', 'toAgentId', 'messageMode', 'direction', 'broadcast', 'chatInput', 'lane', 'steering']) {
    if (turn.metadata?.[key] !== undefined) metadata[key] = turn.metadata[key];
  }
  return {
    id: turn.id,
    parentId: turn.parentId ?? null,
    ts: turn.ts,
    type: turn.type,
    role: turn.role,
    content: result.content,
    contentTruncated: Boolean(turn.contentTruncated),
    runId: turn.runId ?? null,
    visibility: turn.visibility,
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}

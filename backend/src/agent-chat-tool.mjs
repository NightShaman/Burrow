import { assertPrivateGroupSession } from './group-chat-session.mjs';
import { createHash } from 'node:crypto';
import { contextSessionId } from './model-context-boundary.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { assertModAgentAvailable } from './mod-agent-runtime.mjs';
import { resolveCitations } from './a2a-citations.mjs';
import { chatTerminalStatus } from './chat-result-metadata.mjs';
import { classifyModelFailure, sanitizeProviderMessage } from './model-failure.mjs';
import { projectModelFailure, projectModelRecoveryMetadata } from './model-recovery-projection.mjs';
import { createGroupChannelContext, assertTrustedGroupChannelContext, assertGroupChannelMembers, refreshGroupChannelContext, appendGroupChannelA2A } from './group-channel-a2a.mjs';

const ID = /^[a-zA-Z0-9._-]{1,96}$/;
const MODES = new Set(['deliver', 'request_reply', 'request_reply_complete']);

// Replies share the recipient session's continuity head. Serialize only the
// nested reply execution for that session; concurrent A2A deliveries remain
// attributed transcript ingress, but cannot supersede each other's replies.
const replyQueues = new Map();
async function serializeRecipientReply({ rootDir, sessionId, executionSessionId = null, operation, abortSignal = null }) {
  const key = `${String(rootDir)}:${String(sessionId)}`;
  const previous = replyQueues.get(key) || Promise.resolve();
  let admitted = false;
  let onAbort;
  const current = previous.catch(() => {}).then(async () => {
    abortSignal?.throwIfAborted();
    admitted = true;
    // A room history lane is held by one isolated execution until it returns.
    // Expose that dependency so longer chains cannot queue behind their ancestor.
    const releaseOwner = executionSessionId ? beginReplyWait(
      replySessionKey(rootDir, sessionId), replySessionKey(rootDir, executionSessionId),
    ) : null;
    try { return await operation(); }
    finally { releaseOwner?.(); }
  });
  // The queue tail remains chained to its predecessor even if the waiting
  // caller leaves immediately. Never race cancellation against admitted work.
  replyQueues.set(key, current);
  const clear = () => { if (replyQueues.get(key) === current) replyQueues.delete(key); };
  current.then(clear, clear);
  if (!abortSignal) return current;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => { if (!admitted) reject(abortSignal.reason); };
    abortSignal.addEventListener('abort', onAbort, { once: true });
    if (abortSignal.aborted) onAbort();
  });
  try { return await Promise.race([current, cancelled]); }
  finally { abortSignal.removeEventListener('abort', onAbort); }
}

// Track waits before entering either reply/session queue. This includes independent
// concurrent exchanges, not only nested calls sharing an async execution context.
// Session serialization remains intact; cyclic requests fail before transcript ingress.
const replyWaits = new Set();
function replySessionKey(rootDir, session) { return JSON.stringify([String(rootDir), session]); }
function beginReplyWait(from, to) {
  const pending = [to];
  const visited = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (current === from) {
      throw new Error('agent_message_reply_cycle: recipient is waiting on this session; return your question or result as your final reply to the existing exchange instead of requesting another reply');
    }
    if (visited.has(current)) continue;
    visited.add(current);
    for (const edge of replyWaits) if (edge.from === current) pending.push(edge.to);
  }
  const edge = { from, to };
  replyWaits.add(edge);
  return () => replyWaits.delete(edge);
}

function text(value) { return String(value ?? '').trim(); }
function agentId(value, field) {
  const id = text(value);
  if (!id || id === '.' || id === '..' || !ID.test(id)) throw new Error(`${field}_invalid`);
  return id;
}
// Both participants must opt in, including direct sends that bypass discovery.
function assertA2AParticipant(agent) {
  if (!agent?.modAgent) return;
  if (agent.enabled === false) throw new Error('mod_agent_unavailable');
  if (agent.modAgent.capabilities?.a2a !== true) throw new Error('agent_message_a2a_disabled');
  assertModAgentAvailable(agent);
}
// A turn can outlive an owner capability update. Re-resolve mod identities
// before admission/queued ingress instead of trusting a stale turn snapshot.
async function assertFreshA2AParticipant(runtime, resolveRuntime) {
  const original = runtime?.agent;
  assertA2AParticipant(original);
  if (!original?.modAgent) return runtime;
  let current;
  try { current = await resolveRuntime(runtime.agentId); } catch { throw new Error('mod_agent_unavailable'); }
  if (current?.agentId !== runtime.agentId || current.agent?.id !== runtime.agentId
      || current.agent?.modAgent?.ownerModId !== original.modAgent.ownerModId) throw new Error('mod_agent_unavailable');
  assertA2AParticipant(current.agent);
  return current;
}
function recipientReference(value) {
  // References are registry input, not path components. Validate the canonical
  // ID only after resolution so multiword and Unicode display names work too.
  const reference = text(value);
  if (!reference || reference.length > 96) throw new Error('agent_message_recipient_invalid');
  return reference;
}
function sessionId(value) {
  const id = text(value || 'default');
  if (!id || id.length > 120) throw new Error('agent_message_target_session_invalid');
  return id;
}
function mode(value) {
  const resolved = text(value || 'deliver');
  if (!MODES.has(resolved)) throw new Error('agent_message_mode_invalid');
  return resolved;
}
function provenance({ sender, senderRuntime, recipient, sourceSessionId, targetSessionId, sourceRunId, messageMode, direction, replyToEntryId = null }) {
  return {
    kind: 'agent-message',
    fromAgentId: sender,
    fromAgentName: senderRuntime?.agent?.name || sender,
    toAgentId: recipient,
    messageMode,
    direction,
    sourceSessionId: sourceSessionId || null,
    targetSessionId,
    sourceRunId: sourceRunId || null,
    replyToEntryId,
  };
}

async function appendAgentMessage({ conversationStore, agentId: transcriptAgentId, sessionId: targetSessionId, content, sender, senderRuntime, recipient, sourceSessionId, sourceRunId, messageMode, direction, deliveryId, replyToEntryId = null, entersPrompt = undefined, replyOutcome = null, citationFields = {} }) {
  return conversationAuthority({ store: conversationStore, agentId: transcriptAgentId }).appendTurnIfAbsent({
    sessionId: targetSessionId,
    role: 'agent',
    content,
    runId: sourceRunId,
    ...(entersPrompt === undefined ? {} : { entersPrompt }),
    metadata: { ...provenance({ sender, senderRuntime, recipient, sourceSessionId, targetSessionId, sourceRunId, messageMode, direction, replyToEntryId }), ...citationFields, ...(replyOutcome || {}) },
  }, { idempotencyKey: `${deliveryId}:${direction}` });
}

// An agent message is a first-class, attributed transcript turn. It is not a
// user turn; attribution identifies where the message came from.
// parentTraceContext is runtime-only transport: never add it to delivery identity,
// persisted requests, transcript provenance, or model-visible content.
export async function sendAgentMessage({ conversationStore = null, senderRuntime, resolveRecipientRuntime, runRecipientReply = null, recipientAgentId, targetSessionId = null, replyTo = null, citationEntryIds = null, content, messageMode = 'request_reply', runId = null, sourceSessionId = null, parentTraceContext = null, abortSignal = null, onAddressedParticipant = null, groupChannelContext = null, groupSessionRoot = null } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  abortSignal?.throwIfAborted();
  const sender = agentId(senderRuntime?.agentId, 'agent_message_sender');
  assertA2AParticipant(senderRuntime?.agent);
  const requestedRecipient = recipientReference(recipientAgentId);
  // A2A carries complete attributed content; transport and recipient model
  // admission own their resource budgets. Never clip before idempotency hashing.
  const body = text(content);
  if (!body) throw new Error('agent_message_content_required');
  const resolvedMode = mode(messageMode);
  if (typeof resolveRecipientRuntime !== 'function') throw new Error('agent_message_delivery_unavailable');
  await assertFreshA2AParticipant(senderRuntime, resolveRecipientRuntime);
  const recipientRuntime = await resolveRecipientRuntime(requestedRecipient);
  if (!recipientRuntime?.agentWorkspaceRoot || !recipientRuntime?.agentId) throw new Error('agent_message_recipient_unavailable');
  const recipient = agentId(recipientRuntime.agentId, 'agent_message_recipient');
  const self = sender === recipient;
  if (self && (groupChannelContext || !text(targetSessionId))) throw new Error('agent_message_self_send_forbidden');
  await assertFreshA2AParticipant(senderRuntime, resolveRecipientRuntime);
  await assertFreshA2AParticipant(recipientRuntime, resolveRecipientRuntime);
  if (groupChannelContext) assertTrustedGroupChannelContext(groupChannelContext);
  const room = groupChannelContext?.participantAgentIds.includes(recipient) ? groupChannelContext : null;
  // Only runtime-attested exchange context supplies an implicit return address.
  // Resolve agent aliases first, and never infer routes from transcript/prose.
  const implicitReplySession = replyTo?.recipientAgentId === recipient ? replyTo.sessionId : null;
  const separateInbox = !self && recipientRuntime.agent?.contextConfig?.a2aInDefault === false;
  const incomingSession = separateInbox ? `a2a-${sender}` : 'default';
  const explicitSession = text(targetSessionId);
  const requestedSession = sessionId(explicitSession || implicitReplySession || incomingSession);
  // Room replies have their own history lane: broadcast participants may both
  // be running and must never wait for each other's operator session to drain.
  const session = room ? `room-a2a-${createHash('sha256').update(JSON.stringify([room.rootDir, room.channelId, ...(room.generation && room.generation !== '0' ? [room.generation] : [])])).digest('hex')}`
    : separateInbox && requestedSession === 'default' ? incomingSession : requestedSession;
  if (!room) await assertPrivateGroupSession({ conversationStore, agentId: recipient, sessionId: session, groupRoot: groupSessionRoot });
  const peerInbox = !room && separateInbox && ((!explicitSession && !implicitReplySession) || requestedSession === 'default');
  const sourceMetadata = await conversationStore.getMetadata({ agentId: sender, sessionId: sourceSessionId || 'default' });
  const source = sessionId(sourceMetadata?.contextIsolation?.historySessionId || sourceSessionId || 'default');
  if (self) {
    // Compare logical history as well as the isolated execution lane. Never
    // redirect an explicitly addressed self message to a different inbox.
    const destination = await conversationStore.getMetadata({ agentId: recipient, sessionId: session });
    if ([source, sourceSessionId].includes(requestedSession) || [source, sourceSessionId].includes(session)
        || destination?.contextIsolation?.historySessionId) throw new Error('agent_message_self_send_forbidden');
    await assertPrivateGroupSession({ conversationStore, agentId: sender, sessionId: source, groupRoot: groupSessionRoot });
    if (replyTo && resolvedMode !== 'deliver') throw new Error('agent_message_reply_cycle');
  }
  if (citationEntryIds != null && (groupChannelContext || resolvedMode === 'deliver' || !sourceSessionId)) {
    throw new Error('agent_message_citations_private_reply_only');
  }
  const citations = citationEntryIds == null ? null
    : await resolveCitations(conversationStore, sender, source, citationEntryIds, abortSignal);
  const citationFields = citations ? { citationEntryIds: citations.entries.map(entry => entry.entryId) } : {};
  const deliveryId = createHash('sha256').update(JSON.stringify([sender, recipient, source, session, runId || null, resolvedMode, body, ...(citations ? [citations] : []), ...(room ? [room.rootDir, room.channelId, ...(room.generation && room.generation !== '0' ? [room.generation] : [])] : [])])).digest('hex');
  // A runtime-attested return is part of the original conversation, not a
  // new independent A2A ingress (even when that agent has a dedicated inbox).
  const contextBoundary = room ? { key: `room-a2a:${sender}:${source}:${runId || deliveryId}` } : session !== implicitReplySession && session !== 'default' && recipientRuntime.agent?.contextConfig?.a2aInDefault === false
    ? { key: `a2a:${sender}:${source}:${runId || deliveryId}` } : null;
  const executionSession = contextBoundary ? contextSessionId({ agentId: recipient, historySessionId: session, key: contextBoundary.key }) : null;
  const deliveryRequest = { sender, recipient, sourceSessionId: source, targetSessionId: session, runId: runId || null, messageMode: resolvedMode, content: body, ...citationFields };

  const deliver = async () => {
    // A queued request must not enter either transcript if its owner went away.
    abortSignal?.throwIfAborted();
    await assertFreshA2AParticipant(senderRuntime, resolveRecipientRuntime);
    await assertFreshA2AParticipant(recipientRuntime, resolveRecipientRuntime);
    abortSignal?.throwIfAborted();
    if (room) await assertGroupChannelMembers(room, sender, recipient);
    // Only automatic ingress owns peer-inbox metadata. Labels are presentation,
    // never routing keys; a display-name change cannot create another lane.
    // Materialize on contact, not on the preference toggle, and retain unrelated
    // metadata (including the existing archive/reset lifecycle).
    if (peerInbox) {
      await conversationStore.updateMetadata({ agentId: recipient, sessionId: session,
        update: metadata => ({ ...metadata, a2aPeerAgentId: sender,
          label: `A2A - ${text(senderRuntime.agent?.name) || sender}` }) });
    }
    abortSignal?.throwIfAborted();
    const recipientEntry = await appendAgentMessage({
      conversationStore, agentId: recipient, sessionId: session, content: body,
      sender, senderRuntime, recipient, sourceSessionId: source, sourceRunId: runId,
      messageMode: resolvedMode, direction: 'inbound', deliveryId, citationFields,
    });
    // Routing fact only: recipient ingress succeeded, independently of reply outcome.
    onAddressedParticipant?.(recipientRuntime);
    const sourceEntry = await appendAgentMessage({
      conversationStore, agentId: sender, sessionId: source, content: body,
      sender, senderRuntime, recipient, sourceSessionId: source, sourceRunId: runId,
      messageMode: resolvedMode, direction: 'outbound', deliveryId, citationFields, replyToEntryId: recipientEntry.id,
    });
    const roomEntry = room ? await appendGroupChannelA2A(room, { conversationStore, sender, recipient,
      role: 'agent', content: body, runId, idempotencyKey: `${deliveryId}:room-request`,
      metadata: { fromAgentId: sender, fromAgentName: senderRuntime.agent?.name || sender,
        recipientAgentIds: [recipient], delivery: 'targeted', messageMode: resolvedMode,
        deliveryId, recipientEntryId: recipientEntry.id } }) : null;
    return {
      recipientEntry,
      sourceEntry,
      receipt: {
        tool: 'agent_send_message', ok: true, messageMode: resolvedMode, ...citationFields,
        deliveryId, senderAgentId: sender, recipientAgentId: recipient, sourceSessionId: source, targetSessionId: session,
        sourceEntryId: sourceEntry.id, recipientEntryId: recipientEntry.id, deliveredAt: recipientEntry.ts,
        ...(roomEntry ? { roomEntryId: roomEntry.id, channelId: room.channelId } : {}),
        autoExecuted: false,
      },
    };
  };
  if (!['request_reply', 'request_reply_complete'].includes(resolvedMode)) return (await deliver()).receipt;
  if (typeof runRecipientReply !== 'function') throw new Error('agent_message_reply_unavailable');
  if (typeof conversationStore.claimAgentMessageDelivery !== 'function' || typeof conversationStore.completeAgentMessageDelivery !== 'function' || typeof conversationStore.readAgentMessageDelivery !== 'function') throw new Error('agent_message_delivery_store_required');

  // Claim before recipient ingress or execution. A concurrent/restarted retry
  // observes the same durable terminal result rather than waking the recipient twice.
  abortSignal?.throwIfAborted();
  const claim = await conversationStore.claimAgentMessageDelivery({ deliveryId, request: deliveryRequest });
  const safeDelivery = result => {
    if (!result?.reply || typeof result.reply !== 'object') return result;
    // Old completed deliveries predate the diagnostic boundary. Sanitize the
    // outward projection on every replay, without rewriting durable evidence
    // or executing the recipient again. Public answer text is not diagnostic.
    const { error, modelFailure, modelRecovery, ...reply } = result.reply;
    return { ...result, ...(typeof result.error === 'string' ? { error: sanitizeProviderMessage(result.error) || null } : {}),
      reply: { ...reply, error: sanitizeProviderMessage(error) || null,
        ...projectModelRecoveryMetadata({ modelFailure, modelRecovery }) } };
  };
  const observedDelivery = result => {
    // Durable replay may skip deliver(); only a persisted ingress receipt is
    // evidence that this canonical peer was actually addressed.
    if (result?.recipientEntryId && result.recipientAgentId === recipient) onAddressedParticipant?.(recipientRuntime);
    return safeDelivery(result);
  };
  if (!claim.execute) {
    abortSignal?.throwIfAborted();
    if (claim.status === 'completed' || claim.status === 'unowned') return observedDelivery(claim.result);
    for (;;) {
      abortSignal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const observed = await conversationStore.readAgentMessageDelivery({ deliveryId });
      if (observed?.status === 'completed' || observed?.status === 'unowned') return observedDelivery(observed.result);
      if (!observed) throw new Error('agent_message_delivery_claim_missing');
    }
  }

  const ownership = { deliveryId, ownerId: claim.ownerId };
  const complete = async result => safeDelivery(await conversationStore.completeAgentMessageDelivery({ ...ownership, result }));
  const assertOwner = () => conversationStore.assertAgentMessageDeliveryOwner?.(ownership);
  const execute = work => typeof conversationStore.executeAgentMessageDelivery === 'function'
    ? conversationStore.executeAgentMessageDelivery(ownership, work) : work();
  return execute(async () => {
    let releaseWait;
    let releaseLaneWait;
    let exchange;
    try {
      // Ingress is part of the recipient reply transaction. Appending a second
      // A2A message while the first recipient run owns this session advances the
      // transcript underneath it and makes the first terminal commit stale. Queue
      // both delivery and execution per recipient session instead.
      // Room recipients execute in isolated sessions. A nested return targets
      // its waiting sender identity, while independent broadcast turns do not.
      releaseWait = beginReplyWait(
        replySessionKey(senderRuntime.agentWorkspaceRoot, room ? sourceSessionId || 'default' : source),
        replySessionKey(recipientRuntime.agentWorkspaceRoot, room ? implicitReplySession || executionSession || session : session),
      );
      if (room) releaseLaneWait = beginReplyWait(
        replySessionKey(senderRuntime.agentWorkspaceRoot, sourceSessionId || 'default'),
        replySessionKey(recipientRuntime.agentWorkspaceRoot, session),
      );
      exchange = await serializeRecipientReply({
        rootDir: recipientRuntime.agentWorkspaceRoot,
        sessionId: session,
        executionSessionId: room ? executionSession : null,
        abortSignal,
        operation: async () => {
          abortSignal?.throwIfAborted();
          await assertOwner();
          await assertFreshA2AParticipant(senderRuntime, resolveRecipientRuntime);
          await assertFreshA2AParticipant(recipientRuntime, resolveRecipientRuntime);
          // Reserve/rotate before ingress, never after the new inbound exists.
          if (executionSession && typeof conversationStore.prepareA2AHistory === 'function') {
            await conversationStore.prepareA2AHistory({ agentId: recipient, sessionId: session, executionSessionId: executionSession, deliveryId, sourceAgentId: sender, sourceSessionId: sourceSessionId || 'default', sourceRunId: runId });
          }
          const delivery = await deliver();
          abortSignal?.throwIfAborted();
          await assertOwner();
          await assertFreshA2AParticipant(senderRuntime, resolveRecipientRuntime);
          const currentRecipientRuntime = await assertFreshA2AParticipant(recipientRuntime, resolveRecipientRuntime);
          const freshRoom = room ? await refreshGroupChannelContext(room, { conversationStore, sender, recipient }) : null;
          const currentRoom = freshRoom ? createGroupChannelContext({ ...freshRoom, steering: undefined,
            triggerEntryId: delivery.receipt.roomEntryId, operatorUploads: null,
            triggerAudience: { delivery: 'targeted', recipientAgentIds: [recipient] },
            peerMessage: { senderAgentId: sender, senderAgentName: senderRuntime.agent?.name || sender,
              sourceSessionId: sourceSessionId || 'default', messageMode: resolvedMode, roomEntryId: delivery.receipt.roomEntryId },
          }) : null;
          let response;
          try {
            response = await runRecipientReply({ recipientRuntime: currentRecipientRuntime, recipientSessionId: session, content: body, citations, senderAgentId: sender, sourceSessionId: room ? sourceSessionId || 'default' : source, sourceRunId: runId, messageMode: resolvedMode, inboundEntryId: delivery.recipientEntry.id, contextBoundary, parentTraceContext, parentSignal: abortSignal,
              groupChannelContext: currentRoom });
          } catch (error) {
            // Only the nested execution boundary classifies thrown model/config
            // failures. Keep the ingress receipt; never serialize the exception.
            const modelFailure = projectModelFailure(classifyModelFailure(error, { signal: abortSignal }));
            response = { ok: false, decision: modelFailure.origin === 'cancelled' ? 'cancelled' : 'model_failed',
              error: modelFailure.message || modelFailure.code, modelFailure };
          }
          return { ...delivery, reply: response };
        },
      });
      const { sourceEntry, receipt, reply } = exchange;
      const replyText = text(reply?.answerText);
      const recovery = projectModelRecoveryMetadata(reply);
      const replyDecision = reply?.decision || reply?.reply?.decision || null;
      const replyError = (recovery.modelFailure?.origin !== 'unknown' && recovery.modelFailure?.code)
        || sanitizeProviderMessage(reply?.error || reply?.reply?.error) || recovery.modelFailure?.code || null;
      const replyIdentity = { runId: reply?.runId || null, recipientReplyEntryId: reply?.recipientReplyEntryId || null };
      if (!replyText) {
        const failed = { ...receipt, ok: false, reply: { ok: false, decision: replyDecision,
          error: replyError || 'agent_message_reply_empty', content: null, ...replyIdentity, ...recovery,
          ...(recovery.modelFailure ? { retryable: recovery.modelFailure.retryable } : {}) } };
        return await complete(failed);
      }
      await assertOwner();
      // A blocked peer answer is a legitimate attributed answer. Failed, cancelled
      // and incomplete partials remain visible, but never become prompt history.
      const replyStatus = chatTerminalStatus({ ...reply, ok: reply?.ok !== false });
      const failedPartial = replyDecision !== 'blocked' && replyStatus !== 'completed';
      if (failedPartial) recovery.modelFailure ||= projectModelFailure({ code: replyDecision || 'model_failed' });
      // Only peer answers follow the current inbox preference. A self exchange
      // returns to its own originating history, including default.
      const replyRecipientRuntime = await resolveRecipientRuntime(sender);
      const replySession = !self && source === 'default' && replyRecipientRuntime?.agent?.contextConfig?.a2aInDefault === false
        ? `a2a-${recipient}` : source;
      if (replySession !== source) {
        await conversationStore.updateMetadata({ agentId: sender, sessionId: replySession,
          update: metadata => ({ ...metadata, a2aPeerAgentId: recipient,
            label: `A2A - ${text(recipientRuntime.agent?.name) || recipient}` }) });
      }
      const replyEntry = await appendAgentMessage({
        conversationStore, agentId: sender, sessionId: replySession, content: replyText,
        sender: recipient, senderRuntime: recipientRuntime, recipient: sender,
        sourceSessionId: session, sourceRunId: reply?.runId || null,
        messageMode: 'reply', direction: 'inbound', deliveryId: `${deliveryId}:reply`, replyToEntryId: sourceEntry.id,
        entersPrompt: !failedPartial, replyOutcome: { decision: replyDecision, terminalStatus: replyDecision === 'blocked' ? 'blocked' : replyStatus, ...recovery },
      });
      const roomReply = room ? await appendGroupChannelA2A(room, { conversationStore, sender, recipient,
        role: 'agent', content: replyText, runId: reply.runId || null, idempotencyKey: `${deliveryId}:room-reply`,
        metadata: { fromAgentId: recipient, fromAgentName: recipientRuntime.agent?.name || recipient,
          recipientAgentIds: [sender], delivery: 'targeted-reply', messageMode: 'reply', deliveryId,
          replyToEntryId: receipt.roomEntryId, replyEntersPrompt: !failedPartial,
          decision: replyDecision, terminalStatus: replyDecision === 'blocked' ? 'blocked' : replyStatus,
          ...recovery } }) : null;
      const result = {
        ...receipt,
        ok: reply?.ok !== false && !failedPartial && replyDecision !== 'blocked',
        reply: {
          ok: reply?.ok !== false && !failedPartial && replyDecision !== 'blocked',
          decision: replyDecision,
          error: replyError,
          ...replyIdentity,
          ...recovery,
          ...(recovery.modelFailure ? { retryable: recovery.modelFailure.retryable } : {}),
          entryId: replyEntry.id,
          ...(roomReply ? { roomEntryId: roomReply.id } : {}),
          // This bounded reply is the explicit result of the sender's tool call,
          // so it must reach the sender's continuation as well as its transcript.
          content: replyText,
        },
      };
      const completed = await complete(result);
      if (executionSession && resolvedMode === 'request_reply_complete' && completed.ok && completed.reply?.ok) {
        await conversationStore.updateMetadata({ agentId: recipient, sessionId: executionSession,
          update: metadata => {
            const exchange = metadata.a2aExchange;
            if (!exchange?.openDeliveryIds?.includes(deliveryId)) return metadata;
            const openDeliveryIds = exchange.openDeliveryIds.filter(id => id !== deliveryId);
            return { ...metadata, a2aExchange: { ...exchange, openDeliveryIds, state: openDeliveryIds.length ? 'open' : 'closed' } };
          } });
      }
      return completed;
    } catch (error) {
      const reply = exchange?.reply;
      const failed = {
        ...(exchange?.receipt || {}), tool: 'agent_send_message', ok: false,
        messageMode: resolvedMode, deliveryId, senderAgentId: sender, recipientAgentId: recipient,
        sourceSessionId: source, targetSessionId: session, autoExecuted: false,
        reply: { ok: false, decision: reply?.decision || null,
          error: sanitizeProviderMessage(typeof error === 'string' ? error : error?.message) || 'agent_message_reply_failed',
          content: null, runId: reply?.runId || null, recipientReplyEntryId: reply?.recipientReplyEntryId || null,
          ...projectModelRecoveryMetadata(reply), executionOutcome: reply ? 'returned' : 'unknown', retryable: false },
      };
      // If persistence acknowledged an earlier terminal result, the store returns
      // that exact winner. If it is unavailable, propagate rather than invent one.
      return await complete(failed);
    } finally { releaseLaneWait?.(); releaseWait?.(); }
  });
}

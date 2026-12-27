import { groupEntryVisible, groupEraRanges } from './group-era-visibility.mjs';
import { createGroupSteering } from './group-steering.mjs';
import { validateRoomWakeOverride } from './conversation-settings.mjs';
import { assertRoomGeneration } from './group-channel-store.mjs';
import { groupSessionId } from './group-session-id.mjs';
import { createHash } from 'node:crypto';
import { createBackgroundLifecycle } from './background-lifecycle.mjs';
import { createChatTurnRunId } from './chat-turn-run-id.mjs';
import { createGroupChannelContext } from './group-channel-a2a.mjs';
import { readGroupChannel, readGroupChannelTurns, withGroupChannelAdmission, notifyGroupChannelChange, updateGroupChannelTimestamp } from './group-channel-store.mjs';
import { assertModAgentAvailable } from './mod-agent-runtime.mjs';
import { createGroupRunObservers } from './group-run-activity.mjs';
import { classifyRuntimeOutcome } from './runtime-outcome.mjs';
import { roomFailureMetadata } from './group-chat-failure.mjs';

const services = new WeakMap();
const serviceKey = stores => stores?.scheduledJobs || stores?.conversations;
export function groupChatServiceForStores(stores) { const key = serviceKey(stores); return key ? services.get(key) || null : null; }

function wakeRunId(deliveryId, agentId) {
  return 'group-wake-' + createHash('sha256').update(JSON.stringify([deliveryId, agentId])).digest('hex');
}

// A group send admits independent room turns, not nested A2A calls. The sender
// never waits for a recipient to finish, so A -> B -> A cannot deadlock a lane.
// Only explicit sends wake members; a final room answer never starts a loop.
export function createGroupChatService({ runtimeDataRoot, projectRoot, stores, resolveAgentRuntime, executeTurn,
  groupChannelRuns = new Map(), groupChannelRunKey = (...parts) => parts.join(':'), telemetry = null } = {}) {
  if (typeof runtimeDataRoot !== 'function' || typeof executeTurn !== 'function' || typeof resolveAgentRuntime !== 'function' || !stores?.conversations) throw new Error('group_chat_dependencies_required');
  const lifecycle = createBackgroundLifecycle({ name: 'group_chat', logger: console });
  const conversationStore = stores.conversations;
  const wakeStore = stores.groupChatWakes;
  const inflight = new Map();
  const launchedWakes = new Set();
  const enqueue = createGroupSteering();
  let recovery, subscription, scanning;
  let dirty = false;
  async function participant(reference) {
    let runtime;
    try { runtime = await resolveAgentRuntime(reference); } catch { throw new Error('group_chat_agent_unavailable'); }
    if (!runtime?.agentId || runtime.agent?.enabled === false) throw new Error('group_chat_agent_unavailable');
    if (runtime.agent?.modAgent) {
      if (runtime.agent.modAgent.capabilities?.a2a !== true) throw new Error('agent_message_a2a_disabled');
      assertModAgentAvailable(runtime.agent);
    }
    return runtime;
  }
  function assertMember(channel, agentId) {
    if (!channel) throw new Error('group_channel_not_found');
    if (!channel.participantAgentIds.includes(agentId)) throw new Error('group_chat_membership_required');
  }
  async function currentChannel(rootDir, channel, agentId, senderAgentId) {
    const fresh = await readGroupChannel({ rootDir, id: channel.id });
    assertMember(fresh, agentId);
    assertRoomGeneration(fresh, channel.generation ?? '0');
    if (fresh.createdAt !== channel.createdAt) throw new Error('group_channel_replaced');
    if (senderAgentId) assertMember(fresh, senderAgentId);
    return fresh;
  }
  function launch({ rootDir, channel, agentId, entry, senderAgentId = null, runId = null, abortSignal = null, job = null, wake = null, attachments = [] }) {
    const sessionId = groupSessionId({channelId:channel.id,generation:channel.generation});
    runId ||= createChatTurnRunId({ sessionId, prefix: `group-${agentId}` });
    const run = { agentId, runId, sessionId };
    if (wake && (wake.status !== 'pending' || launchedWakes.has(wake.id))) return { run, completion: Promise.resolve() };
    if (wake) launchedWakes.add(wake.id);
    const controller = new AbortController();
    const signals = [lifecycle.signal, ...(abortSignal ? [abortSignal] : [])];
    const cancel = () => controller.abort(signals.find(signal => signal.aborted)?.reason || new Error('cancelled'));
    for (const signal of signals) { signal.addEventListener('abort', cancel, { once: true }); if (signal.aborted) cancel(); }
    const record = { channelId: channel.id, agentId, runId, sessionId, controller,
      startedAt: new Date().toISOString(), phase: 'queued', cancelled: false, reason: null, answerText: '', activity: [] };
    const notify = () => notifyGroupChannelChange({ rootDir, channelId: channel.id });
    const onAbort = () => { record.cancelled = true; record.phase = 'cancelling'; notify(); };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) onAbort();
    const key = groupChannelRunKey(channel.id, agentId, runId);
    groupChannelRuns.set(key, record);
    notify();
    const inRoom = work => withGroupChannelAdmission({ rootDir, channelId: channel.id }, async ({ appendTurn }) => {
      const fresh = await currentChannel(rootDir, channel, agentId, senderAgentId);
      return work({ fresh, appendTurn: turn => appendTurn({...turn, expectedGeneration:fresh.generation}) });
    });
    let claimState = 'pending';
    const onAdmitted = wake ? () => inRoom(async () => {
      if (claimState !== 'pending') throw new Error('group_chat_wake_not_pending');
      await participant(agentId);
      await participant(senderAgentId);
      controller.signal.throwIfAborted();
      claimState = 'unknown';
      claimState = await wakeStore.claim(wake.id) ? 'running' : 'unavailable';
      if (claimState !== 'running') throw new Error('group_chat_wake_not_pending');
      controller.signal.throwIfAborted();
    }) : () => {};
    const ownsWake = () => claimState === 'pending' || claimState === 'running';
    async function completeWake(status) {
      if (!wake || !ownsWake()) return;
      // Shutdown leaves unstarted work available to the next startup.
      if (claimState === 'pending' && lifecycle.stopped && controller.signal.reason === lifecycle.signal.reason) return;
      try {
        await wakeStore.complete(wake.id, status, { from: claimState });
      } catch (error) {
        lifecycle.reportFailure(error, 'wake_completion');
      }
    }
    const slot = enqueue({ agentId, sessionId, runId, entry, wake, signal: controller.signal });
    async function execute() {
      let runtime, result, outcome;
      try {
        controller.signal.throwIfAborted();
        runtime = await participant(agentId);
        const senderRuntime = senderAgentId ? await participant(senderAgentId) : null;
        const context = await inRoom(async ({ fresh }) => {
          // A recovered or queued wake may predate this participant's era.
          // Do not forward its body/uploads or write a failure to the room.
          const ranges = await groupEraRanges(conversationStore, agentId);
          if (!groupEntryVisible(entry, ranges)) return null;
          const room = await readGroupChannelTurns({ rootDir, conversationStore, channelId: channel.id, limit: 500,
            roomRanges: ranges, signal: controller.signal });
          const peerMessage = senderRuntime ? { senderAgentId,
            senderAgentName: senderRuntime.agent?.name || senderAgentId, sourceSessionId: sessionId,
            messageMode: 'group', roomEntryId: entry.id } : null;
          return createGroupChannelContext({ rootDir, channelId: channel.id, channelName: fresh.name,
            generation: fresh.generation, channelCreatedAt: fresh.createdAt, participantAgentIds: fresh.participantAgentIds,
            turns: room.turns.filter(turn => turn.metadata?.replyEntersPrompt !== false && turn.metadata?.failed !== true), peerMessage,
            triggerEntryId: entry.id, onAdmitted, steering: slot.steering,
            ...(wake && entry.metadata?.sender === 'mod' && entry.metadata.projectBinding &&
              entry.metadata.projectBinding.senderId === senderAgentId && entry.metadata.projectBinding.owner === entry.metadata.ownerModId ? {projectBinding:entry.metadata.projectBinding} : {}),
            triggerAudience: { recipientAgentIds: entry.metadata?.recipientAgentIds, delivery: entry.metadata?.delivery, audience: entry.metadata?.audience },
            operatorUploads: entry.metadata?.sender === 'operator' ? entry.metadata.attachments : null, ...(job ? { scheduledJobId: job.id } : {}) });
        });
        controller.signal.throwIfAborted();
        if (!context) return completeWake('cancelled');
        record.phase = 'thinking';
        notify();
        let selection = {};
        if (wake && entry.metadata?.sender === 'mod' && entry.metadata.wakeOverride) {
          const { ownerModId, recipientAgentIds, wakeOverride } = entry.metadata;
          if (!ownerModId || recipientAgentIds?.length !== 1 || recipientAgentIds[0] !== agentId) throw new Error('invalid_wake_override');
          selection = await validateRoomWakeOverride({ stores, channel, agentId, wakeOverride });
        }
        result = await executeTurn({
          attachmentInput: attachments,
          ...createGroupRunObservers(record, notify),
          body: { ...selection, message: entry.content, attachments, sessionId, runId, abortSignal: controller.signal,
            ...(job?.modelConnectionId ? { modelConnectionId: job.modelConnectionId, model: job.model } : {}) },
          rootDir: projectRoot, stores, agentRuntime: runtime, resolveAgentRuntime, telemetry,
          turnSource: job ? 'scheduled' : entry.metadata?.sender === 'operator' ? null : 'group-chat', runSource: job ? 'scheduled' : entry.metadata?.sender === 'operator' ? 'group-channel' : 'group-chat',
          groupChannelContext: context,
        });
        if (result?.runId && result.runId !== runId) throw new Error('group_chat_run_mismatch');
        controller.signal.throwIfAborted();
        outcome = classifyRuntimeOutcome(result);
        if (wake && (outcome.ok ? claimState !== 'running' : !ownsWake())) throw new Error('group_chat_wake_not_admitted');
      } catch (error) {
        if (!controller.signal.aborted && ownsWake()) {
          // Error entries must pass the same room fence as final answers.
          await inRoom(({ appendTurn }) => {
            controller.signal.throwIfAborted();
            return appendTurn({ conversationStore, role: 'agent', content: '', runId,
              idempotencyKey: `group-chat-error:${agentId}:${runId}`,
              metadata: { fromAgentId: agentId, recipient: 'group', participantSessionId: sessionId,
                replyToEntryId: entry.id, decision: null, failed: true, replyEntersPrompt: false,
                ...roomFailureMetadata(null, record, error), activity: record.activity, progress: record.progress || [] } });
          }).catch(() => {});
        }
        await completeWake(controller.signal.aborted ? 'cancelled' : 'failed');
        throw error;
      }
      const failed = !outcome.ok;
      const content = typeof result?.answerText === 'string' ? result.answerText : '';
      // A room persistence error after model success leaves the claimed
      // wake for startup to mark interrupted.
      const post = failed || job || content || result?.assistantTurn?.metadata?.outputArtifacts?.length;
      if (post || (outcome.ok && slot.acknowledged().length)) {
        await inRoom(async ({ appendTurn, fresh }) => {
          controller.signal.throwIfAborted();
          const handled = outcome.ok ? slot.acknowledged().filter(({ entry }) =>
            !entry.metadata.fromAgentId || fresh.participantAgentIds.includes(entry.metadata.fromAgentId)) : [];
          const final = { role: 'agent', content, runId,
            idempotencyKey: `group-chat-final:${agentId}:${runId}`,
            metadata: { fromAgentId: agentId, fromAgentName: runtime.agent?.name || agentId,
              recipient: 'group', participantSessionId: sessionId, replyToEntryId: entry.id,
              replyToSpeaker: entry.metadata?.fromAgentId || entry.metadata?.sender || null,
              replyEntersPrompt: !failed, decision: result?.decision || null,
              ...(failed ? { failed: true, ...roomFailureMetadata(result, record) } : { terminalStatus: outcome.status }),
              activity: record.activity, progress: record.progress || [], attachmentAgentId: agentId,
              outputArtifacts: result?.assistantTurn?.metadata?.outputArtifacts || [],
              ...(job ? { scheduledJobId: job.id } : {}) } };
          if (!handled.length) return post ? appendTurn({ ...final, conversationStore }) : null;
          const ids = handled.filter(item => item.wake).map(item => item.wake.id);
          const { completed, answer } = await conversationStore.withSessionLock({ agentId: 'group-channel',
            sessionId: channel.id, signal: controller.signal }, async (transactionStore, transaction) => {
            const completed = ids.length ? await wakeStore.completeSteered({ agentId, channelId: channel.id,
              channelCreatedAt: channel.createdAt, ids }, transaction) : new Set();
            const answer = post ? await appendTurn({ ...final, conversationStore: transactionStore, updateChannelMetadata: false }) : null;
            controller.signal.throwIfAborted();
            return { completed, answer };
          });
          for (const item of handled) item.handled = !item.wake || completed.has(item.wake.id);
          if (answer) await updateGroupChannelTimestamp(rootDir, channel.id, answer.ts)
            .catch(error => lifecycle.reportFailure(error, 'room_metadata'));
        }).catch(async error => {
          if (controller.signal.aborted) await completeWake('cancelled');
          else if (!outcome.ok) await completeWake(outcome.status);
          throw error;
        });
      }
      await completeWake(outcome.status);
      return result;
    }
    const completion = lifecycle.track(async () => {
      try {
        return await slot.run(execute, () => completeWake('cancelled'));
      } finally {
        for (const signal of signals) signal.removeEventListener('abort', cancel);
        if (wake) launchedWakes.delete(wake.id);
        controller.signal.removeEventListener('abort', onAbort);
        groupChannelRuns.delete(key);
        notify();
      }
    }, 'room_turn');
    return { run, completion };
  }
  async function send(options) {
    lifecycle.signal.throwIfAborted();
    return lifecycle.track(() => admitSend(options), 'send_admission');
  }
  async function admitSend({ channelId, senderAgentId, content, recipientAgentIds, wake = true,
    expectedGeneration, sourceRunId, sourceSessionId, toolCallId, abortSignal = null, modOwnerId = null, wakeOverride = null, projectBinding = null, assertCallerActive = null } = {}) {
    abortSignal?.throwIfAborted();
    lifecycle.signal.throwIfAborted();
    assertCallerActive?.();
    const senderRuntime = await participant(senderAgentId);
    const rootDir = await runtimeDataRoot();
    const message = typeof content === 'string' ? content.trim() : '';
    if (!message) throw new Error('content_required');
    const identity = createHash('sha256').update(JSON.stringify(['group-chat', senderRuntime.agentId,
      sourceSessionId, sourceRunId, toolCallId, channelId, message, recipientAgentIds ?? null, wake])).digest('hex');
    if (inflight.has(identity)) return inflight.get(identity);
    const operation = (async () => {
      const claim = await conversationStore.claimAgentMessageDelivery({ deliveryId: identity,
        request: { kind: 'group-chat', channelId, senderAgentId: senderRuntime.agentId, content: message } });
      if (!claim.execute) {
        if (claim.result) return claim.result;
        throw new Error('group_chat_send_in_progress');
      }
      const ownership = { deliveryId: identity, ownerId: claim.ownerId };
      const execute = work => conversationStore.executeAgentMessageDelivery(ownership, work);
      return execute(async () => {
        let result;
        try {
          result = await withGroupChannelAdmission({ rootDir, channelId }, async ({ appendTurn }) => {
            abortSignal?.throwIfAborted(); lifecycle.signal.throwIfAborted(); assertCallerActive?.();
            const channel = await readGroupChannel({ rootDir, id: channelId });
            assertMember(channel, senderRuntime.agentId);
            if (expectedGeneration !== undefined) assertRoomGeneration(channel,expectedGeneration);
            let targets;
            if (recipientAgentIds !== undefined) {
              if (!Array.isArray(recipientAgentIds) || !recipientAgentIds.length) throw new Error('group_chat_recipients_required');
              targets = [...new Set(await Promise.all(recipientAgentIds.map(async reference => (await participant(reference)).agentId)))];
              for (const target of targets) { assertMember(channel, target); if (target === senderRuntime.agentId) throw new Error('group_chat_self_wake_forbidden'); }
            } else targets = channel.participantAgentIds.filter(id => id !== senderRuntime.agentId);
            if (wake) {
              if (!wakeStore) throw new Error('group_chat_wake_store_required');
              if (!targets.length) throw new Error('group_chat_recipients_required');
              await Promise.all(targets.map(participant));
            }
            abortSignal?.throwIfAborted(); lifecycle.signal.throwIfAborted(); assertCallerActive?.();
            if (wakeOverride) {
              if (!modOwnerId || !wake || recipientAgentIds?.length !== 1) throw new Error('invalid_wake_override');
              await validateRoomWakeOverride({ stores, channel, agentId: targets[0], wakeOverride });
            }
            // The existing session lock lends one transaction to transcript,
            // wake outbox, and immutable admission receipt. No visible post can
            // commit while silently losing its promised recipient wakes.
            const accepted = await conversationStore.withSessionLock({ agentId: 'group-channel', sessionId: channelId, signal: abortSignal }, async (transactionStore, transaction) => {
              assertCallerActive?.(); abortSignal?.throwIfAborted();
              const entry = await appendTurn({ expectedGeneration:channel.generation, conversationStore: transactionStore, role: 'agent', content: message, runId: sourceRunId,
                idempotencyKey: `group-chat-send:${identity}`, updateChannelMetadata: false,
                metadata: { ...(modOwnerId ? { sender: 'mod', ownerModId: modOwnerId, ...(wakeOverride ? { wakeOverride } : {}), ...(projectBinding ? {projectBinding} : {}), sourceSessionId, sourceRunId } : {}), fromAgentId: senderRuntime.agentId, fromAgentName: senderRuntime.agent?.name || senderRuntime.agentId,
                  recipientAgentIds: targets, delivery: 'group-chat', audience: recipientAgentIds === undefined ? 'broadcast' : 'targeted', wake, deliveryId: identity } });
              const wakes = wake ? await wakeStore.enqueue(targets.map(agentId => ({
                deliveryId: identity, agentId, channelId, channelCreatedAt: channel.createdAt, entryId: entry.id,
                runId: wakeRunId(identity, agentId),
              })), { pool: transaction }) : [];
              const result = { ok: true, channelId, deliveryId: identity, entryId: entry.id, deliveredAt: entry.ts,
                status: wake ? 'accepted' : 'delivered', runs: wakes.map(item => ({ agentId: item.agentId, runId: item.runId, sessionId: groupSessionId({channelId,generation:channel.generation}) })) };
              await conversationStore.completeAgentMessageDelivery({ ...ownership, result }, { pool: transaction });
              return { entry, wakes, result };
            });
            notifyGroupChannelChange({ rootDir, channelId });
            await updateGroupChannelTimestamp(rootDir, channelId, accepted.entry.ts).catch(error => lifecycle.reportFailure(error, 'room_metadata'));
            for (const wake of accepted.wakes) launch({ rootDir, channel, agentId: wake.agentId, entry: accepted.entry,
              senderAgentId: senderRuntime.agentId, runId: wake.runId, wake });
            return accepted.result;
          });
        } catch (error) { result = { ok: false, channelId, error: String(error?.message || error) }; }
        return result.ok ? result : conversationStore.completeAgentMessageDelivery({ ...ownership, result });
      });
    })();
    inflight.set(identity, operation);
    try { return await operation; } finally { inflight.delete(identity); }
  }
  function drainPending() {
    dirty = true;
    if (scanning || lifecycle.stopped) return scanning || Promise.resolve();
    scanning = lifecycle.track(async () => {
      if (!wakeStore) throw new Error('group_chat_wake_store_required');
      const rootDir = await runtimeDataRoot();
      while (dirty && !lifecycle.stopped) {
        dirty = false;
        for (const wake of await wakeStore.listPending()) {
          if (lifecycle.stopped) break;
          if (launchedWakes.has(wake.id)) continue;
          await withGroupChannelAdmission({ rootDir, channelId: wake.channelId }, async () => {
            if (lifecycle.stopped || launchedWakes.has(wake.id)) return;
            const channel = await readGroupChannel({ rootDir, id: wake.channelId });
            const entry = channel?.createdAt === wake.channelCreatedAt
              ? await conversationStore.readActiveEntryById({ agentId: 'group-channel', sessionId: wake.channelId, entryId: wake.entryId })
              : null;
            const senderAgentId = entry?.metadata?.fromAgentId;
            if (entry?.type !== 'message' || typeof entry.content !== 'string' || !senderAgentId) {
              await wakeStore.complete(wake.id, 'cancelled', { from: 'pending' });
              return;
            }
            // A scan can span a committed acknowledgement and slot cleanup.
            if ((await wakeStore.get(wake.id))?.status !== 'pending') return;
            launch({ rootDir, channel, agentId: wake.agentId, entry, senderAgentId, runId: wake.runId, wake });
          });
        }
      }
    }, 'wake_dispatch').finally(() => { scanning = null; });
    return scanning;
  }
  async function recoverPending() {
    lifecycle.signal.throwIfAborted();
    return recovery ||= lifecycle.track(async () => {
      if (!wakeStore) throw new Error('group_chat_wake_store_required');
      await wakeStore.markInterrupted();
      await drainPending();
    }, 'wake_recovery');
  }
  async function start() {
    lifecycle.signal.throwIfAborted();
    return recovery ||= lifecycle.track(async () => {
      await wakeStore.markInterrupted();
      subscription = await wakeStore.subscribe(() => { void drainPending().catch(() => {}); },
        error => lifecycle.reportFailure(error, 'wake_subscription'));
      await drainPending();
    }, 'wake_startup');
  }
  async function runScheduledTurn(options) {
    lifecycle.signal.throwIfAborted();
    return lifecycle.track(() => admitScheduledTurn(options), 'scheduled_turn');
  }
  async function admitScheduledTurn({ job, runId, scheduledRunId, abortSignal } = {}) {
    lifecycle.signal.throwIfAborted(); abortSignal?.throwIfAborted();
    const rootDir = await runtimeDataRoot();
    const runtime = await participant(job.agentId);
    const accepted = await withGroupChannelAdmission({ rootDir, channelId: job.groupChannelId }, async ({ appendTurn }) => {
      const channel = await readGroupChannel({ rootDir, id: job.groupChannelId });
      assertMember(channel, runtime.agentId);
      if (job.jobKind !== 'prompt' || job.sessionId !== `group-${channel.id}` || job.contextMode !== 'continue') throw new Error('scheduled_job_group_destination_invalid');
      lifecycle.signal.throwIfAborted(); abortSignal?.throwIfAborted();
      const entry = await appendTurn({ expectedGeneration: channel.generation, conversationStore, role: 'system', content: job.prompt, runId,
        idempotencyKey: `group-chat-schedule:${scheduledRunId || runId}`,
        metadata: { sender: 'scheduler', scheduledJobId: job.id, scheduledRunId, recipientAgentIds: [job.agentId], delivery: 'scheduled' } });
      return launch({ rootDir, channel, agentId: job.agentId, entry, runId, abortSignal, job });
    });
    return accepted.completion;
  }
  const service = { launchOperatorTurn(options) {
    lifecycle.signal.throwIfAborted();
    return launch(options).run;
  }, rootDir: runtimeDataRoot, participant, send, start, recoverPending, runScheduledTurn, health: lifecycle.health,
    stop: lifecycle.stop,
    async close() { service.stop(); await lifecycle.close(); if (subscription) { const unsubscribe = subscription; subscription = null; await unsubscribe(); } } };
  const key = serviceKey(stores);
  if (key) services.set(key, service);
  return service;
}

import { isRoomSession } from '../../src/conversation-settings.mjs';
import { coreApiCaller } from '../../src/core-api-dispatch.mjs';
import { activeModAgentProvider, assertModAgentAvailable, hasActiveAgentOwner } from '../../src/mod-agent-runtime.mjs';
import { parseReference } from '../../src/shared-reference.mjs';
import { operatorReference } from '../../src/reference-read.mjs';
import { requestReadOwner } from './request-read-owner.mjs';

// Session discovery is a summary boundary, not a transport for execution evidence.
// Keep the shared reader and detail/export routes lossless for their other callers.
const sessionListFields = [
  'id', 'sessionId', 'agentId', 'label', 'displayName', 'externalModOwnerId', 'a2aPeerAgentId', 'summary',
  'createdAt', 'updatedAt', 'archived', 'turnCount', 'chatTurnCount',
  'parentSessionId', 'ownerTaskId', 'completedAt', 'kind', 'retentionDays', 'archivedAt',
];
const inventoryFields = sessionListFields.filter(key => key !== 'turnCount' && key !== 'chatTurnCount');
const nestedListFields = ['kind', 'retentionDays', 'archivedAt'];
function sessionListSummary(session, fields) {
  const summary = {};
  for (const field of fields) {
    if (Object.hasOwn(session, field)) summary[field] = session[field];
  }
  if (session.metadata && typeof session.metadata === 'object') {
    summary.metadata = {};
    for (const field of nestedListFields) {
      if (Object.hasOwn(session.metadata, field)) summary.metadata[field] = session.metadata[field];
    }
  }
  return summary;
}
export function createSessionRoutes({
  rootDir: projectRoot,
  readJsonBody,
  sendJson,
  resolveAgentRuntime,
  resolveArchiveAgentRuntime = resolveAgentRuntime,
  runtimeDataRoot,
  runtimeSessionRoot,
  runtimeConfig,
  activeConversationLimits,
  inspectSessionContext,
  inspectSessionContextStatus,
  activeChatRuns,
  searchSessionEvidence,
  searchBurrowSessionEvidence,
  agentsStore,
  agentRuntimeContext,
  archiveSessions,
  archiveCalendar,
  archiveSessionDetail,
  archiveRuns,
  archiveRunDetail,
  archiveDreams,
  archiveDreamDetail,
  archiveDreamGroups,
  archiveDreamGroupDetail,
  archiveWorkflowEvents,
  archiveWorkflowEventDetail,
  archiveContinuityCards,
  archiveContinuityCardDetail,
  listSessions,
  sessionDetail,
  sessionWriteHandoff,
  sessionContinuityScope,
  setSessionContinuityScope,
  clearSessionContinuityScope,
  sessionReadHandoff,
  sessionWriteHandoffCandidate,
  archiveSummaryForReset,
  archiveSummaryForSession,
  supersedeSessionRuns = null,
  clearDeletedHead = null,
  beginSessionAdmissionsReset = null,
  finishSessionAdmissionsReset = null,
  latestAuthorityExplanationForSession,
  listAuthorityExplanationsForSession,
  conversationStore = null, forge = null,
  archiveReadTimeoutMs,
} = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  const resultResponse = (res, result, success = 200) => {
    sendJson(res, result.ok === false ? (result.status || 500) : success, result);
    return true;
  };
  const checkpoint = ({ agentId, sessionId }) => sessionWriteHandoff({
    agentId, sessionId, title: `Boundary checkpoint before session reset: ${sessionId}`,
    runId: `session-reset-${Date.now()}`, message: `Preserve the useful state from session ${sessionId} before resetting it.`,
  });
  const summarize = (target, archiveId) => {
    void Promise.resolve().then(() => archiveSummaryForReset?.({ ...target, archiveId })).catch(() => {});
  };
  async function resetDefault(agentId, operationId) {
    const target = { agentId, sessionId: 'default' };
    let barrier;
    try {
      barrier = await beginSessionAdmissionsReset({ ...target, idleOnly: true });
      for (const run of activeChatRuns.values()) {
        if (run.agentId === agentId && run.sessionId === target.sessionId) return 'busy';
      }
      const skip = await conversationStore.idleResetSkip(target);
      if (skip) return skip;
      await checkpoint(target);
      const result = await conversationStore.reset({ ...target, operationId, idleOnly: true });
      if (result.skipped) return result.skipped;
      if (!result.ok) return 'failed';
      summarize(target, result.archiveId);
      return 'reset';
    } catch (error) {
      return ['session_delete_busy', 'session_reset_in_progress'].includes(error?.message) ? 'busy' : 'failed';
    } finally {
      if (barrier) finishSessionAdmissionsReset(barrier);
    }
  }
  return async function handleSessionRoute({ req, res, url } = {}) {
    const viewer=coreApiCaller(req)?.caller?.agentId;
    // Participant summaries belong to their owner's era. Even a privileged
    // agent-bound search must use the scoped reader for shared dialogue.
    const scoped=async()=>viewer && (await conversationStore.eraRanges?.(viewer)) != null;
    const hiddenLane=async(agentId,sessionId)=>['@group-channel','group-channel'].includes(agentId) ||
      isRoomSession({stores:{conversations:conversationStore},agentId,sessionId:sessionId||'default',rootDir:runtimeDataRoot});
    async function guardLane(agentId,sessionId) {
      if (!await scoped() || !await hiddenLane(agentId,sessionId)) return false;
      sendJson(res,403,{ok:false,error:'use_scoped_room_reader'}); return true;
    }
    let owner;
    try {
    if (req.method === 'GET' && (url.pathname.startsWith('/api/archive/') || url.pathname === '/api/references')) owner = requestReadOwner(req, res, { timeoutMs: archiveReadTimeoutMs });
    const readOptions = owner?.options || {};
    if (req.method === 'GET' && url.pathname === '/api/references') {
      res.setHeader?.('Cache-Control', 'private, no-store');
      const tokens = url.searchParams.getAll('reference');
      const ref = tokens.length === 1 && parseReference(tokens[0]);
      if (!['message', 'group', 'forge'].includes(ref?.kind)) {
        sendJson(res, 400, { ok: false, error: 'reference_invalid' }); return true;
      }
      const record = await operatorReference(ref, { viewerAgentId:coreApiCaller(req)?.caller?.agentId, conversations: conversationStore, forge,
        rootDir: await runtimeDataRoot(), resolveAgentRuntime: resolveArchiveAgentRuntime, ...readOptions }).catch(error => {
        if (readOptions.signal?.aborted || error?.code === 'archive_query_timeout') throw error;
        return null;
      });
      sendJson(res, record ? 200 : 404, record ? { ok: true, ...record } : { ok: false, error: 'reference_unavailable' });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/session/context') {
      const sessionId = url.searchParams.get('sessionId') || 'default';
      const agentRuntime = await resolveAgentRuntime(url.searchParams.get('agentId'));
      if (await guardLane(agentRuntime.agentId,sessionId)) return true;
      const runtime = await runtimeConfig(agentRuntime.agentId);
      const limits = activeConversationLimits({ modelConfig: runtime.modelConfig, contextConfig: runtime.contextConfig });
      sendJson(res, 200, { ok: true, context: await inspectSessionContext({ conversationStore, agentId: agentRuntime.agentId, rootDir: projectRoot, dataRoot: agentRuntime.agentWorkspaceRoot, sessionId, limits, contextWindow: runtime.modelConfig?.contextWindow, contextTokens: runtime.modelConfig?.contextTokens }) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/session/context-status') {
      const sessionId = url.searchParams.get('sessionId') || 'default';
      const agentRuntime = await resolveAgentRuntime(url.searchParams.get('agentId'));
      if (await guardLane(agentRuntime.agentId,sessionId)) return true;
      const runtime = await runtimeConfig(agentRuntime.agentId);
      const active = [...activeChatRuns.values()].find((run) => run.agentId === agentRuntime.agentId && run.sessionId === sessionId && !run.controller.signal.aborted) || null;
      const limits = activeConversationLimits({ modelConfig: runtime.modelConfig, contextConfig: runtime.contextConfig });
      sendJson(res, 200, { ok: true, status: await inspectSessionContextStatus({ conversationStore, agentId: agentRuntime.agentId, rootDir: projectRoot, dataRoot: agentRuntime.agentWorkspaceRoot, sessionId, limits, contextConfig: runtime.contextConfig, contextWindow: runtime.modelConfig?.contextWindow, contextTokens: runtime.modelConfig?.contextTokens, liveContext: active?.contextUsage || null }) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/session/search') {
      const query = url.searchParams.get('q') || '';
      const role = url.searchParams.get('role') || 'any';
      const limit = url.searchParams.get('limit') || 50;
      const sourceId = url.searchParams.get('sourceId') || null;
      const since = url.searchParams.get('since') || null;
      const until = url.searchParams.get('until') || null;
      const agentId = url.searchParams.get('agentId');
      const sessionId = url.searchParams.get('sessionId');
      const scope = url.searchParams.get('scope') || (agentId || sessionId || sourceId ? 'session' : 'burrow');
      if (scope === 'session') {
        const agentRuntime = await resolveAgentRuntime(agentId);
        if (await guardLane(agentRuntime.agentId, sessionId)) return true;
        sendJson(res, 200, await searchSessionEvidence({ conversationStore, agentId: agentRuntime.agentId, rootDir: agentRuntime.agentWorkspaceRoot, sessionId: sessionId || 'default', query, role, sourceId, since, until, limit }));
        return true;
      }
      const runtime = await runtimeConfig();
      const agents = (await agentsStore().list({ includeDisabled: false })).map((agent) => {
        const context = agentRuntimeContext({ runtimeState: runtime.runtimeState, agent });
        return { agentId: agent.id, agentName: agent.name, rootDir: context.agentWorkspaceRoot, dataRoot: context.agentDataRoot };
      });
      sendJson(res, 200, await searchBurrowSessionEvidence({ conversationStore, agents, excludeSession: await scoped() ? hiddenLane : null, query, role, since, until, limit, includeArchived: url.searchParams.get('archived') !== 'false' }));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/context') {
      const sessionId = url.searchParams.get('sessionId') || 'default';
      const agentRuntime = await resolveAgentRuntime(url.searchParams.get('agentId'));
      if (await guardLane(agentRuntime.agentId,sessionId)) return true;
      const runtime = await runtimeConfig(agentRuntime.agentId);
      const limits = activeConversationLimits({ modelConfig: runtime.modelConfig, contextConfig: runtime.contextConfig });
      sendJson(res, 200, { ok: true, context: await inspectSessionContext({ conversationStore, agentId: agentRuntime.agentId, rootDir: projectRoot, dataRoot: agentRuntime.agentWorkspaceRoot, sessionId, limits, contextWindow: runtime.modelConfig?.contextWindow, contextTokens: runtime.modelConfig?.contextTokens }) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/archive/calendar') {
      sendJson(res, 200, await archiveCalendar({ ...readOptions, kind: url.searchParams.get('kind'), month: url.searchParams.get('month'), timezone: url.searchParams.get('timezone'), agentId: url.searchParams.get('agentId') }));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/archive/workflow-events') {
      sendJson(res, 200, await archiveWorkflowEvents({ ...readOptions, agentId: url.searchParams.get('agentId'), date: url.searchParams.get('date'), timezone: url.searchParams.get('timezone'), query: url.searchParams.get('q') || '', limit: url.searchParams.get('limit') || 100, cursor: url.searchParams.get('cursor') }));
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/archive/workflow-events/')) {
      let parts;
      try { parts = url.pathname.slice('/api/archive/workflow-events/'.length).split('/').map(decodeURIComponent); }
      catch { sendJson(res, 400, { ok: false, error: 'archive_workflow_event_target_invalid' }); return true; }
      const [agentId, eventId] = parts;
      if (!agentId || !eventId || parts.length !== 2) { sendJson(res, 400, { ok: false, error: 'archive_workflow_event_target_invalid' }); return true; }
      return resultResponse(res, await archiveWorkflowEventDetail({ ...readOptions, agentId, eventId }));
    }
    if (req.method === 'GET' && url.pathname === '/api/archive/dreams/groups') {
      sendJson(res, 200, await archiveDreamGroups({ ...readOptions, agentId: url.searchParams.get('agentId'), date: url.searchParams.get('date'), timezone: url.searchParams.get('timezone'), query: url.searchParams.get('q') || '', limit: url.searchParams.get('limit') || 200, cursor: url.searchParams.get('cursor') }));
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/archive/dreams/groups/') && url.pathname.slice('/api/archive/dreams/groups/'.length).split('/').length !== 1) {
      const parts = url.pathname.slice('/api/archive/dreams/groups/'.length).split('/').map(decodeURIComponent);
      const [agentId, day] = parts;
      if (!agentId || !day || parts.length !== 2) { sendJson(res, 400, { ok: false, error: 'archive_dream_target_required' }); return true; }
      const result = await archiveDreamGroupDetail({ ...readOptions, agentId, day, timezone: url.searchParams.get('timezone') });
      sendJson(res, result.ok ? 200 : (result.status || 500), result);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/archive/dreams') {
      sendJson(res, 200, await archiveDreams({ ...readOptions, agentId: url.searchParams.get('agentId'), date: url.searchParams.get('date'), timezone: url.searchParams.get('timezone'), phase: url.searchParams.get('phase'), limit: url.searchParams.get('limit') || 200, cursor: url.searchParams.get('cursor') }));
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/archive/dreams/')) {
      const parts = url.pathname.slice('/api/archive/dreams/'.length).split('/').map(decodeURIComponent);
      const [agentId, entryId] = parts;
      if (!agentId || !entryId) { sendJson(res, 400, { ok: false, error: 'archive_dream_target_required' }); return true; }
      const result = await archiveDreamDetail(agentId, entryId, readOptions);
      sendJson(res, result.ok ? 200 : (result.status || 500), result);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/archive/continuity/cards') {
      sendJson(res, 200, await archiveContinuityCards({ ...readOptions, agentId: url.searchParams.get('agentId'), scope: url.searchParams.get('scope'), limit: url.searchParams.get('limit') || 200, cursor: url.searchParams.get('cursor') }));
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/archive/continuity/cards/')) {
      const parts = url.pathname.slice('/api/archive/continuity/cards/'.length).split('/').map(decodeURIComponent);
      const [agentId, cardId] = parts;
      if (!agentId || !cardId) { sendJson(res, 400, { ok: false, error: 'archive_continuity_card_target_required' }); return true; }
      const result = await archiveContinuityCardDetail({ ...readOptions, agentId, cardId, limit: url.searchParams.get('limit') || 200, cursor: url.searchParams.get('cursor') });
      sendJson(res, result.ok ? 200 : (result.status || 500), result);
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/archive/runs') {
      const agentId = url.searchParams.get('agentId');
      const agentRuntime = agentId ? await resolveArchiveAgentRuntime(agentId, readOptions) : null;
      const result = await archiveRuns({ ...readOptions, agentRuntime, sessionId: url.searchParams.get('sessionId'), query: url.searchParams.get('q') || '', limit: url.searchParams.get('limit') || 100, cursor: url.searchParams.get('cursor') });
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/archive/runs/')) {
      const runId = decodeURIComponent(url.pathname.slice('/api/archive/runs/'.length));
      if (!runId) { sendJson(res, 400, { ok: false, error: 'archive_run_target_required' }); return true; }
      const agentId = url.searchParams.get('agentId');
      const agentRuntime = agentId ? await resolveArchiveAgentRuntime(agentId, readOptions) : null;
      const sessionId = url.searchParams.get('sessionId');
      const cursor = url.searchParams.get('cursor');
      if (cursor !== null && (!cursor || !agentId || !sessionId || ['cursor', 'agentId', 'sessionId'].some(key => url.searchParams.getAll(key).length !== 1))) {
        throw new Error('archive_cursor_invalid');
      }
      const run = await archiveRunDetail({ ...readOptions, agentRuntime, runId, sessionId, ...(cursor ? { cursor } : {}) });
      if (run && await guardLane(run.agentId||agentId,run.sessionId||sessionId)) return true;
      sendJson(res, run ? 200 : 404, run ? { ok: true, run } : { ok: false, error: 'archive_run_not_found' });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/archive/sessions') {
      sendJson(res, 200, { ok: true, ...(await archiveSessions({ ...readOptions, includeArchived: url.searchParams.get('archived') !== 'false', query: url.searchParams.get('q') || '', agentId: url.searchParams.get('agentId'), date: url.searchParams.get('date'), timezone: url.searchParams.get('timezone'), limit: url.searchParams.get('limit') || 200, cursor: url.searchParams.get('cursor') })) });
      return true;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/archive/sessions/')) {
      let parts;
      try { parts = url.pathname.slice('/api/archive/sessions/'.length).split('/').map(decodeURIComponent); }
      catch { parts = []; }
      const [agentId, sessionId] = parts;
      if (!agentId || !sessionId || parts.length !== 2) { sendJson(res, 400, { ok: false, error: 'archive_session_target_required' }); return true; }
      if (await guardLane(agentId,sessionId)) return true;
      const detail = await archiveSessionDetail(agentId, sessionId, { ...readOptions, limit: url.searchParams.get('limit') ?? 100, before: url.searchParams.get('before'), from: url.searchParams.get('from'), to: url.searchParams.get('to') });
      sendJson(res, detail ? 200 : 404, detail ? { ok: true, ...detail } : { ok: false, error: 'not_found' });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/sessions') {
      const body = await readJsonBody(req);
      const runtime = await resolveAgentRuntime(body.agentId);
      sendJson(res, 200, await conversationStore.createEmpty({ agentId: runtime.agentId, sessionId: body.sessionId, operationId: body.operationId }));
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      const agentId = url.searchParams.get('agentId');
      const options = { includeArchived: url.searchParams.get('archived') === 'true', query: url.searchParams.get('q') || '', updatedSince: url.searchParams.get('updatedSince'), limit: url.searchParams.get('limit') };
      const ids = url.searchParams.getAll('sessionId');
      if (ids.length) options.sessionIds = ids;
      const inventory = url.searchParams.get('summaryOnly') === 'true';
      const fields = inventory ? inventoryFields : sessionListFields;
      const summarize = session => sessionListSummary(session, fields);
      if (inventory && !options.query) options.omitCounts = true;
      // Free-text search still needs the complete record, including continuity.
      if (!options.query) options.summaryFields = { top: fields, nested: nestedListFields };
      if (agentId) {
        const agent = await resolveAgentRuntime(agentId);
        const sessions = await listSessions({ rootDir: agent.agentWorkspaceRoot, agentId: agent.agentId, ...options });
        assertModAgentAvailable(agent.agent);
        sendJson(res, 200, { ok: true, sessions: sessions.map(summarize) });
        return true;
      }
      const agents = (await agentsStore().list({ includeDisabled: false })).filter(hasActiveAgentOwner);
      const batches = await Promise.all(agents.map(async agent => {
        const owner = activeModAgentProvider(agent);
        if (agent.modAgent && !owner) return null;
        try {
          const runtime = await resolveAgentRuntime(agent.id);
          const rows = await listSessions({ rootDir: runtime.agentWorkspaceRoot, agentId: runtime.agentId, ...options });
          return { agent, owner, rows };
        } catch (error) {
          if (owner && (error.code === 'mod_agent_unavailable' || activeModAgentProvider(agent) !== owner)) return null;
          throw error;
        }
      }));
      // A different read may still be pending when this provider retires.
      const sessions = batches.flatMap(batch =>
        batch && (!batch.owner || activeModAgentProvider(batch.agent) === batch.owner) ? batch.rows : []
      ).sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''))).slice(0, options.limit == null ? undefined : Number(options.limit));
      sendJson(res, 200, { ok: true, sessions: sessions.map(summarize) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/sessions/reset-defaults') {
      const body = await readJsonBody(req);
      if (typeof body?.operationId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(body.operationId)) {
        return resultResponse(res, { ok: false, status: 400, error: 'operation_id_required' });
      }
      const results = [];
      // Don't reset a run that finishes while an earlier archive is being written.
      const busyAtStart = new Set();
      for (const run of activeChatRuns.values()) {
        if (run.sessionId === 'default') busyAtStart.add(run.agentId);
      }
      // Hold only one agent's admission barriers at a time.
      for (const agent of (await agentsStore().list({ includeDisabled: false })).filter(hasActiveAgentOwner)) {
        const status = busyAtStart.has(agent.id) ? 'busy' : await resetDefault(agent.id, body.operationId);
        results.push({ agentId: agent.id, status });
      }
      return resultResponse(res, { ok: true, results });
    }
    if (url.pathname.startsWith('/api/sessions/')) {
      const parts = url.pathname.slice('/api/sessions/'.length).split('/').map(decodeURIComponent);
      const sessionId = parts[0]; const action = parts[1] || null; const agentId = url.searchParams.get('agentId');
      const agentRuntime = await resolveAgentRuntime(agentId);
      const resolvedAgentId = agentRuntime.agentId;
      if (await guardLane(resolvedAgentId,sessionId)) return true;
      const rootDir = await runtimeSessionRoot(sessionId, resolvedAgentId);
      if (req.method === 'GET' && action === 'authority' && parts[2] === 'latest') { sendJson(res, 200, { ok: true, ...(await latestAuthorityExplanationForSession({ conversationStore, agentId: resolvedAgentId, rootDir, sessionId })) }); return true; }
      if (req.method === 'GET' && action === 'authority' && !parts[2]) { sendJson(res, 200, { ok: true, ...(await listAuthorityExplanationsForSession({ conversationStore, agentId: resolvedAgentId, rootDir, sessionId, limit: url.searchParams.get('limit') || 20 })) }); return true; }
      if (req.method === 'GET' && action === 'export' && !parts[2]) {
        const exported = await (url.searchParams.get('format') === 'raw' ? conversationStore.exportRawEvidence({ agentId: resolvedAgentId, sessionId }) : conversationStore.exportTranscript({ agentId: resolvedAgentId, sessionId }));
        sendJson(res, exported ? 200 : 404, exported ? { ok: true, ...exported } : { ok: false, error: 'not_found' });
        return true;
      }
      if (req.method === 'GET' && !action) { const session = await sessionDetail(sessionId, { rootDir, agentId: resolvedAgentId, limit: url.searchParams.get('limit') ?? undefined, before: url.searchParams.get('before') }); sendJson(res, session ? 200 : 404, session ? { ok: true, session } : { ok: false, error: 'not_found' }); return true; }
      if (req.method === 'DELETE' && !action && parts.length === 1) {
        if (agentRuntime.agent?.modAgent) return resultResponse(res, { ok: false, status: 409, error: 'session_delete_unsupported' });
        const body = await readJsonBody(req);
        let barrier;
        try {
          barrier = await beginSessionAdmissionsReset?.({ agentId: resolvedAgentId, sessionId, idleOnly: true });
          if ([...(activeChatRuns?.values() || [])].some(run => run.agentId === resolvedAgentId && run.sessionId === sessionId)) {
            return resultResponse(res, { ok: false, status: 409, error: 'session_delete_busy' });
          }
          const result = await conversationStore.replaceDeletedSession({ agentId: resolvedAgentId, sessionId, expectedSessionUuid: body?.expectedSessionUuid });
          if (result.ok) clearDeletedHead?.(resolvedAgentId, sessionId);
          return resultResponse(res, result);
        } catch (error) {
          if (error.message !== 'session_delete_busy') throw error;
          return resultResponse(res, { ok: false, status: 409, error: 'session_delete_busy' });
        } finally {
          if (barrier) finishSessionAdmissionsReset?.(barrier);
        }
      }
      if (req.method === 'POST' && action === 'reset') {
        const body = readJsonBody ? await readJsonBody(req) : {};
        const operationId = typeof body?.operationId === 'string' && body.operationId.trim() ? body.operationId.trim() : null;
        const target = { agentId: resolvedAgentId, sessionId };
        const resetBarrier = await beginSessionAdmissionsReset?.(target);
        try {
          await checkpoint(target);
          const superseded = await supersedeSessionRuns?.({ ...target, reason: 'superseded by session reset' }) || [];
          const result = await conversationStore.reset({ ...target, operationId });
          sendJson(res, 200, { ...result, ...(superseded.length ? { supersededRuns: superseded } : {}) });
          summarize(target, result.archiveId);
          return true;
        } finally { finishSessionAdmissionsReset?.(resetBarrier); }
      }
      if (req.method === 'POST' && action === 'rename') { const body = await readJsonBody(req); sendJson(res, 200, await conversationStore.rename({ agentId: resolvedAgentId, sessionId, targetSessionId: body.targetSessionId })); return true; }
      if (req.method === 'POST' && action === 'archive') { const body = await readJsonBody(req); const result = await conversationStore.archive({ agentId: resolvedAgentId, sessionId, archived: body.archived !== false }); if (result.archived) await archiveSummaryForSession?.({agentId:resolvedAgentId,rootDir,sessionId,expectedSessionUuid:result.sessionUuid}); sendJson(res, 200, result); return true; }
      if (req.method === 'POST' && action === 'unarchive') { sendJson(res, 200, await conversationStore.archive({ agentId: resolvedAgentId, sessionId, archived: false })); return true; }
      if (req.method === 'POST' && action === 'fork') { const body = await readJsonBody(req); sendJson(res, 200, await conversationStore.fork({ agentId: resolvedAgentId, sourceSessionId: sessionId, targetSessionId: body.targetSessionId || `${sessionId}-fork` })); return true; }
    }
    if (req.method === 'GET' && url.pathname === '/api/session/continuity-scope') { sendJson(res, 200, await sessionContinuityScope(Object.fromEntries(url.searchParams))); return true; }
    if (req.method === 'PUT' && url.pathname === '/api/session/continuity-scope') return resultResponse(res, await setSessionContinuityScope(await readJsonBody(req)));
    if (req.method === 'DELETE' && url.pathname === '/api/session/continuity-scope') { sendJson(res, 200, await clearSessionContinuityScope(Object.fromEntries(url.searchParams))); return true; }
    if (req.method === 'GET' && url.pathname === '/api/session/handoff') { sendJson(res, 200, await sessionReadHandoff(Object.fromEntries(url.searchParams))); return true; }
    if (req.method === 'POST' && url.pathname === '/api/session/handoff') { sendJson(res, 200, await sessionWriteHandoff(await readJsonBody(req))); return true; }
    if (req.method === 'POST' && url.pathname === '/api/session/handoff-candidate') { sendJson(res, 200, await sessionWriteHandoffCandidate(await readJsonBody(req))); return true; }
    return false;
    } catch (error) {
      owner?.cancel(error);
      if (owner?.disconnected || res.destroyed || res.writableEnded) return true;
      if (error?.message === 'archive_query_timeout' || owner?.options.signal.reason?.message === 'archive_query_timeout') {
        sendJson(res, 504, { ok: false, error: 'archive_query_timeout' }); return true;
      }
      if (['session_target_exists', 'fork_target_exists', 'rename_target_exists'].includes(error?.message)) { sendJson(res, 409, { ok: false, error: error.message }); return true; }
      if (error?.message === 'archive_proof_response_too_large') { sendJson(res, 413, { ok:false, error:error.message }); return true; }
      if (error?.message === 'archive_group_history_unavailable') { sendJson(res, 409, { ok: false, error: error.message }); return true; }
      if (!['archive_group_channel_target_invalid', 'archive_workflow_event_target_invalid', 'archive_cursor_invalid', 'archive_date_invalid', 'archive_month_invalid', 'archive_kind_invalid', 'archive_timezone_invalid', 'archive_limit_invalid'].includes(error?.message)) throw error;
      sendJson(res, 400, { ok: false, error: error.message });
      return true;
    } finally { owner?.dispose(); }
  };
}

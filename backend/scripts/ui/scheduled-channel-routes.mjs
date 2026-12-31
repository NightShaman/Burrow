import { coreApiCaller } from '../../src/core-api-dispatch.mjs';
import { globalSummary } from '../../src/global-scheduled-prompt.mjs';
import { readPersistent } from '../../src/persistent-turn.mjs';
import { listGroupChannelActivity, renameGroupChannel, resetGroupChannel, subscribeGroupChannelChanges, addGroupChannelParticipants, readGroupChannel, withGroupChannelAdmission, deleteGroupChannel } from '../../src/group-channel-store.mjs';
export function createScheduledChannelRoutes({ readJsonBody, sendJson, validateBoundaryBody, withScheduledJobs, scheduler, listGroupChannels, createGroupChannel, readGroupChannelTurns, groupChannelRuns, startGroupChannelMessage, cancelGroupChannelRun, runtimeDataRoot, conversationStore, groupChatService } = {}) {
  return async function handleScheduledChannelRoute({ req, res, url } = {}) {
    if (req.method === 'GET' && url.pathname === '/api/scheduled-jobs') {
      const jobs = await withScheduledJobs(store => store.listJobs({
        agentId: url.searchParams.get('agentId'),
        enabled: url.searchParams.has('enabled') ? url.searchParams.get('enabled') === 'true' : null,
      }));
      const service = scheduler();
      const global = url.searchParams.get('scope') === 'global';
      const visible = jobs.filter(job => (job.jobKind === 'global_prompt') === global && service.ownerAvailable(job));
      sendJson(res, 200, { ok: true, jobs: visible, activeRuns: service.activeRuns({ global }) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/scheduled-jobs') { const body = validateBoundaryBody('scheduled-job-create', await readJsonBody(req)); sendJson(res, 201, await withScheduledJobs(async (store) => ({ ok: true, job: await store.createJob(body) }))); return true; }
    if (url.pathname.startsWith('/api/scheduled-jobs/')) {
      const [jobId, action, runId, command] = url.pathname.slice('/api/scheduled-jobs/'.length).split('/').map(decodeURIComponent);
      const service = scheduler();
      const missing = () => { sendJson(res, 404, { ok: false, error: 'scheduled_job_not_found' }); return true; };
      const job = await withScheduledJobs(store => store.getJob(jobId));
      const visible = () => job && service.ownerAvailable(job);
      if (!visible()) return missing();
      const scope = { ownerModId: job.ownerModId, ownerAvailable: service.ownerAvailable };
      if (req.method === 'GET' && !action) {
        sendJson(res, 200, { ok: true, job }); return true;
      }
      if (!action && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const patch = req.method === 'PATCH';
        const body = patch ? await readJsonBody(req) : null;
        if (!visible()) return missing();
        if (patch && job.ownerModId != null) {
          sendJson(res, 403, { ok: false, error: 'scheduled_job_mod_managed' });
          return true;
        }
        const result = await withScheduledJobs(store => patch ? store.updateJob(jobId, body, scope) : store.deleteJob(jobId, scope));
        if (!result || !visible()) return missing();
        sendJson(res, 200, { ok: true, job: result }); return true;
      }
      if (req.method === 'GET' && action === 'runs') {
        const runs = await withScheduledJobs(store => store.listRuns(jobId, { limit: url.searchParams.get('limit') }));
        if (!visible()) return missing();
        // Missed, skipped and newly claimed occurrences may not have participants.
        if (job.jobKind === 'global_prompt') {
          for (const run of runs) {
            const summary = run.result?.scheduledTerminal?.result ?? run.result;
            run.result = Array.isArray(summary?.agents) ? summary : globalSummary([]);
          }
        }
        sendJson(res, 200, { ok: true, runs }); return true;
      }
      if (req.method === 'POST' && action === 'trigger') {
        const result = await service.trigger(jobId, { ownerModId: job.ownerModId });
        if (!visible() || ['scheduled_job_owner_inactive', 'scheduled_job_not_found'].includes(result.error)) return missing();
        sendJson(res, 202, result); return true;
      }
      if (req.method === 'POST' && action === 'runs' && command === 'cancel') {
        const body = await readJsonBody(req);
        if (!visible()) return missing();
        const matches = service.activeRuns().some(run => run.jobId === jobId && run.runId === runId);
        if (!matches || !service.cancel(runId, body.reason)) {
          sendJson(res, 404, { ok: false, error: 'scheduled_job_run_not_active' }); return true;
        }
        sendJson(res, 200, { ok: true, runId, status: 'cancelling' }); return true;
      }
    }
    if (url.pathname === '/api/group-channels') {
      if (req.method === 'GET') {
        const list = url.searchParams.get('view') === 'activity' ? listGroupChannelActivity : listGroupChannels;
        sendJson(res, 200, { ok: true, channels: await list({ rootDir: await runtimeDataRoot() }) });
        return true;
      }
      if (req.method === 'POST') { const body = await readJsonBody(req); const channel = await createGroupChannel({ rootDir: await runtimeDataRoot(), name: validateBoundaryBody('group-create', body).name, participantAgentIds: body.participantAgentIds }); sendJson(res, 201, { ok: true, channel }); return true; }
    }
    if (url.pathname.startsWith('/api/group-channels/')) {
      const parts = url.pathname.slice('/api/group-channels/'.length).split('/').map(decodeURIComponent); const channelId = parts[0]; const action = parts[1] || null; const rootDir = await runtimeDataRoot();
      if (req.method === 'PATCH' && parts.length === 1) {
        const body = await readJsonBody(req);
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        if (!name || name.includes('\0') || !name.isWellFormed() || Object.keys(body).length !== 1) {
          sendJson(res, 400, { ok: false, error: 'group_channel_name_invalid' }); return true;
        }
        try {
          const channel = await renameGroupChannel({ rootDir, channelId, name });
          sendJson(res, channel ? 200 : 404, channel ? { ok: true, channel } : { ok: false, error: 'group_channel_not_found' });
        } catch (error) {
          if (error.message !== 'group_channel_id_invalid') throw error;
          sendJson(res, 400, { ok: false, error: error.message });
        }
        return true;
      }
      if (req.method === 'POST' && action === 'participants') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.participantAgentIds) || !body.participantAgentIds.length || body.participantAgentIds.some(id => typeof id !== 'string' || !id.trim())) {
          sendJson(res, 400, { ok: false, error: 'group_participants_required' }); return true;
        }
        const channel = await withGroupChannelAdmission({ rootDir, channelId }, async () => {
          if (!await readGroupChannel({ rootDir, id: channelId })) return null;
          const participantAgentIds = await Promise.all(body.participantAgentIds.map(async id => (await groupChatService.participant(id)).agentId));
          return addGroupChannelParticipants({ rootDir, channelId, participantAgentIds });
        });
        sendJson(res, channel ? 200 : 404, channel ? { ok: true, channel } : { ok: false, error: 'group_channel_not_found' }); return true;
      }
      if (req.method === 'GET' && action === 'events') {
        if (!await readGroupChannel({ rootDir, id: channelId })) { sendJson(res, 404, { ok: false, error: 'group_channel_not_found' }); return true; }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        // Invalidate snapshots on actual changes; coalesce streaming bursts.
        let closed = false, pending = null;
        const cleanup = () => {
          if (closed) return;
          closed = true;
          unsubscribe();
          clearTimeout(pending);
          clearInterval(heartbeat);
          res.off('close', cleanup);
          res.off('error', cleanup);
        };
        const write = frame => {
          if (closed) return;
          if (res.destroyed || res.writableEnded || res.writableNeedDrain) { cleanup(); res.end(); return; }
          try { res.write(frame); } catch { cleanup(); }
        };
        const notify = () => write(`event: change\ndata: ${JSON.stringify({ channelId })}\n\n`);
        const unsubscribe = subscribeGroupChannelChanges({ rootDir, channelId }, () => {
          if (closed || pending) return;
          pending = setTimeout(() => { pending = null; notify(); }, 50);
          pending.unref?.();
        });
        const heartbeat = setInterval(() => write(': heartbeat\n\n'), 15000);
        heartbeat.unref?.();
        res.on('close', cleanup);
        res.on('error', cleanup);
        notify(); // Initial catchup, including changes during channel lookup.
        return true;
      }
      if (req.method === 'DELETE' && parts.length === 1) {
        try {
          const deleted = await deleteGroupChannel({ rootDir, conversationStore, channelId, groupChannelRuns });
          sendJson(res, deleted ? 200 : 404, deleted ? { ok: true, id: channelId } : { ok: false, error: 'group_channel_not_found' });
        } catch (error) {
          if (error.message !== 'group_channel_id_invalid') throw error;
          sendJson(res, 400, { ok: false, error: error.message });
        }
        return true;
      }
      try {
        const resetting = req.method === 'POST' && action === 'reset' && parts.length === 2;
        if (resetting) {
          const { expectedGeneration } = await readJsonBody(req);
          await resetGroupChannel({ rootDir, channelId, expectedGeneration, groupChannelRuns });
        }
        if (resetting || (req.method === 'GET' && !action)) { const viewerAgentId = coreApiCaller(req)?.caller?.agentId; const detail = await readGroupChannelTurns({ rootDir, conversationStore, channelId, viewerAgentId, includeDisplayActivity: !viewerAgentId, limit: 500, before: resetting ? null : url.searchParams.get('before') }); if (!detail) { sendJson(res, 404, { ok: false, error: 'group_channel_not_found' }); return true; } const runs = viewerAgentId ? [] : [...groupChannelRuns.values()].filter((run) => run.channelId === channelId).map(run => ({ channelId, agentId: run.agentId, runId: run.runId, sessionId: run.sessionId, startedAt: run.startedAt, phase: run.phase, persistent: readPersistent({ agentId: run.agentId, sessionId: run.sessionId, runId: run.runId }), cancelled: run.controller.signal.aborted || run.cancelled, reason: run.reason, answerText: run.answerText || '', activity: run.activity || [], progress: run.progress || [] })); sendJson(res, 200, { ok: true, ...detail, runs }); return true; }
        if (req.method === 'POST' && action === 'messages') { sendJson(res, 202, await startGroupChannelMessage(channelId, validateBoundaryBody('group-message', await readJsonBody(req)))); return true; }
      } catch (error) {
        if (error.statusCode !== 409 || error.message !== 'group_session_changed') throw error;
        sendJson(res, 409, { ok: false, error: 'group_session_changed' });
        return true;
      }
      if (req.method === 'POST' && action === 'runs' && parts[3] === 'cancel') { sendJson(res, 200, await cancelGroupChannelRun(channelId, parts[2], await readJsonBody(req))); return true; }
    }
    return false;
  };
}

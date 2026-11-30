import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { normalizeWaitTarget, waitText, waitId, lockWaitIdentity } from './task-workflow-wait.mjs';
import { buildSessionEntry } from './session-entry.mjs';
import { boundedRedactedValue } from './redaction.mjs';
import { readGitHubWorkflowAttempt, sameWorkflowTarget } from './github-workflow-attempt.mjs';
import { workflowFollowThroughToolActivity, followThroughSubagentsFromProgress } from './workflow-follow-through-progress.mjs';

function recovery(r) {
  if (r.mod_return_id) return null;
  const iso = v => v == null ? null : new Date(v).toISOString();
  return { diagnostic: r.github_poll_diagnostic || null, lastCheckedAt: iso(r.github_checked_at), lastVerifiedAt: iso(r.github_verified_at),
    nextRetryAt: r.status === 'waiting' ? iso(r.github_poll_due_at) : null,
    unresolvedSince: iso(r.github_unresolved_since),
    elapsedMs: Math.max(0, new Date(r.finished_at || Date.now()) - new Date(r.registered_at)) };
}
function row(r, includeProgress = false) {
  if (!r) return null;
  return { id:r.id, agentId:r.agent_id, sessionId:r.session_id, conversationId:r.conversation_id, resetIdentity:r.reset_identity,
    repository:r.repository, workflow:r.workflow, runId:r.run_id, runAttempt:r.run_attempt, headSha:r.head_sha, checkpoint:r.checkpoint,
    recovery: recovery(r), source:r.source, status:r.status, completion:r.completion, result:r.result, error:r.error,
    modReturnId:r.mod_return_id, ...(includeProgress ? { activityProgress:r.activity_progress } : {}),
    executionSessionId:r.execution_session_id, executionRunId:r.execution_run_id,
    registeredAt:r.registered_at, matchedAt:r.matched_at, claimedAt:r.claimed_at, finishedAt:r.finished_at };
}

/** Durable board-free waits for exact GitHub workflows or passive mod receipts. Public API: register(target, owner), getOwned({id,agentId}),
 * subscribe(fn)/publish(), claim(), finish(id,{status,result,error}), reconcile(). Checkpoints must
 * contain no credentials. claim is one-shot: claimed rows are never replayed after restart. */
export class PostgresWorkflowFollowThroughStore {
  constructor({ pool, maxAnswerChars = 12000, fetchAttempt } = {}) {
    if (!pool?.query || !pool?.connect) throw new Error('workflow_follow_through_postgres_pool_required');
    this.pool=pool; this.listeners=new Set(); this.maxAnswerChars=maxAnswerChars; this.fetchAttempt=fetchAttempt;
  }
  subscribe(fn) { if (typeof fn!=='function') throw new Error('workflow_follow_through_invalid_subscriber'); this.listeners.add(fn); return () => this.listeners.delete(fn); }
  publish() { for (const fn of this.listeners) { try { fn(); } catch {} } }
  boundAnswer(answer) {
    return answer.replaceAll('\u0000', '').slice(0, this.maxAnswerChars).replace(/[\uD800-\uDBFF]$/, '').toWellFormed();
  }
  async signedCompletion(db, target) {
    const { rows } = await db.query('SELECT completion FROM github_completion_inbox WHERE repository=$1 AND run_id=$2 AND run_attempt=$3', [target.repository, target.runId, target.runAttempt]);
    const completion = rows[0]?.completion;
    return sameWorkflowTarget(target, completion) ? completion : null;
  }
  async lookup(target, signal, { recovery = false } = {}) {
    // Provider cooldown is request state, not wait-admission state. Commit it
    // independently so a rejected registration cannot roll back retry limits.
    // One Core read credential (or anonymous quota) serves this entire feature;
    // conservatively share its gate across all endpoints, without storing tokens.
    return withPostgresTransaction(this.pool, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['workflow-follow-through-github-provider']);
      signal?.throwIfAborted();
      if (await this.signedCompletion(db, target)) return { signed: true };
      const deferred = (await db.query(`SELECT diagnostic,due_at FROM (
        SELECT diagnostic,due_at FROM workflow_follow_through_github_cooldown WHERE singleton
        UNION ALL
        SELECT github_poll_diagnostic,GREATEST(github_poll_due_at,CASE WHEN $4 THEN github_poll_due_at ELSE COALESCE(github_poll_lease_until,github_poll_due_at) END)
          FROM workflow_follow_through_waits WHERE status='waiting' AND repository=$1 AND run_id=$2 AND run_attempt=$3
        ) schedules WHERE due_at>clock_timestamp() ORDER BY due_at DESC LIMIT 1`,
        [target.repository,target.runId,target.runAttempt,recovery])).rows[0];
      // Validation fields (workflow/SHA) do not change the HTTP endpoint.
      if (deferred) return { deferred: true, dueAt: deferred.due_at, diagnostic: deferred.diagnostic };
      const outcome = await readGitHubWorkflowAttempt(target, { fetchAttempt: this.fetchAttempt, signal });
      const limited = outcome.diagnostic === 'github_api_http_403' || outcome.diagnostic === 'github_api_http_429';
      const prior = (await db.query('SELECT consecutive_limits FROM workflow_follow_through_github_cooldown WHERE singleton')).rows[0];
      const consecutive = limited ? Math.min(7, Number(prior?.consecutive_limits || 0) + 1) : 0;
      const delay = Math.max(outcome.retryAfterMs || 0, limited ? Math.min(900_000, 60_000 * 2 ** (consecutive - 1)) : 0);
      const saved = (await db.query(`INSERT INTO workflow_follow_through_github_cooldown(singleton,due_at,diagnostic,consecutive_limits)
        VALUES(true,clock_timestamp()+($1::bigint * interval '1 millisecond'),$2,$3)
        ON CONFLICT(singleton) DO UPDATE SET due_at=EXCLUDED.due_at,diagnostic=EXCLUDED.diagnostic,consecutive_limits=EXCLUDED.consecutive_limits
        RETURNING due_at`, [delay,outcome.diagnostic || null,consecutive])).rows[0];
      return { ...outcome, ...(delay > 0 ? { retryAfterMs: delay, dueAt: saved.due_at } : {}) };
    });
  }
  async register(input={}, owner={}, options={}) {
    const target=normalizeWaitTarget(input);
    const checkpoint=waitText(input.checkpoint,'checkpoint',20000);
    const agentId=waitText(owner.agentId,'agentId'), sessionId=waitText(owner.sessionId,'sessionId'), conversationId=waitText(owner.conversationId,'conversationId'), resetIdentity=waitText(owner.resetIdentity,'resetIdentity');
    const originRunId=waitText(owner.runId,'originRunId'), executionRunId=owner.executionRunId==null?null:waitText(owner.executionRunId,'executionRunId'), executionSessionId=owner.executionSessionId==null?null:waitText(owner.executionSessionId,'executionSessionId');
    const source={agentId,sessionId,conversationId,resetIdentity,runId:originRunId,...(executionSessionId?{executionSessionId}:{}),...(executionRunId?{executionRunId}:{}),...(owner.handoffId?{handoffId:waitId(owner.handoffId)}: {})};
    const lookup = await this.lookup(target, options.signal);
    const id=await withPostgresTransaction(this.pool,async c=>{
      await lockWaitIdentity(c,target.repository,target.runId,target.runAttempt);
      options.signal?.throwIfAborted();
      if (owner.handoffId) {
        const { rows: ancestor } = await c.query(`WITH RECURSIVE chain AS (
          SELECT * FROM workflow_follow_through_waits WHERE id=$1 AND agent_id=$2
          UNION ALL SELECT w.* FROM workflow_follow_through_waits w JOIN chain x ON w.id::text=x.source->>'handoffId' WHERE w.agent_id=$2
        ) SELECT id FROM chain WHERE repository=$3 AND workflow=$4 AND run_id=$5 AND run_attempt=$6 AND head_sha=$7 LIMIT 1`,
        [waitId(owner.handoffId),agentId,target.repository,target.workflow,target.runId,target.runAttempt,target.headSha]);
        if (ancestor.length) throw new Error('workflow_follow_through_cycle');
      }
      const prior=(await c.query(`SELECT * FROM workflow_follow_through_waits WHERE agent_id=$1 AND session_id=$2 AND conversation_id=$3 AND reset_identity=$4 AND source=$5::jsonb AND repository=$6 AND workflow=$7 AND run_id=$8 AND run_attempt=$9 AND head_sha=$10`,[agentId,sessionId,conversationId,resetIdentity,JSON.stringify(source),target.repository,target.workflow,target.runId,target.runAttempt,target.headSha])).rows[0];
      // Re-read under the ingestion lock. A signed delivery can land during
      // the API request or readiness check and takes precedence at admission.
      const signed = await this.signedCompletion(c, target);
      const completion = signed || lookup.completion;
      if (prior) {
        if (prior.checkpoint !== checkpoint) throw new Error('workflow_follow_through_registration_conflict');
        if (prior.status !== 'waiting') return prior.id;
      }
      // Receiver readiness is local configuration, not evidence of a repository
      // webhook. Require an exact API read or verified signed completion.
      if (!completion && (!prior || !prior.github_verified_at) && (lookup.diagnostic || lookup.deferred || lookup.signed)) throw new Error(lookup.diagnostic || 'github_api_access_unverified');
      const id = prior?.id ?? randomUUID();
      if (!prior) await c.query(`INSERT INTO workflow_follow_through_waits(id,agent_id,session_id,conversation_id,reset_identity,repository,workflow,run_id,run_attempt,head_sha,checkpoint,source,activity_progress)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb)`,[id,agentId,sessionId,conversationId,resetIdentity,target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,checkpoint,JSON.stringify(source),JSON.stringify(owner.activityProgress || [])]);
      // Admission has already made an exact-attempt request. Preserve any
      // provider retry instruction before publishing the wake, including on
      // idempotent registration. Do not shorten an existing target's delay or
      // clear an in-flight recovery lease.
      if (!completion && lookup.deferred) await c.query(`UPDATE workflow_follow_through_waits
        SET github_poll_due_at=GREATEST(github_poll_due_at,$6::timestamptz),github_poll_diagnostic=$7,github_unresolved_since=CASE WHEN $7::text IS NULL THEN github_unresolved_since ELSE COALESCE(github_unresolved_since,clock_timestamp()) END
        WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
        [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,lookup.dueAt,lookup.diagnostic || null]);
      if (!completion && lookup.retryAfterMs > 0) await c.query(`UPDATE workflow_follow_through_waits
        SET github_poll_due_at=GREATEST(github_poll_due_at,$6::timestamptz),
          github_poll_diagnostic=$7,github_unresolved_since=CASE WHEN $7::text IS NULL THEN github_unresolved_since ELSE COALESCE(github_unresolved_since,clock_timestamp()) END
        WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
        [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,lookup.dueAt,lookup.diagnostic || null]);
      if (!lookup.deferred && !lookup.signed) await c.query(`UPDATE workflow_follow_through_waits
        SET github_checked_at=clock_timestamp(),github_verified_at=CASE WHEN $2::text IS NULL THEN clock_timestamp() ELSE github_verified_at END,github_poll_diagnostic=$2,
          github_unresolved_since=CASE WHEN $2::text IS NULL THEN NULL ELSE COALESCE(github_unresolved_since,clock_timestamp()) END
        WHERE id=$1 AND status='waiting'`, [id,lookup.diagnostic || null]);
      if (completion) await matchWorkflowFollowThrough(c, completion);
      return id;
    });
    this.publish();
    return { ...await this.getOwned({id,agentId}), ...(lookup.diagnostic ? { diagnostic: lookup.diagnostic } : {}) };
  }
  async registerModWait({ id, checkpoint }, owner = {}) {
    id=waitId(id); checkpoint=waitText(checkpoint,'checkpoint',20000);
    const agentId=waitText(owner.agentId,'agentId'), sessionId=waitText(owner.sessionId,'sessionId'), conversationId=waitText(owner.conversationId,'conversationId'), resetIdentity=waitText(owner.resetIdentity,'resetIdentity');
    const originRunId=waitText(owner.runId,'originRunId'), executionRunId=owner.executionRunId==null?null:waitText(owner.executionRunId,'executionRunId'), executionSessionId=owner.executionSessionId==null?null:waitText(owner.executionSessionId,'executionSessionId');
    const source={agentId,sessionId,conversationId,resetIdentity,runId:originRunId,...(executionSessionId?{executionSessionId}:{}),...(executionRunId?{executionRunId}:{}),...(owner.handoffId?{handoffId:waitId(owner.handoffId)}: {})};
    const found=await withPostgresTransaction(this.pool,async c=>{
      const receipt=(await c.query('SELECT * FROM mod_follow_through_returns WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if(!receipt || !receipt.wait_only) throw new Error('workflow_follow_through_mod_receipt_unavailable');
      const expectedSession=executionSessionId||sessionId;
      if(receipt.agent_id!==agentId || receipt.session_id!==expectedSession || receipt.origin_run_id!==(executionRunId||originRunId)) throw new Error('workflow_follow_through_owner_mismatch');
      if(!executionSessionId && (receipt.conversation_id!==conversationId || receipt.reset_identity!==resetIdentity)) throw new Error('workflow_follow_through_owner_mismatch');
      const prior=(await c.query('SELECT * FROM workflow_follow_through_waits WHERE mod_return_id=$1',[id])).rows[0];
      if(prior) { if(prior.checkpoint!==checkpoint || prior.agent_id!==agentId || prior.session_id!==sessionId || !isDeepStrictEqual(prior.source,source)) throw new Error('workflow_follow_through_registration_conflict'); return prior.id; }
      const waitIdValue=randomUUID();
      await c.query(`INSERT INTO workflow_follow_through_waits(id,agent_id,session_id,conversation_id,reset_identity,repository,workflow,run_id,run_attempt,head_sha,checkpoint,source,mod_return_id,activity_progress)
        VALUES($1,$2,$3,$4,$5,NULL,NULL,NULL,NULL,NULL,$6,$7::jsonb,$8,$9::jsonb)`,[waitIdValue,agentId,sessionId,conversationId,resetIdentity,checkpoint,JSON.stringify(source),id,JSON.stringify(owner.activityProgress || [])]);
      if(receipt.state==='ready') {
        const completion={modId:receipt.owner_mod_id,receiptId:receipt.id,result:receipt.result};
        await c.query(`UPDATE workflow_follow_through_waits SET status='matched',completion=$2::jsonb,matched_at=now() WHERE id=$1 AND status='waiting'`,[waitIdValue,JSON.stringify(completion)]);
      }
      return waitIdValue;
    });
    this.publish(); return this.getOwned({id:found,agentId});
  }
  async getOwned({id,agentId}={}) {
    id=waitId(id); agentId=waitText(agentId,'agentId');
    return row((await this.pool.query('SELECT * FROM workflow_follow_through_waits WHERE id=$1 AND agent_id=$2',[id,agentId])).rows[0]);
  }
  async cancelOwned({ id, agentId } = {}) {
    id=waitId(id); agentId=waitText(agentId,'agentId');
    const updated=await this.pool.query(`UPDATE workflow_follow_through_waits SET status='failed',
      error='workflow_follow_through_cancelled',result=jsonb_build_object('ok',false,'cancelled',true),finished_at=clock_timestamp()
      WHERE id=$1 AND agent_id=$2 AND status IN ('waiting','matched') RETURNING *`,[id,agentId]);
    const wait=updated.rows[0] ? row(updated.rows[0]) : await this.getOwned({id,agentId});
    if (wait?.status==='claimed' || wait?.status==='report_ready') throw new Error('workflow_follow_through_already_running');
    if (updated.rowCount) this.publish();
    return wait;
  }
  async listActivity({ agentId, sessionId, conversationId, resetIdentity }, liveProgress = () => null) {
    // Walk only the ancestors of active rows in this conversation generation.
    // A successor may be registered before its parent settles; use the deepest
    // active stage instead of publishing a second row or changing the UI key.
    const {rows} = await this.pool.query(`WITH RECURSIVE active AS (
      SELECT id,mod_return_id,source,status,execution_session_id,execution_run_id,activity_progress,registered_at,finished_at,github_poll_diagnostic,github_checked_at,github_verified_at,github_poll_due_at,github_unresolved_since
      FROM workflow_follow_through_waits
      WHERE agent_id=$1 AND session_id=$2 AND conversation_id=$3 AND reset_identity=$4
        AND status IN ('waiting','matched','claimed','report_ready')
    ), ancestry AS (
      SELECT id AS stage_id,id,source->>'handoffId' AS parent,0 AS depth FROM active
      UNION ALL
      SELECT a.stage_id,p.id,p.source->>'handoffId',a.depth+1 FROM ancestry a
      JOIN workflow_follow_through_waits p ON p.id=(a.parent)::uuid AND p.agent_id=$1 AND p.session_id=$2
        AND p.conversation_id=$3 AND p.reset_identity=$4
    ), roots AS (
      SELECT DISTINCT ON (stage_id) stage_id,id AS root_id,depth FROM ancestry ORDER BY stage_id,depth DESC
    ), leaves AS (
      SELECT DISTINCT ON (roots.root_id) roots.root_id,active.* FROM roots JOIN active ON active.id=roots.stage_id
      ORDER BY roots.root_id,roots.depth DESC,active.registered_at DESC,active.id DESC
    )
    SELECT leaves.*,m.owner_mod_id FROM leaves LEFT JOIN mod_follow_through_returns m ON m.id=leaves.mod_return_id
    ORDER BY leaves.registered_at,leaves.id`, [agentId,sessionId,conversationId,resetIdentity]);
    return Promise.all(rows.map(async r => ({ id: r.root_id, agentId, sessionId, originRunId: r.source.runId,
      executionSessionId: r.execution_session_id, executionRunId: r.execution_run_id,
      executionScopes: await this.executionScopes({ id: r.id, agentId, sessionId, conversationId, resetIdentity }),
      stageId: r.id, cancelRunId: ['waiting','matched'].includes(r.status) ? r.id : null, recovery: recovery(r), kind: r.mod_return_id ? 'mod' : 'github', ...(r.owner_mod_id ? { modId: r.owner_mod_id } : {}),
      status: ['waiting','matched'].includes(r.status) ? 'waiting' : 'running',
      progress: liveProgress(r.id) || r.activity_progress,
    })));
  }
  // Internal lineage join shared by the activity projection and final receipt.
  // Origin-generation predicates apply to every ancestor, not just the leaf.
  async executionScopes({ id, agentId, sessionId, conversationId, resetIdentity }) {
    const { rows } = await this.pool.query(`WITH RECURSIVE chain AS (
      SELECT id,source,execution_session_id,execution_run_id FROM workflow_follow_through_waits
        WHERE id=$1 AND agent_id=$2 AND session_id=$3 AND conversation_id=$4 AND reset_identity=$5
      UNION
      SELECT p.id,p.source,p.execution_session_id,p.execution_run_id FROM workflow_follow_through_waits p
        JOIN chain c ON p.id::text=c.source->>'handoffId'
        WHERE p.agent_id=$2 AND p.session_id=$3 AND p.conversation_id=$4 AND p.reset_identity=$5
    ) SELECT execution_session_id AS "sessionId",execution_run_id AS "runId" FROM chain
      WHERE execution_session_id IS NOT NULL AND execution_run_id IS NOT NULL`, [id,agentId,sessionId,conversationId,resetIdentity]);
    return rows;
  }
  async claim() {
    return withPostgresTransaction(this.pool,async c=>{
      const r=(await c.query(`SELECT w.* FROM workflow_follow_through_waits w WHERE w.status='matched'
        AND (w.mod_return_id IS NULL OR NOT EXISTS (SELECT 1 FROM continuity_state s WHERE s.agent_id=w.agent_id
          AND s.session_id=COALESCE(w.source->>'executionSessionId',w.session_id) AND s.head_state IN ('running','finalizing')))
        ORDER BY w.matched_at,w.id FOR UPDATE OF w SKIP LOCKED LIMIT 1`)).rows[0];
      if(!r) return null;
      const session=`workflow-follow-through-${r.id}`, run=`workflow-follow-through-${r.id}`;
      return row((await c.query(`UPDATE workflow_follow_through_waits SET status='claimed',claimed_at=now(),execution_session_id=$2,execution_run_id=$3 WHERE id=$1 AND status='matched' RETURNING *`,[r.id,session,run])).rows[0], true);
    });
  }
  async finish(id, outcome = {}) { return this.settle(id, outcome); }
  async settle(id,{status,result=null,error=null,activityProgress=null}={}) {
    id=waitId(id); if(!['report_ready','continued','failed','fenced'].includes(status)) throw new Error('workflow_follow_through_invalid_outcome');
    if(status==='report_ready') {
      const answer=result?.answerText;
      if(typeof answer!=='string'||!answer.trim()||answer.length>this.maxAnswerChars||/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\u0000/.test(answer)) throw new Error('workflow_follow_through_answer_invalid');
      try { if(Buffer.byteLength(JSON.stringify(result),'utf8')>this.maxAnswerChars*4+4000) throw new Error(); } catch { throw new Error('workflow_follow_through_result_invalid'); }
    }
    if(error!=null) error=waitText(error,'error',4000);
    return withPostgresTransaction(this.pool,async c=>{
      const current=(await c.query('SELECT * FROM workflow_follow_through_waits WHERE id=$1 FOR UPDATE',[id])).rows[0];
      if (!current) throw new Error('workflow_follow_through_claim_not_active');
      if (current.status !== 'claimed') return row(current); // Terminal acknowledgment replay, not another run.
      if (status === 'report_ready') {
        const next = (await c.query(`SELECT id FROM workflow_follow_through_waits WHERE agent_id=$1 AND source->>'handoffId'=$2 ORDER BY registered_at,id`,[current.agent_id,id])).rows;
        if (next.length) { status='continued'; result={ nextWaitIds: next.map(x=>x.id) }; error=null; }
      }
      return row((await c.query(`UPDATE workflow_follow_through_waits SET status=$2,result=$3::jsonb,error=$4,finished_at=CASE WHEN $2='report_ready' THEN NULL ELSE now() END,activity_progress=COALESCE($5::jsonb,activity_progress) WHERE id=$1 RETURNING *`,[id,status,result==null?null:JSON.stringify(result),error,activityProgress==null?null:JSON.stringify(activityProgress)])).rows[0]);
    });
  }
  async flushDeliveries({ conversations, limit=16 }={}) {
    if (!conversations?.appendLocked) throw new Error('workflow_follow_through_conversation_authority_required');
    if (!Number.isInteger(limit) || limit<1 || limit>100) throw new Error('workflow_follow_through_invalid_limit');
    const done=[];
    for (let i=0;i<limit;i++) {
      const outcome=await withPostgresTransaction(this.pool,async c=>{
        const selected=(await c.query(`SELECT w.* FROM workflow_follow_through_waits w WHERE w.status='report_ready' AND NOT (w.id = ANY($1::uuid[]))
          AND NOT EXISTS (SELECT 1 FROM continuity_state s WHERE s.agent_id=w.agent_id AND s.session_id=w.session_id AND s.head_state IN ('running','finalizing'))
          ORDER BY w.registered_at,w.id FOR UPDATE OF w SKIP LOCKED LIMIT 1`,[done.map(x=>x.id)])).rows[0];
        if(!selected) return null;
        const conv=(await c.query(`SELECT metadata,created_at,updated_at FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2 FOR UPDATE`,[selected.agent_id,selected.session_id])).rows[0];
        if(!conv) { await c.query(`UPDATE workflow_follow_through_waits SET status='fenced',error='origin_conversation_missing',finished_at=now() WHERE id=$1`,[selected.id]); return {id:selected.id,status:'fenced'}; }
        const metadata=conv.metadata||{};
        const resetIdentity=`${Number(metadata.resetGeneration||0)}:${new Date(conv.created_at).toISOString()}`;
        const conversationId=String(metadata.conversationId||selected.session_id);
        if(metadata.archived||metadata.deleted||conversationId!==selected.conversation_id||resetIdentity!==selected.reset_identity) {
          await c.query(`UPDATE workflow_follow_through_waits SET status='fenced',error='origin_conversation_identity_changed',finished_at=now() WHERE id=$1`,[selected.id]); return {id:selected.id,status:'fenced'};
        }
        const durable=(await c.query('SELECT head_state,head FROM continuity_state WHERE agent_id=$1 AND session_id=$2',[selected.agent_id,selected.session_id])).rows[0];
        const head=durable?.head || metadata.continuityHead || null;
        if(['running','finalizing'].includes(durable?.head_state||head?.state)) return {id:selected.id,status:'pending'};
        const answer=selected.result?.answerText;
        if(typeof answer!=='string'||!answer.trim()||answer.length>this.maxAnswerChars||/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\u0000/.test(answer)) {
          await c.query(`UPDATE workflow_follow_through_waits SET status='fenced',error='workflow_follow_through_answer_invalid',finished_at=now() WHERE id=$1`,[selected.id]); return {id:selected.id,status:'fenced'};
        }
        // The existing chat revalidation cursor is millisecond-resolution.
        // Publish a strictly newer revision even when two writes share a tick.
        const now=new Date(Math.max(Date.now(), new Date(conv.updated_at).getTime()+1)).toISOString();
        const runId = `${selected.execution_run_id}-report`;
        const toolActivity = workflowFollowThroughToolActivity(selected.activity_progress, runId);
        const entry=buildSessionEntry({sessionId:selected.session_id,type:'message',role:'assistant',content:answer,runId,clock:()=>now,metadata:{source:'workflow-follow-through',workflowFollowThrough:{waitId:selected.id,originRunId:selected.source?.runId,completion:selected.mod_return_id ? { modId:selected.completion?.modId,receiptId:selected.mod_return_id } : selected.completion,isolatedExecutionSessionId:selected.execution_session_id,isolatedExecutionRunId:selected.execution_run_id}}});
        const subagents = followThroughSubagentsFromProgress(selected.activity_progress);
        if (subagents.length) entry.metadata.workflowFollowThrough.subagents = subagents;
        // The progress projection holds up to 60 items. Redact it separately
        // so the generic metadata array limit cannot insert a non-item marker.
        if (toolActivity) entry.metadata.toolActivity = boundedRedactedValue(toolActivity, { maxItems: toolActivity.items.length });
        await conversations.appendLocked(c,{agentId:selected.agent_id,sid:selected.session_id,entry,idempotencyKey:`workflow-follow-through:${selected.id}`,now});
        await c.query(`UPDATE workflow_follow_through_waits SET status='delivered',finished_at=$2 WHERE id=$1 AND status='report_ready'`,[selected.id,now]);
        return {id:selected.id,status:'delivered'};
      });
      if(!outcome) break;
      done.push(outcome);
    }
    return {processed:done.length,results:done};
  }
  async reconcileWaitingGitHub(signal, { limit = 8 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw new Error('workflow_follow_through_invalid_poll_limit');
    // Expire only continuously unresolved access, including provider cooldowns.
    // Healthy queued/in-progress runs have no wall-clock completion deadline.
    const expired = await this.pool.query(`UPDATE workflow_follow_through_waits SET status='report_ready',
      error='github_recovery_unresolved', result=jsonb_build_object('ok',false,'answerText',
        'Background workflow wait failed: exact GitHub API access has remained unresolved for 24 hours (' || COALESCE(github_poll_diagnostic,'unknown') || '). The requested outcome has not been verified.'),
      execution_run_id=COALESCE(execution_run_id,'workflow-follow-through-' || id::text)
      WHERE status='waiting' AND mod_return_id IS NULL AND github_unresolved_since<=clock_timestamp()-interval '24 hours' RETURNING id`);
    if (expired.rowCount) this.publish();
    // Claim a bounded number of exact targets durably. A lease recovers after
    // process loss; moving due_at before the request prevents multiple cores
    // from hammering the same target while the request is in flight.
    const claimed = await withPostgresTransaction(this.pool, async c => {
      const { rows } = await c.query(`SELECT repository,workflow,run_id AS "runId",run_attempt AS "runAttempt",head_sha AS "headSha"
        FROM workflow_follow_through_waits WHERE status='waiting' AND mod_return_id IS NULL
          AND github_poll_due_at<=now() AND (github_poll_lease_until IS NULL OR github_poll_lease_until<now())
        GROUP BY repository,workflow,run_id,run_attempt,head_sha ORDER BY min(github_poll_due_at),repository,workflow,run_id,run_attempt LIMIT $1`, [limit]);
      const claimed = [];
      for (const target of rows) {
        // Each request is bounded to four seconds. Lease the whole serial batch
        // plus twenty seconds of database/cleanup margin so no target is stolen
        // while an earlier lookup is still running.
        const updated = await c.query(`UPDATE workflow_follow_through_waits SET github_poll_lease_until=now()+($6::int * interval '1 second')
          WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5
            AND github_poll_due_at<=now() AND (github_poll_lease_until IS NULL OR github_poll_lease_until<now()) RETURNING id`,
          [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,limit * 4 + 20]);
        if (updated.rowCount) claimed.push(target);
      }
      return claimed;
    });
    for (const target of claimed) {
      if (signal?.aborted) break;
      const outcome = await this.lookup(target, signal, { recovery: true });
      const matched = await withPostgresTransaction(this.pool, async c => {
        signal?.throwIfAborted();
        await lockWaitIdentity(c, target.repository, target.runId, target.runAttempt);
        const signed = await this.signedCompletion(c, target);
        if (signed || outcome.completion) {
          if (outcome.completion) await c.query(`UPDATE workflow_follow_through_waits SET github_checked_at=clock_timestamp(),github_verified_at=clock_timestamp(),github_poll_diagnostic=NULL,github_unresolved_since=NULL
            WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
            [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha]);
          return matchWorkflowFollowThrough(c, signed || outcome.completion);
        }
        if (outcome.deferred) {
          await c.query(`UPDATE workflow_follow_through_waits SET github_poll_lease_until=NULL,github_poll_due_at=GREATEST(github_poll_due_at,$6::timestamptz),github_poll_diagnostic=$7,github_unresolved_since=CASE WHEN $7::text IS NULL THEN github_unresolved_since ELSE COALESCE(github_unresolved_since,clock_timestamp()) END
            WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
            [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,outcome.dueAt,outcome.diagnostic || null]);
          return [];
        }
        const attempts = Number((await c.query(`SELECT max(github_poll_attempts) AS n FROM workflow_follow_through_waits
          WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
          [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha])).rows[0]?.n || 0) + 1;
        const rateLimited = outcome.diagnostic === 'github_api_http_403' || outcome.diagnostic === 'github_api_http_429';
        const backoff = !outcome.diagnostic ? 15_000 : Math.min(15 * 60_000, (rateLimited ? 60_000 : 15_000) * (2 ** Math.min(attempts - 1, 6)));
        await c.query(`UPDATE workflow_follow_through_waits SET github_poll_attempts=CASE WHEN $7::text IS NULL THEN 0 ELSE $6 END,github_poll_diagnostic=$7,
          github_checked_at=clock_timestamp(),github_verified_at=CASE WHEN $7::text IS NULL THEN clock_timestamp() ELSE github_verified_at END,github_unresolved_since=CASE WHEN $7::text IS NULL THEN NULL ELSE COALESCE(github_unresolved_since,clock_timestamp()) END,
          github_poll_due_at=GREATEST(github_poll_due_at,clock_timestamp()+($8::bigint * interval '1 millisecond'),$9::timestamptz),github_poll_lease_until=NULL
          WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
          [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,attempts,outcome.diagnostic || null,backoff,outcome.dueAt || null]);
        return [];
      });
      if (matched.length) this.publish();
    }
    const next = (await this.pool.query(`SELECT GREATEST(0,EXTRACT(epoch FROM min(LEAST(GREATEST(github_poll_due_at,COALESCE(github_poll_lease_until,github_poll_due_at)),github_unresolved_since+interval '24 hours'))-now())*1000)::numeric AS ms
      FROM workflow_follow_through_waits WHERE status='waiting' AND mod_return_id IS NULL`)).rows[0]?.ms;
    return { checked: claimed.length, nextDelayMs: next == null ? null : Math.max(1000, Number(next)) };
  }
  async reconcile() {
    // The singleton Core producer owns this queue. Never replay an ambiguous
    // claim. A successor checkpoint remains valid even if its parent crashed.
    const claimed=(await this.pool.query("SELECT id FROM workflow_follow_through_waits WHERE status='claimed' ORDER BY claimed_at,id")).rows;
    for (const {id} of claimed) await this.settle(id,{ status:'report_ready', error:'workflow_follow_through_interrupted',
      result:{ok:false,answerText:'Background workflow follow-through was interrupted by a restart. The work may have partially executed; check its recorded run before retrying.'} });
    return { interrupted:claimed.map(r=>r.id) };
  }
}

export async function matchWorkflowFollowThrough(client, completion) {
  const target=normalizeWaitTarget(completion);
  const {rows}=await client.query(`SELECT * FROM workflow_follow_through_waits WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5 FOR UPDATE`,[target.repository,target.workflow,target.runId,target.runAttempt,target.headSha]);
  for(const r of rows) await client.query(`UPDATE workflow_follow_through_waits SET status='matched',completion=$2::jsonb,matched_at=now() WHERE id=$1`,[r.id,JSON.stringify(completion)]);
  return rows.map(r=>r.id);
}

import { PostgresGitHubWorkflowRecovery } from './postgres-github-workflow-recovery.mjs';
import { TaskBoardAuditStore } from './task-board-audit-store.mjs';
import { randomUUID } from 'node:crypto';
import { withPostgresTransaction } from './postgres-foundation.mjs';
import { normalizeWaitTarget, waitId, waitTaskId, waitText, waitRow, lockWaitIdentity, matchTaskWaits } from './task-workflow-wait.mjs';

export class PostgresTaskWorkflowWaitStore extends PostgresGitHubWorkflowRecovery {
  constructor({ pool, fetchAttempt } = {}) {
    if (!pool?.query || !pool?.connect) throw new Error('task_workflow_wait_postgres_pool_required');
    super({ pool, fetchAttempt, taskWait: true });
    this.pool = pool;
    this.audit = new TaskBoardAuditStore({pool});
  }
  publish() { try { Promise.resolve(this.wake?.()).catch(() => {}); } catch {} }
  matchGitHubCompletion(c, completion) { return matchTaskWaits(c, completion); }
  async get(id) { return waitRow((await this.pool.query('SELECT * FROM task_workflow_waits WHERE id=$1', [waitId(id)])).rows[0]); }
  async listForTask(taskId, { limit = 50, cursor = null } = {}) {
    taskId = waitTaskId(taskId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('task_workflow_wait_invalid_limit');
    if (cursor !== null) {
      waitId(cursor);
      if (!(await this.pool.query('SELECT id FROM task_workflow_waits WHERE id=$1 AND task_id=$2',[cursor,taskId])).rows.length) throw new Error('task_workflow_wait_invalid_cursor');
    }
    const { rows } = await this.pool.query(`SELECT * FROM task_workflow_waits WHERE task_id=$1 AND ($2::uuid IS NULL OR (registered_at,id)<(SELECT registered_at,id FROM task_workflow_waits WHERE id=$2 AND task_id=$1)) ORDER BY registered_at DESC,id DESC LIMIT $3`, [taskId,cursor,limit+1]);
    return { waits: rows.slice(0,limit).map(waitRow), hasMore: rows.length>limit, nextCursor: rows.length>limit ? rows[limit-1].id : null };
  }
  async register(input = {}, source = {}) {
    const target = normalizeWaitTarget(input), taskId = waitTaskId(input.taskId);
    const checkpoint = waitText(input.checkpoint, 'checkpoint', 20000);
    source = { agentId: waitText(source.agentId, 'agentId'), sessionId: waitText(source.sessionId ?? 'default', 'sessionId'), runId: waitText(source.runId, 'sourceRunId') };
    if (source.sessionId !== 'default') throw new Error('task_workflow_wait_default_session_required');
    const lookup = await this.lookup(target);
    return withPostgresTransaction(this.pool, async c => {
      await lockWaitIdentity(c,target.repository,target.runId,target.runAttempt);
      const task = (await c.query('SELECT * FROM task_board_tasks WHERE id=$1 FOR UPDATE',[taskId])).rows[0];
      if (!task) throw new Error('task_not_found');
      const prior = (await c.query(`SELECT * FROM task_workflow_waits WHERE task_id=$1 AND source->>'runId'=$2 AND source->>'agentId'=$3 AND source->>'sessionId'=$4`,[taskId,source.runId,source.agentId,source.sessionId])).rows[0];
      if (prior) {
        if (prior.repository!==target.repository || prior.workflow!==target.workflow || prior.run_id!==target.runId || prior.run_attempt!==target.runAttempt || prior.head_sha!==target.headSha || prior.checkpoint!==checkpoint) throw new Error('task_workflow_wait_registration_conflict');
        if (prior.status !== 'waiting') return waitRow(prior);
      }
      if (!['todo','in_progress'].includes(task.status) || task.assigned_agent_id!==source.agentId) throw new Error('task_workflow_wait_task_ineligible');
      const execution = task.execution_json;
      if (['running','queued'].includes(execution?.status) && (execution.runId!==source.runId || execution.agentId!==source.agentId || execution.sessionId!==source.sessionId)) throw new Error('task_workflow_wait_source_not_owner');
      if ((await c.query(`SELECT id FROM task_workflow_waits WHERE task_id=$1 AND status IN ('waiting','matched') AND ($2::uuid IS NULL OR id<>$2)`,[taskId,prior?.id || null])).rows.length) throw new Error('task_workflow_wait_active_conflict');
      const signed = await this.signedCompletion(c, target);
      const completion = signed || lookup.completion;
      if (!completion && !prior?.github_verified_at && (lookup.diagnostic || lookup.deferred || lookup.signed)) throw new Error(lookup.diagnostic || 'github_api_access_unverified');
      const id = prior?.id || randomUUID();
      if (!prior) {
        await c.query(`INSERT INTO task_workflow_waits(id,task_id,agent_id,session_id,repository,workflow,run_id,run_attempt,head_sha,checkpoint,source) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,[id,taskId,source.agentId,source.sessionId,target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,checkpoint,JSON.stringify(source)]);
        await this.audit.append(c,taskId,'workflow_wait_registered',{actor:{type:'agent',id:source.agentId},sessionId:source.sessionId,runId:source.runId,details:{workflowWaitId:id,...target,checkpoint}});
      }
      // Preserve provider/endpoint deadlines on idempotent registration too.
      if (!completion && lookup.dueAt) await c.query(`UPDATE task_workflow_waits SET
        github_poll_due_at=GREATEST(github_poll_due_at,$2::timestamptz),github_poll_diagnostic=$3,
        github_unresolved_since=CASE WHEN $3::text IS NULL THEN github_unresolved_since ELSE COALESCE(github_unresolved_since,clock_timestamp()) END
        WHERE id=$1 AND status='waiting'`,[id,lookup.dueAt,lookup.diagnostic || null]);
      if (!lookup.signed && !lookup.deferred) await c.query(`UPDATE task_workflow_waits SET github_checked_at=clock_timestamp(),
        github_verified_at=CASE WHEN $2::text IS NULL THEN clock_timestamp() ELSE github_verified_at END,github_poll_diagnostic=$2,
        github_unresolved_since=CASE WHEN $2::text IS NULL THEN NULL ELSE COALESCE(github_unresolved_since,clock_timestamp()) END,
        github_poll_due_at=GREATEST(github_poll_due_at,clock_timestamp()+interval '15 seconds')
        WHERE id=$1 AND status='waiting'`,[id,lookup.diagnostic || null]);
      if (completion) await matchTaskWaits(c,completion);
      return waitRow((await c.query('SELECT * FROM task_workflow_waits WHERE id=$1',[id])).rows[0]);
    });
  }
}

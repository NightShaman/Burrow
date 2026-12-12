import { withPostgresTransaction } from './postgres-foundation.mjs';
import { lockWaitIdentity } from './task-workflow-wait.mjs';
import { readGitHubWorkflowAttempt, sameWorkflowTarget } from './github-workflow-attempt.mjs';

// Both exact-wait surfaces share provider admission, validation and durable
// recovery. Table names are selected here, never supplied by callers.
export class PostgresGitHubWorkflowRecovery {
  constructor({ pool, fetchAttempt, taskWait = false }) {
    this.pool = pool;
    this.fetchAttempt = fetchAttempt;
    this.githubWaitTable = taskWait ? 'task_workflow_waits' : 'workflow_follow_through_waits';
    this.githubWaitFilter = taskWait ? '' : 'AND mod_return_id IS NULL AND decision_id IS NULL';
  }
  async signedCompletion(db, target) {
    const { rows } = await db.query(`SELECT completion FROM github_completion_inbox WHERE repository=$1 AND run_id=$2 AND run_attempt=$3`, [target.repository, target.runId, target.runAttempt]);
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
        SELECT github_poll_diagnostic,GREATEST(CASE WHEN $4 OR github_poll_diagnostic IS NOT NULL THEN github_poll_due_at END,CASE WHEN NOT $4 THEN github_poll_lease_until END)
          FROM workflow_follow_through_waits WHERE status='waiting' AND repository=$1 AND run_id=$2 AND run_attempt=$3
        UNION ALL
        SELECT github_poll_diagnostic,GREATEST(CASE WHEN $4 OR github_poll_diagnostic IS NOT NULL THEN github_poll_due_at END,CASE WHEN NOT $4 THEN github_poll_lease_until END)
          FROM task_workflow_waits WHERE status='waiting' AND repository=$1 AND run_id=$2 AND run_attempt=$3
        ) schedules WHERE due_at>clock_timestamp() ORDER BY due_at DESC LIMIT 1`,
        [target.repository,target.runId,target.runAttempt,recovery])).rows[0];
      // Validation fields (workflow/SHA) do not change the HTTP endpoint.
      // A healthy polling cadence is not a provider restriction on an unrelated
      // source. New registrations still make their own serialized exact read;
      // error retry deadlines and active recovery leases remain binding.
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
  async reconcileWaitingGitHub(signal, { limit = 8 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 32) throw new Error('workflow_follow_through_invalid_poll_limit');
    // Expire only continuously unresolved access, including provider cooldowns.
    // Healthy queued/in-progress runs have no wall-clock completion deadline.
    const expired = this.githubWaitTable === 'task_workflow_waits'
      ? await this.pool.query(`UPDATE task_workflow_waits SET status='skipped',reason_code='github_recovery_unresolved',
          reason='Exact GitHub API access has remained unresolved for 24 hours (' || COALESCE(github_poll_diagnostic,'unknown') || '). The requested outcome has not been verified.',finished_at=clock_timestamp()
          WHERE status='waiting' AND github_unresolved_since<=clock_timestamp()-interval '24 hours' RETURNING id`)
      : await this.pool.query(`UPDATE workflow_follow_through_waits SET status='report_ready',
          error='github_recovery_unresolved', result=jsonb_build_object('ok',false,'answerText',
            'Background workflow wait failed: exact GitHub API access has remained unresolved for 24 hours (' || COALESCE(github_poll_diagnostic,'unknown') || '). The requested outcome has not been verified.'),
          execution_run_id=COALESCE(execution_run_id,'workflow-follow-through-' || id::text)
          WHERE status='waiting' AND mod_return_id IS NULL AND decision_id IS NULL AND github_unresolved_since<=clock_timestamp()-interval '24 hours' RETURNING id`);
    if (expired.rowCount) this.publish();
    // Claim a bounded number of exact targets durably. A lease recovers after
    // process loss and prevents multiple producers from reading the same target
    // while its request is in flight.
    const claimed = await withPostgresTransaction(this.pool, async c => {
      const { rows } = await c.query(`SELECT repository,workflow,run_id AS "runId",run_attempt AS "runAttempt",head_sha AS "headSha"
        FROM ${this.githubWaitTable} WHERE status='waiting' ${this.githubWaitFilter}
          AND github_poll_due_at<=now() AND (github_poll_lease_until IS NULL OR github_poll_lease_until<now())
        GROUP BY repository,workflow,run_id,run_attempt,head_sha ORDER BY min(github_poll_due_at),repository,workflow,run_id,run_attempt LIMIT $1`, [limit]);
      const claimed = [];
      for (const target of rows) {
        // Each request is bounded to four seconds. Lease the whole serial batch
        // plus twenty seconds of database/cleanup margin so no target is stolen
        // while an earlier lookup is still running.
        const updated = await c.query(`UPDATE ${this.githubWaitTable} SET github_poll_lease_until=now()+($6::int * interval '1 second')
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
          if (outcome.completion) await c.query(`UPDATE ${this.githubWaitTable} SET github_checked_at=clock_timestamp(),github_verified_at=clock_timestamp(),github_poll_diagnostic=NULL,github_unresolved_since=NULL
            WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
            [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha]);
          return this.matchGitHubCompletion(c, signed || outcome.completion);
        }
        if (outcome.deferred) {
          await c.query(`UPDATE ${this.githubWaitTable} SET github_poll_lease_until=NULL,github_poll_due_at=GREATEST(github_poll_due_at,$6::timestamptz),github_poll_diagnostic=$7,github_unresolved_since=CASE WHEN $7::text IS NULL THEN github_unresolved_since ELSE COALESCE(github_unresolved_since,clock_timestamp()) END
            WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
            [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,outcome.dueAt,outcome.diagnostic || null]);
          return [];
        }
        const attempts = Number((await c.query(`SELECT max(github_poll_attempts) AS n FROM ${this.githubWaitTable}
          WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
          [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha])).rows[0]?.n || 0) + 1;
        const rateLimited = outcome.diagnostic === 'github_api_http_403' || outcome.diagnostic === 'github_api_http_429';
        const backoff = !outcome.diagnostic ? 15_000 : Math.min(15 * 60_000, (rateLimited ? 60_000 : 15_000) * (2 ** Math.min(attempts - 1, 6)));
        await c.query(`UPDATE ${this.githubWaitTable} SET github_poll_attempts=CASE WHEN $7::text IS NULL THEN 0 ELSE $6 END,github_poll_diagnostic=$7,
          github_checked_at=clock_timestamp(),github_verified_at=CASE WHEN $7::text IS NULL THEN clock_timestamp() ELSE github_verified_at END,github_unresolved_since=CASE WHEN $7::text IS NULL THEN NULL ELSE COALESCE(github_unresolved_since,clock_timestamp()) END,
          github_poll_due_at=GREATEST(github_poll_due_at,clock_timestamp()+($8::bigint * interval '1 millisecond'),$9::timestamptz),github_poll_lease_until=NULL
          WHERE status='waiting' AND repository=$1 AND workflow=$2 AND run_id=$3 AND run_attempt=$4 AND head_sha=$5`,
          [target.repository,target.workflow,target.runId,target.runAttempt,target.headSha,attempts,outcome.diagnostic || null,backoff,outcome.dueAt || null]);
        return [];
      });
      if (matched.length) this.publish();
    }
    const next = (await this.pool.query(`SELECT GREATEST(0,EXTRACT(epoch FROM min(LEAST(GREATEST(github_poll_due_at,COALESCE(github_poll_lease_until,github_poll_due_at)),github_unresolved_since+interval '24 hours'))-now())*1000)::numeric AS ms
      FROM ${this.githubWaitTable} WHERE status='waiting' ${this.githubWaitFilter} HAVING count(*) > 0`)).rows[0]?.ms;
    return { checked: claimed.length, nextDelayMs: next == null ? null : Math.max(1000, Number(next)) };
  }
}

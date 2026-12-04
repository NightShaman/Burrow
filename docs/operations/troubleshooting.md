# Troubleshooting



!!! note "Implementation and historical evidence"
    Reviewed against current implementation on **8 November 2026**. Historical commit links and explicitly dated examples remain historical evidence; they do not identify the current development source or certify your installed version. See [source coverage](../project/source-map.md). This is static source reconciliation, not a live application or provider test.

Start with the installed version, exact error, expected deployment shape, and relevant agent/session/run ID. Avoid changing several settings at once or retrying an operation that may still be running.

## First checks

For the native user-service installation:

```sh
"$HOME/.burrow/bin/burrow" service status
"$HOME/.burrow/bin/burrow" service logs -n 200
curl -fsS http://127.0.0.1:42817/health
cat "$HOME/.burrow/app/SOURCE_VERSIONS"
```

For containers, use `docker compose ps` and `docker compose logs --tail=200 burrow`. Inspect JSON `ok` and version, not only the HTTP status. Keep credentials and full environment files out of diagnostic bundles.

## Downloaded installer is not executable

An older public-promotion artifact handoff could strip executable permissions from the source snapshot even when the development `install.sh` was executable. The outer installer checks the downloaded source installer before later installation steps, so running the outer script with `bash` alone does not repair that snapshot.

Check the downloaded tree with `ls -l install.sh` and `test -x install.sh`, and record its release or commit. Current promotion preserves modes inside a tar archive and verifies them after extraction before publication. Obtain a corrected release snapshot and verify its provenance; the source fix does not change previously downloaded files or immutable historical tags. Do not disable the installer's validation to hide a packaging failure. See [release packaging](../development/releases.md#executable-permissions-in-promoted-source).

## Service fails to start

| Evidence | Check |
|---|---|
| PostgreSQL binary missing | PostgreSQL17/pgvector packages or explicit binary paths |
| Managed mode rejects root | Run as the installation owner, not root |
| External target/extension error | Database17, vector installed, TLS/credentials/migration privileges |
| Settings key mismatch/decryption error | Restore matching key and database; do not generate a replacement key |
| `EADDRINUSE` | Another service/foreground process owns the listener |
| Cannot reach user service manager | OS user manager/lingering and correct account |
| Container permission error | Numeric UID/GID can write the intended volume |
| Integration bootstrap failure | npm connectivity, configured integration directory, executable/package state |

The managed database lives below the runtime root and uses a private socket. It is not necessarily the host's default `localhost:5432` PostgreSQL server.

## First-run profile error

The historical `2026.10.10.4` wizard sent five profile kinds and could fail with `agent_profile_documents_complete_set_required`; that backend required six, including `PREFERENCES`. The current UI creates five current kinds and repairs only its known retained five-document submission before retrying. Complete retained submissions, including historical six-kind lost-response retries, remain unchanged. Current Core checks the original fingerprint for completed replay before validation; valid pending complete six-kind input discards the retired document only at the write boundary.

1. Check `GET /api/setup/status` and `GET /api/agents` using your deployment's normal authentication.
2. Reopen the corrected wizard in the same browser and retry the retained operation. It inserts empty `PREFERENCES` into the known legacy five-kind payload, persists the repair before sending, and keeps the operation ID and all other input. Do not clear its retained submission or change a committed operation's payload. A browser-storage failure blocks sending the repair; restore storage access and retry. Profile-validation failures roll back the setup writes, so do not assume there is an agent to repair. A separately created OAuth connection may remain.
3. If an older install already has an agent, preserve its existing profile text. Use **Settings → Agents → Profile documents** when accessible, or the complete five-kind profile replacement API. Never replace existing documents with blank examples. Once the named operator, named agent and repaired profiles are present, finish with `POST /api/setup/complete`, check that setup status is ready, and reload.
4. For a genuinely fresh installation, use the current five-document wizard. The example below targets current Core; an older release may still require its historical six-kind contract. This is not an independently executed setup test.

### Fresh-install API workaround

Only use this example after confirming that the chosen agent ID does not exist and that you intend to set the operator identity. It creates an enabled agent and its default Dream settings; review background schedules before connecting a metered model. Do not run it against an already configured installation.

Create a private `setup.json` file with this shape, replacing the fictional name and profile text. Include all five current documents. `modelSelection` is deliberately omitted so you can configure a model afterward in Settings.

```json
{
  "operationId": "initial-setup-assistant-2026-10-10",
  "operator": { "name": "Your display name", "avatar": "" },
  "agent": { "id": "assistant", "name": "Assistant", "enabled": true },
  "agentIdentity": { "avatar": "" },
  "documents": [
    { "kind": "SOUL", "markdown": "Describe the agent's role here." },
    { "kind": "RULES", "markdown": "" },
    { "kind": "ORIENTATION", "markdown": "" },
    { "kind": "PREFERENCES", "markdown": "" },
    { "kind": "TOOLS", "markdown": "" }
  ]
}
```

Use a new operation ID for a new intended operation. Keep the same ID and unchanged file when retrying after a lost response: the server replays a completed operation, while reusing its ID with different contents returns a conflict. Do not use a new ID simply to bypass an uncertain outcome; inspect the setup state first.

For initial loopback setup with authentication still disabled:

```sh
chmod 600 setup.json
BASE=http://127.0.0.1:42817
curl --fail-with-body -sS -X POST -H 'Content-Type: application/json' \
  --data-binary @setup.json "$BASE/api/setup/operation"
curl --fail-with-body -sS "$BASE/api/setup/status"
```

If authentication is configured, use an authorized client instead. For Basic authentication, add `--user "$BURROW_USERNAME"` and let curl prompt; never disable authentication for this workaround. An OIDC-only deployment needs its authenticated session/client.

Expected result: the operation returns `ok: true` and the intended agent, and setup status reports `configured: true` / `wizardStep: "ready"`. Reload the UI, review the saved profiles and schedules, then follow [model setup](../getting-started/initial-setup.md#configure-a-usable-model). Retain the request privately until an uncertain response is resolved, then remove the temporary copy when no longer needed. Do not put credentials in it.

## Update reports health failure

Both `/health` and `/api/health` now return a small public build-identity response before the authentication gate. A 401 caused solely by Burrow's own UI auth is no longer the expected behavior; a reverse proxy may have its own gate.

Check the service status and logs, then compare the installed `SOURCE_VERSIONS` with the response's version/build identity. A health response alone does not prove the provider, tools, or database-backed workflows work. Do not assume an automatic rollback or repeat updates until you know which app is running. See [upgrade boundaries](upgrades.md#failure-and-rollback-boundaries).

## Upgrade waits on a database migration

A PostgreSQL process title ending in `DO` identifies a SQL block, not how far it has progressed. Runtime startup applies pending migrations before starting the HTTP server, so the UI or health endpoint may be unavailable during this stage. Duration depends on the starting schema, retained data and storage; there is no fixed completion time in this guide.

### Check the process and logs first

1. Record the installed `SOURCE_VERSIONS` and the service's latest logs using the [first checks](#first-checks). Avoid launching another update or server against the same installation.
2. On Linux, inspect the **actual PostgreSQL backend PID** from your process listing:

    ```sh
    PID=12345  # replace with the backend PID you are investigating
    ps -p "$PID" -o pid,etime,time,pcpu,stat,args
    ```

    `ELAPSED` (`etime`) is wall-clock time since that process started; `TIME` is cumulative CPU time. Neither is the current migration's elapsed time. Compare two observations of the same PID rather than treating one CPU value or process title as proof of a hang. [procps ps reference](https://man7.org/linux/man-pages/man1/ps.1.html)

3. Review service logs and, for default managed paths, `$HOME/.burrow/postgres.log`. Use the configured log path if overridden. Do not copy the whole private environment or unreviewed logs into a public issue.

Do **not** use `burrow doctor`, `trace`, or other store-composing CLI readers as a migration progress probe: those paths can themselves enter migration checking and wait for the same migration lock.

### Inspect database waits without starting another migration

The following is for an **already running, native managed** database, as its installation's OS owner. It uses `psql` directly and a read-only session, without composing Burrow application stores. It does not start PostgreSQL or create a database role.

Confirm the actual socket directory first. The default is `$HOME/.burrow/postgres-socket`; an overridden `BURROW_POSTGRES_SOCKET_DIR` or custom install root changes it. Managed mode uses port 5432, database `postgres`, and the installation owner's OS username, with TCP disabled. Do not substitute the host's default `localhost` database.

```sh
(
  PSQL=$(command -v psql || true)
  if [ -z "$PSQL" ] && [ -x /usr/lib/postgresql/17/bin/psql ]; then
    PSQL=/usr/lib/postgresql/17/bin/psql
  fi
  if [ -z "$PSQL" ]; then
    echo 'psql not found: locate the installed PostgreSQL client before continuing.' >&2
    exit 1
  fi
  SOCKET="$HOME/.burrow/postgres-socket"  # use the verified configured directory
  unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGPASSWORD
  PGCONNECT_TIMEOUT=5 \
  PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000' \
  "$PSQL" -X -w -v ON_ERROR_STOP=1 \
    -h "$SOCKET" -p 5432 -U "$(id -un)" -d postgres <<'SQL'
SELECT pid, state,
       clock_timestamp() - query_start AS query_age,
       clock_timestamp() - xact_start AS transaction_age,
       wait_event_type, wait_event,
       pg_blocking_pids(pid) AS blocking_pids
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
ORDER BY query_start;
SQL
)
```

The versioned client path is a common Debian/Ubuntu location, not a universal requirement. If neither client lookup succeeds, stop and locate the existing client in the configured PostgreSQL installation; `command not found` does not establish a database failure. If the connection fails, check owner, socket and lifecycle settings. Do not change authentication or permissions to make this probe work. For external databases or containers, use that deployment's existing authorized database client and connection instead of the native example.

- `blocking_pids` identifies lock blockers; investigate their owners before deciding what to do.
- `active` can still be waiting. A `Lock` wait points to lock contention; `IO` indicates an I/O wait. Empty wait fields do not prove useful progress or imminent completion.
- Query age describes the current active statement; transaction age can include multiple statements. For an inactive backend, query information refers to its last query.
- Repeat as a new invocation for a fresh observation. Generic `DO` blocks have no universal percentage-complete view. Missing activity detail can reflect insufficient monitoring privileges, not an idle server.

[PostgreSQL activity fields](https://www.postgresql.org/docs/17/monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW) · [Blocking PID function](https://www.postgresql.org/docs/17/functions-info.html#FUNCTIONS-INFO-SESSION-TABLE)

Burrow holds a transaction-scoped advisory lock and applies pending migrations in one transaction. Another process may therefore be waiting for the migration owner. The ledger writes commit with that transaction: an unchanged ledger observed from a second connection is not proof that the migration is idle or stuck.

If diagnosis remains inconclusive, preserve the build, PID, elapsed observations, wait/blocker details and sanitized errors for investigation. Do not kill the backend, restart repeatedly, clear the migration ledger, edit checksums or force an older app onto the database as a progress test. Any interruption or recovery needs a deliberate plan and a restorable backup.

## API documentation does not load

The public **2026.10.19** assembly includes `backend/docs/openapi.json`, served at `/api/openapi.json`. If Scalar loads without a schema, inspect the schema request, authentication and installed file/version rather than assuming all public assemblies omit it. The packaged contract is not proof of complete current handler parity; use the [API reference](../reference/api.md).

## Model configuration or provider failure

Check three separate facts: the connection is saved with usable auth, the exact model is enabled, and the intended agent selects it. Discovery failure can leave manual configuration available. Inspect a sanitized provider error and relevant trace before changing model IDs or credentials.

For Claude CLI-backed login, verify the runtime-owned integration executable path rather than copying a developer's global npm path. For context/multimodal problems, inspect the actual provider request and persisted evidence before assuming a UI rendering defect.

## Recovering, exhausted or blocked model requests

Current development reports bounded live recovery rather than silently restarting a whole turn. `recovering` means another physical model attempt is pending; `resumed` means a usable continuation returned. `exhausted` means the retry budget ran out; `blocked` means a safe recovery path was unavailable; `requires_investigation` identifies an internal/unknown failure; `cancelled` respects the stop signal. Inspect `modelFailure` and `modelRecovery` in the terminal receipt and correlate `model_recovery` service events by run ID.

An observed generic `provider_generation_failed` error envelope can receive bounded recovery even with an unfamiliar vendor code, unless structured terminal evidence or nontransient numeric status forbids it. This does not mean every unfamiliar failure is transient, and prose or an unmarked exception is not enough to retry. Keep the original observed provider status/code separate from any later failover blocker. Do not treat a portability block as proof that the original 429/5xx disappeared, or repeatedly resubmit a turn whose tools may already have run. Defaults allow three physical attempts per request and four extra per run, with one/three-second cancellable waits. The source candidate allows service tuning through `BURROW_MODEL_RECOVERY_MAX_ATTEMPTS`, `BURROW_MODEL_RECOVERY_MAX_RETRIES_PER_RUN`, and `BURROW_MODEL_RECOVERY_MAX_WAIT_MS`; explicit existing recovery options take precedence. Defaults remain 3 attempts, 4 extra retries per run and a 30,000 ms maximum wait. Provider cooldown must fit the selected budget; it is never shortened to retry early. Long waits remain cancellable. See the [source-only candidate record](../project/core-limits-source-integration-20261203.md). After a terminal failure, inspect completed effects and persisted history before deliberately continuing. [Recovery boundaries](../architecture/runtime.md#bounded-live-model-recovery) explain unsupported cases and billing uncertainty.

For service failures, start with the [structured console logs](observability.md#service-and-container-logs). OIDC diagnostics identify stages such as discovery, callback state, token exchange, JWKS, validation and authorization without publishing tokens/claims. A repeat summary is not an exact count of independent incidents, and a quiet console does not prove every request succeeded.

## Chat appears stuck or disconnected

A closed browser can leave a detached server-side run. Inspect active runs for the correct agent/session; use `/stop` or explicit cancellation. A successful cancel request is not proof that every external side effect was undone. If a child is still running, inspect that child's status and evidence.

For NDJSON clients, parse terminal payloads. HTTP200 and `run.completed` do not imply `response.ok=true`. A model recovery event is nonterminal; replace provisional text when `modelCall` changes rather than appending it to the failed attempt.

During compaction, current source resolves only the summary’s covered original IDs using indexed live/archive lookup instead of enumerating retained history for each ID. Stop reaches PostgreSQL checkout/query cancellation as well as the planner. It can remain **cancelling** while the owned query rolls back and drains; do not start overlapping write-capable work to bypass that ownership. Reset fences late writes, but neither Stop nor compaction deletes historical originals. Capture sanitized IDs, timing and terminal receipts if the drain does not complete.

## A cached-token count is low or absent

There is no operator control to force a cache hit or warm a session. The provider decides whether a request is reused. Switching models/providers or changing the earlier prompt can affect reuse; one short request is not a useful cache test. Keep the same connection and conversation for comparison, inspect actual provider usage when returned, and keep wire/debug output private. A matching local fingerprint is diagnostic evidence, not a provider cache receipt. See [model cache behavior](../concepts/models.md).

## History or memory appears missing

Check agent/session identity, archived/reset history, date/timezone filters, pagination cursors, and the difference between original conversations and Brains saved memories. Brains is deliberate memory: it does not automatically ingest every chat, and deleting a Brains card does not purge its original conversation. A prompt-context window is not the complete stored transcript. See [conversation history](../concepts/conversation-history.md) and [memory](../concepts/memory.md).

## Disk growth and retention

Preview cleanup and inspect the selected retention policy before confirming. Current persistence includes PostgreSQL and filesystem artifacts; old “trace-only” runbooks are not universal statements about all current retention settings. Back up before destructive changes. Use [storage schema](../reference/storage-schema.md) and [procedures](procedures.md#retention-maintenance).

## Telemetry saves but data is missing

1. Check **Settings → Connections → OpenTelemetry → Effective now**, not just the saved list. The master switch and intended destination/signals must be enabled. Environment endpoint/header overrides replace the saved export transport with one effective environment destination; saving the list does not remove an override.
2. Check the destination's protocol and URLs. Base endpoints append signal paths; exact URLs do not. Direct Datadog needs separate exact signal URLs and delta metrics; direct Splunk is trace-only and needs its exact `/v2/trace/otlp` URL. A Site or Realm value does not generate an ingest URL.
3. Inspect bounded per-destination diagnostics and service logs. `lastExportFailure` has a fixed category, signal and numeric HTTP status when known. Positive `rejectedItems` means the collector rejected that many items; a warning-only response does not mean accepted items were dropped. Missing/raw collector response text is intentional. Counters alone are not ingestion proof.
4. Inspect a new independent run at the intended collector. Work already in flight and its later child operations keep their old exporter generation after a settings change. Do not resubmit consequential work merely to create telemetry.
5. For remote execution, verify matching Node Goblin/gateway packages support the destination/per-operation transport contract. Saving Core settings does not upgrade remote packages.

A legacy client receiving `409 opentelemetry_legacy_ambiguous` must use the destination-list contract, not retry a scalar write that cannot represent the saved configuration. A failed list save leaves the prior list intact. Do not share headers, credentials, raw environments or unreviewed local receipts while diagnosing. See [OpenTelemetry guidance](observability.md#opentelemetry).

## Escalation checklist

Include build version/source pins, deployment shape, sanitized exact error, relevant IDs, attempted steps, and terminal check results. Exclude settings keys, tokens/passwords, raw environment dumps, and unrelated conversation material. Distinguish a static source limitation from a reproduced failure.




## Targeted source review

The full page was reconciled statically on **8 November 2026** against the current source pins in [source coverage](../project/source-map.md). Links below retain historical revision evidence. No application, database, provider or collector test was run.

- [backend/docs/openapi.json](https://github.com/GoblinKing-Burrow/Burrow/blob/aa5a30da683a3a8ea919025f107ff53f182ef8d6/backend/docs/openapi.json)
- [backend/scripts/burrow-ui.mjs](https://github.com/GoblinKing-Burrow/Burrow/blob/aa5a30da683a3a8ea919025f107ff53f182ef8d6/backend/scripts/burrow-ui.mjs)

## 28 October development delta

Changed behavior above was checked statically against Backend `a04acb16b0eab2a910c3ef0fb452622df81a05cb` on **2026-10-28**. This is not a live provider, database or collector test, nor a revalidation of unchanged historical sections. See [source coverage](../project/source-map.md).

## 29 October development delta

Changed contracts above were checked statically against Backend `4057b50a5d5a9b14d36bb3b70f35781c4b29a9b9` on **2026-10-29**. This is not a runtime, provider or collector test, nor a revalidation of unchanged historical sections. See [source coverage](../project/source-map.md).

## Archive dates, paging or timeouts

Current Chat Archive includes retained message dates, not just the latest catalog date. Check the agent and browser-local day, then clear the day filter to inspect the full retained conversation. A creation/update/reset-date match without messages on that day is labeled explicitly. Reset origin is shown only when proven; an unknown UUID is not automatically Default.

After `archive_cursor_invalid`, choose **Restart from latest** or request a new first page; do not reuse a cursor after changing bounds or source revisions. `archive_query_timeout` (HTTP 504) and `archive_reader_unavailable` (HTTP 503) are failures, not empty history. Retry the read and capture sanitized timing, agent/session and filter information if it persists. Leaving Archive cancels its read workload, not an accepted chat/job, so resubmitting agent work is not an Archive repair.

Old rows remain readable through fallback while the automatic indexed discovery backfill progresses. Cold reset counts, dense date windows, full Proof traces and browser Markdown rendering can still be costly. Do not delete retained history or edit migration checksums to make a slow page appear empty. See [Archive contract](../reference/api/sessions.md#current-chat-archive-read-contract).

## OAuth refresh after Stop or a canceled request

Current Core lets the canceled caller stop waiting while an already-started token refresh finishes reading and saving its result under its own network deadline. This avoids abandoning a refresh token that the provider may already have consumed. A generic timeout/refresh failure alone is not proof that login must be repeated; inspect the bounded diagnostic code and connection state. OpenAI invalid-grant, reused, expired, invalidated and revoked token classifications indicate reauthorization is required.

Do not independently rotate copies of the same refresh-token lineage in Burrow and another application. Cancellation shielding does not cover another application's refreshes or a crash/transport failure with an unknown exchange outcome. Never include tokens or raw provider responses in the diagnostic report. See [OAuth refresh behavior](../guide/models.md#oauth-refresh-and-cancellation).

These changed behaviors were source-reviewed on **31 October 2026**; no provider login, token refresh, database or application tests were executed by this documentation pass.

## Anthropic selection fails after an update

Check the saved **Thinking** mode as well as **Effort**. Legacy Off means Disabled, not provider default; a model that cannot disable thinking rejects that combination. Choose a supported explicit mode and inspect saved feedback. A failed or incomplete catalog refresh preserves prior models, so first inspect discovery status instead of deleting a connection or inventing replacement model IDs. See [thinking and effort](../guide/models.md#anthropic-thinking-and-effort).

## A scheduled task did not execute

Read the saved job's **Last** outcome and task's current assignment/status. Only a saved, unarchived To Do task assigned to that job's agent can start. Skipped/missed is not completion. A one-time job is consumed by manual Run now or its due occurrence even if skipped; it is not still waiting for the original time. Correct the task or create a deliberately new schedule after reviewing existing receipts. See [scheduling](../guide/tasks.md#schedule-a-saved-board-task-or-a-one-time-run).

## Reset outcome could not be confirmed

Do not immediately repeat Reset. A transport timeout can occur after the database committed the reset. Refresh the same agent/session and inspect active history and Archive. Current UI resets carry a unique operation ID and reconcile it with a read-only session request; only an exact saved receipt with a positive reset generation and empty active turns establishes that UI attempt succeeded. If verification is unavailable, the UI keeps the prior conversation/composer. The operation ID is not a deduplication key and a second reset is a new mutation. See [reset outcome reconciliation](../reference/api/sessions.md#reset-outcome-reconciliation).

## Resident connection unavailable or persistent Chat error

Checked **5 November 2026**: if a mod-owned resident reports that its saved connection or model is unavailable, check that exact connection under **Settings → Connections → Models**, then explicitly select an available provider/model for the resident. Core does not substitute the first catalog entry for a missing resident selection. Treat failed selection saves as failures.

Background Chat refreshes and another send no longer erase a reported error. Read it, inspect any completed effects before retrying, and choose **Dismiss** when you have handled the message. Dismissal is presentation only, not proof of a successful turn. If only conversation search is unavailable, check the separate history-preparation and embedding statuses under **General → Continuity**; an embedding backlog is not the same as a failed chat connection.

## Current chat, quota and Forge checks

Checked **6 November 2026**:

- If `/context` reports no captured request, send a normal message and try again. Both context commands read captured evidence, not current settings. A mismatched request meter is unavailable rather than guessed.
- At the inclusive five-hour 5% headroom floor, new work and portable handoffs prefer eligible capacity. A nonportable continuation can remain on its required owner while it is otherwise usable; an existing portable continuation can retain that owner as a last resort. Actual exhaustion, cooldowns, exclusions and missing usage still block it. Proven Anthropic replay removes opaque thinking only from the outbound copy; account-bound images/files remain nonportable. Long quota-reset waits terminate bounded recovery. Inspect the original provider explanation and separate failover blocker before resubmitting work.
- Use **Load older messages** to inspect compacted chat within the current reset generation, or Archive for reset history. An invalidated cursor requires a fresh newest-page read. A loading conversation is not an empty conversation.
- A stopped chat may still receive its requested Forge artifact after generation finishes. Inspect job success and `delivery.status` separately. Retry delivery with the original identity/key when appropriate rather than creating another paid job; a reset prevents delivery into the replacement generation.
- Historical recall backfill now prepares projections before acquiring source/session locks and publishes under a separate 250ms cancellation budget. It uses a 60-second page preparation budget and shrinks timed-out pages, then grows after four full committed pages. Database cancellation/rollback can exceed the nominal publication budget; do not edit checksums or delete history to bypass progress.

## Newer-source recovery checks

Checked **7 November 2026**:

- **Group message sent but refresh failed:** use **Retry refresh**. Do not resend an accepted message just to reload the transcript.
- **Automatic reset outcome unknown:** inspect the exact account/credit outcome; do not remove its fence. Expiry or disappearance does not prove redemption. See [reset guidance](../guide/models.md#automatically-use-expiring-resets).
- **Minion remains running after interruption:** `subagent_running_dispatch_state_uncertain` requires reconciliation of the exact child receipt. A reused record is not permission to repeat its external work.
- **Continuation recap fails:** `continuation_summary_invalid` means the summary could not be safely used. `context_preparation_prompt_over_budget` means the irreducible request still cannot fit. These are not evidence that original conversation history was deleted.
- **Schedule disabled after an invalid occurrence:** inspect its failed schedule receipt and correct the schedule deliberately. Other valid jobs continue; missed occurrences are not replayed.
- **Mod disabled/uninstalled but skill sync warns:** inspect the completed mod transition separately from managed-skill health. A synchronization failure no longer implies rollback.

## Workspace preferences do not restore or synchronize

Checked **9 November 2026**: **Couldn't restore your workspace** means the bootstrap read/migration failed; existing local settings are not automatically replaced. Choose **Retry**, or **Use this browser only** for a visibly unsynchronized fallback. **UI changes haven't synced to Burrow yet** means pending edits remain locally for retry. Preserve site data until those edits are reconciled. Check the authenticated home-server preference endpoint, not a selected-node or mod API. Credentials, drafts and conversation caches are outside this synchronization contract.

## Actual error detail and safe boundaries

Checked **14 November 2026**: model failures retain a sanitized actual diagnostic message separately from the structured origin/code/retry decision. Runtime-internal and unknown failures can carry this message too; wording alone does not classify a failure or authorize retry. Inspect the terminal result and run receipt, not just a generic failed indicator. Invalid native continuation summaries use `context_compression_failed`; the former summary-character rejection is removed, but real request/context budget checks remain.

Authenticated settings, skill-source, Forge, reference-image and final HTTP failure responses can include sanitized `message` alongside their stable `error` code/status. Public/pre-authentication and webhook failures intentionally remain generic. Ordinary tool activity may carry safe error detail; MCP activity uses only its dedicated sanitized diagnostic field, never arbitrary output, while mod/skill raw payloads remain excluded. This is not a guarantee that every historical error or every service response contains recoverable detail. Errors already stripped from old records cannot be reconstructed.

## Codex Minion setup or continuation fails

- `codex_model_selection_required`: save the separate Codex connection/model pair in Minions settings; parent/Burrow model inheritance does not apply.
- `codex_pool_ineligible`: check the logical OpenAI pool, enabled OAuth members and exact model selections. Configuration eligibility is separate from fresh available quota.
- `codex_remote_app_server_unavailable` or executable errors: verify the compatible Node Goblin gateway and CLI on the assigned execution host. No local fallback is attempted.
- `codex_session_host_changed`: return to the saved execution host; moving a native thread is not supported.
- `codex_pool_replay_unavailable`: tool-bearing/incomplete native history cannot safely cross accounts. Restore the required account or explicitly reconcile the work before any new attempt.
- `codex_execution_boundaries_unsupported`: the native adapter cannot enforce configured Burrow hard-block rules. Do not disable safeguards merely to make dispatch succeed; choose a suitable harness or resolve the design deliberately.

A native final answer is a report, not promoted tool evidence or independent verification. Inspect actual changes and possible effects before retrying failed work. Stale running state or uncertain process cleanup requires explicit reconciliation.


## Claude and inherited Minion defaults

Check **Agents → Global → Minions** and the selected agent’s override before changing model connections. The agent response distinguishes saved fields from `effective`; an inactive saved override is not the dispatch configuration. Save model/enable/depth edits with **Save minion defaults**.

- `codex_minions_disabled` / `claude_minions_disabled`: the effective native enable flag is off. An existing child’s follow-up is separate from new admission.
- `claude_model_selection_required`: configure an eligible Anthropic OAuth connection or pool and an enabled model; parent-model inheritance does not apply.
- `claude_execution_policy_unsupported`: this adapter requires inspection and mutation authority and cannot provide the Burrow read-only policy bridge. Use a suitable harness rather than claiming read-only isolation.
- `claude_execution_boundaries_unsupported`: configured hard boundaries cannot be enforced by this native adapter.
- `claude_continuation_effects_ambiguous`: the required account or complete portable checkpoint is unavailable. Do not blindly restart potentially effectful work.
- Native executable or transport errors: verify the selected execution host’s compatible CLI and Node Goblin package. Remote work does not silently fall back to the controller.

Claude result text alone is not a verified receipt. Process close, cancellation/cleanup state and saved native session bindings must be reconciled before retrying. See [Claude Minions](../concepts/agents-minions.md#native-claude-minions).

## Sunday source checkpoint: 15 November 2026

This page was fully reconciled statically against the [current implementation baseline](../project/source-map.md). Earlier dated sections and public-source links retain their historical scope. No application/provider execution or installed-instance verification is implied.

## Native Minion selection and process failures

For `gemini_minions_disabled`, enable Gemini deliberately in effective global/agent Minion settings. For a missing/ineligible native selection, choose the correct enabled connection and model rather than relying on the parent model. Gemini accepts direct Google API-key connections only; Codex and Claude use their respective OAuth/pool contracts. A `{harness}_model_locked` rejection means a requested model conflicts with an explicit lock. Change the request or operator configuration deliberately; do not treat it as provider downtime.

Inspect native diagnostics for sanitized stage, error, exit code/signal and bounded stderr. A final text event alone is not successful process completion. After cancellation or transport loss, reconcile native session and cleanup state before replacement work or resume. An ambiguous effect is not proof nothing happened. See [native Minions](../concepts/agents-minions.md#native-gemini-minions) and [observability](observability.md#current-diagnostic-boundaries-and-native-observations).

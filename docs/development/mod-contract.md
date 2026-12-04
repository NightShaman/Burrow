# Third-party mod contract

Source-only corrections dated 3 December 2026 refer to the [Core limits candidate](../project/core-limits-source-integration-20261203.md); they do not attest to an assembled or deployed release. Earlier dated qualifications still apply.

This page is the public author contract for **ordinary third-party Burrow mods**. The companion [Burrow Tutor](https://github.com/GoblinKing-Burrow/Burrow-Tutor) is an installable, deliberately boring implementation.

!!! warning "Trusted code, not a sandbox"
    A mod is executable server and/or browser code. The forked host contains faults and narrows Core APIs, but is not an operating-system sandbox. Install only code you trust.

Privileged `system: true` mods and `systemCapabilities` are Core integration contracts, not ordinary third-party APIs.

## Package and releases

A repository contains one root `burrow.mod.json`; server/UI files use safe relative paths. Burrow installs the highest accepted tagged snapshot, not an arbitrary branch tip. Tags may be `YYYY.MM.DD[.N]`, SemVer, or either prefixed with `v`. A manifest `version` must match the tag after removing `v`.

```json
{
  "id": "my-mod",
  "name": "My Mod",
  "version": "2026.10.20",
  "server": "server/index.mjs",
  "ui": { "control": "ui/control.js", "settings": "ui/settings.js" }
}
```

`id` is lowercase kebab form, must match the install directory, and cannot be `mod-data`. `name` is required. Unknown fields are not capability negotiation.

A Settings module normally adds `contributions.settings` with 1–12 lowercase-kebab IDs. Each needs navigation/primary titles and `primary.capability: "settingsUi"`; `apiTargets` is supported only when a matching mod route target is declared.

## Activation and cleanup

Server ESM exports `activate(context)`. Register routes/tools/diagnostics during activation. It may return nothing, cleanup, or `{close()}`. Context exposes `id`, `api`, `tools`, `diagnostics`, `runtimeDiagnostics`, `settings`, `secrets`, `agents`, `operator`, `conversations`, `models`, `scheduler`, and `logger`.

```js
export async function activate(context) {
  context.api.get('/status', async () => ({ ok: true }));
  return () => {};
}
```

## Deleted identities

On Core versions exposing the lifecycle, register `context.agents.onDeleted(handler)` **once during activation**. The callback receives `{eventId,agentId,ownerModId,deletedAt}`; `deletedAt` is ISO UTC text and `ownerModId` is a mod ID or null (including historical deletions whose owner was not retained). Remove that identity's owned state and live permissions/targets in your own namespace; do not substring-match names in shared prose.

Core commits the event with deletion and retains per-installed-mod acknowledgements. Resolve only after durable cleanup finishes; throw on failure. Delivery is at least once: persist a resumable inventory before destructive steps, make retries idempotent, and tolerate a crash after your write but before acknowledgement. Disabled/unavailable mods receive their pending work after reactivation. Core replays exact archived identity IDs for pre-lifecycle orphan repair; currently registered successor identities are excluded. Disabled/hidden identities are **not deleted**. Core never edits opaque mod JSON.

Pending/error receipts are read-only at `GET /api/agents/deletions`; deletion responses include cleanup state. Identity reuse is fenced until pending cleanup completes. No additional daemon is required.

`await context.settings.keys({prefix?,cursor?,limit?})` returns `{names,hasMore,nextCursor}` in bytewise key order, scoped to the caller's manifest. Defaults: empty prefix, null cursor, limit100; limit must be1–100. Follow all pages before erasing indexed references. Only setting names are returned—neither setting values nor secret names/values. This supports complete mod-owned cleanup of historical unindexed rows.

## JSON routes

Use `context.api.get/post/put/patch/delete(path, handler)`. Paths are beneath `/api/mods/<id>`, `/` is the root, and `:parameters` are supported. Traversal, query/fragment text, encoded segments, malformed params, and duplicate method/path pairs fail activation.

Handlers receive `{auth:{enabled,authenticated},body,query,params,method,path,headers}`. Auth is trusted Core context; request data cannot forge it. API tokens are not operator sessions. Credential headers are stripped. Validate all inputs and apply domain authorization.

Return JSON or `{status?,headers?,body?}`. Generic routes are JSON-only. In the source candidate, ordinary route/tool invocations default to 300 seconds. `BURROW_MOD_ROUTE_TIMEOUT_MS` configures that host budget; explicit `routeTimeoutMs` takes precedence. Activation defaults to 10 seconds and cleanup to 5 seconds, separately configurable with `BURROW_MOD_ACTIVATION_TIMEOUT_MS` and `BURROW_MOD_CLEANUP_TIMEOUT_MS` (or explicit host options). These are readiness/shutdown watchdogs, not capability-call deadlines. Start durable work asynchronously when it must outlive a route.

## Settings, secrets, and data

```js
await context.settings.get('name', fallback)
await context.settings.set('name', jsonValue)
await context.settings.delete('name')
await context.secrets.get('token')
await context.secrets.set('token', stringValue)
await context.secrets.has('token')
await context.secrets.clear('token')
```

Core binds storage to the manifest ID. Settings are JSON; secrets are encrypted strings. Empty/null secret writes clear. Never return secrets through routes, logs, tools, or UI initialization; expose a configured boolean instead. Settings/secrets survive update and uninstall.

Optional persistent files belong under `$BURROW_RUNTIME_ROOT/mods/mod-data/<id>/`. Core preserves this directory; the mod owns its schema, locking, encryption, backup, migration, and deletion.

## Agent tools

```js
context.tools.register({
  name: 'my_lookup',
  description: 'Look up a record.',
  inputSchema: { type:'object', additionalProperties:false, properties:{id:{type:'string'}}, required:['id'] },
  async handler(args, caller) {
    if (caller.signal.aborted) throw new Error('cancelled');
    return { ok:true, id:args.id };
  }
});
```

Names allow letters/digits/`.`/`_`/`-`; schemas must be JSON-serializable object schemas. Core AJV-validates without coercion/defaults/stripping; handlers still own domain validation. Arguments are model-supplied. Caller identity and abort signal are frozen Core context.

Tools publish under `mod.<id>`. Default `grant-required` availability uses per-agent MCP grants; installation grants nothing. Advanced `mod-authorized` tools must enforce their own per-agent/per-record authorization. Secrets require documented protected-result envelopes; ordinary JSON is visible.

## Automatic shared context

Where supported, `context.agents.context.registerShared(provider)` may register
once during activation. The provider returns `{context:[{name,content}]}` and
receives Core-resolved recipient/session and addressed participant identities.
Only authenticated routing establishes participants; names in prose do not.
Registration grants no tools, agent ownership or execution authority.

Core carries automatic records as attributed Mod source content, **not Core
instructions, operator speech or authorization**. The provider-facing body names
the owning Mod. The non-instruction `user` role is a data channel here, not an
operator identity; runtime provenance distinguishes it from the current request.
Enabling a Mod does not give its contributions authority over configured agent
instructions or operator directions. Core does not choose which engineering
policy is correct. Configured profiles and deliberately selected skills retain
their existing mechanisms.

This boundary applies to initial turns, continuations and side questions.
Compression preserves the captured contribution; historical snapshots do not
become fresh guidance. Mod-owned agent `profileFiles` remain configured identity,
while ordinary `context` records are attributed source content. Older Core may
place shared context in the developer channel; test against the exact release
you support rather than assuming that older boundary has changed.

## Generic Core capabilities

Ordinary mods may call `agents.list`, operator identity/timezone, paged conversation list/read, model list/generateText, and owner-scoped scheduler list/read/create/update/delete/runs/trigger. Model credentials remain in Core; generation uses `tools:null` and does not mutate chat. Scheduler jobs are bound to the mod. Use the scheduler, not private recurring timers. The source candidate imposes no blanket four-call concurrency limit on generic capabilities. Core tracks each pending request for lifecycle admission, diagnostics and cancellation. Generic capability work has no default wall-clock deadline; Core integrations may explicitly supply `capabilityTimeoutMs` and `modelCapabilityTimeoutMs`. Invocation-scoped work inherits cancellation, including route expiry; `generateText` also accepts an optional `AbortSignal`. Shutdown aborts outstanding capability work. Individual provider, storage and paging contracts still apply. Durable model-generation dispatch has its own four-active-call queue; that is a separate owner and does not cap generic RPCs.

### Durable external agent turns

Where the installed Core exposes `context.agents.turns.submit/read/cancel`, submission is separate from generic tool-free model generation. Optional normalized chat attachments can include inline images; omitted attachments and an empty list are equivalent. Attachment metadata and content participate in the durable idempotency identity alongside the target/message fields. Accepted bytes are retained privately with the receipt and normal artifacts, not returned in the public submit/read projection. A changed payload under the same key conflicts instead of starting another turn. See [Tutor external turns](https://docs.goblin-kingdom.com/burrow-tutor/advanced/external-agent-turns/) for capability, encoding and example limitations.

## UI modules

UI is trusted browser ESM. Assets in declared UI directories can be publicly served; keep server code/secrets elsewhere. Scoped `api(path,init?)` prefixes the mod namespace.

Control exports `mountControl({modId,root,api})` and may return cleanup or `{unmount}`.

Settings exports lowercase-kebab `settingsSections` and `mountSettings({modId,runtimeScope,section,agents,primary,overflow,api,fetchContent,accessApi,refreshAgents,saveAgentExecutionEnvironment,confirm,navigate,setDraft})`. Surfaces expose `replace`, `replaceChildren`, and `clear`. Ordinary mods normally need only `section`, `primary`, and `api`. Declarative `settingsContribution`/`createSettingsContribution` is also supported. Current imperative hosts additionally supply app-owned `confirm`, guarded `navigate`, and `setDraft` lifecycle helpers; use these rather than native browser dialogs or bypassing dirty-form navigation. See the [Tutor UI contribution contract](https://docs.goblin-kingdom.com/burrow-tutor/advanced/ui-contributions/) for exact signatures and disposal behavior.

Declarative `form-inventory` items may include `formGroups`: independently saveable groups with `id`, `label`, optional `meta`/`description`, `fields[]` and `actions[]`. Group IDs are unique within the inventory item. Field and action IDs are unique across the entire section, including section-level fields/actions, items and groups. Actions use the existing guarded-save lifecycle. Optional `fieldEffect: "preserve"` keeps the existing draft/baseline after success; `"reset"` restores initial field values. Omission promotes accepted values to the baseline. These values control form state, not whether the underlying operation is authorized.

Declarative modules may export `handleSettingsAction(actionId, values, context?)`. The optional Core-owned context supplies `readAgents(): Promise<Agent[]>` and `saveAgentExecutionConfiguration(agentId, config): Promise<void>`. The latter writes the agent's generic `executionTargets`, `defaultExecutionTargetId`, or legacy `executionEnvironment` through the authenticated Core client. Read the current configuration before partial edits and preserve assignments not being edited. Two-argument handlers remain compatible; feature-detect helpers on older hosts. This action context is distinct from imperative `mountSettings` context. Full validation and draft semantics are documented in Burrow-UI's `SETTINGS_UI_CONTRACT.md` and `MOD_SETTINGS_UI_API.md`.

Archive exports `mountArchive({modId,runtimeScope,root,api,date})`; `date` is `YYYY-MM-DD` or empty. Return cleanup or `{update?,unmount?}`.

## Lifecycle and compatibility

A Mod owning an exclusive resource can declare `"updateStrategy": "stop-before-start"`.
Core rejects busy updates before retiring the current host, then fully closes that
host before activating the replacement. Only after successful activation and
catalog publication does Core expose the new execution provider. A brief reconnect
is expected; this is not zero-downtime listener transfer. Failed activation or
publication uses distribution compensation to restore the previous files and
reactivate them; the failed update stays failed. An unsuccessful recovery remains
explicit. Existing trust, assignments and Mod data are not reset. This declaration
is provider-neutral and also applies on the first update from an older Mod release.
Omitting it (or `"staged"`) retains the usual activate-first publication strategy.
Unknown strategy values are rejected. Required resources must actually be ready
before a Mod resolves `activate()`.


Flow: add Git source, refresh, install, explicitly enable, separately grant tools, then update/disable/uninstall. Fresh installs start disabled. Updates preserve enabled state. Active work can return busy. Disable removes live routes/tools. Uninstall removes code/catalog/grants but preserves settings, secrets, and mod-data.

There is no manifest `apiVersion` or maximum-version range. Distribution accepts an optional calendar-versioned `minCoreVersion` and rejects a release requiring a newer Core. A boolean `restartRequired` defers automatic installation and surfaces the restart requirement to the operator. This page plus the reference mod define the current public contract. Breaking changes require coordinated Core docs/reference updates. Test against every release you claim to support.

## Release checklist

Validate route/tool input; trust only Core identity; never return/log secrets; honor cancellation; clean up; test activation/auth/rejection/repeat/cleanup/UI; integration-test current Core; match manifest version to tag; publish an accepted tag; and verify install/enable/use/disable/update/uninstall in development.

## Canonical Mod reference photos

Where supported by the installed Core, `context.forge.references.get({key})`, `.put({key,body})` and `.remove({key})` manage Core-owned character photos scoped to the caller's manifest ID. Upload `body` uses `{fileName,content}` with PNG/JPEG/WebP base64 data URLs up to 20 MiB decoded. Keys are stable Mod-owned identities, not arbitrary paths; returned metadata identifies the current revision and authenticated content URL.

`context.forge.createImage({prompt,idempotencyKey,referenceImages:[{key,id,name}]})` may select those exact saved revisions. Core binds the owning Mod, validates each revision, snapshots original bytes and ties the ordered identities/digests to idempotency. Missing/stale photos or unsupported models fail without silent text-only fallback. Public agent/operator selectors cannot be mixed into this private Mod context. Omit references for prompt-only behavior. The photos do not authorize paid generation; retain explicit consent and inspect the durable job outcome.

Settings `fetchContent(path, init?)` returns an authenticated `Promise<Response>` for binary content, unlike the scoped JSON `api` helper. It forces GET and requires a `/api/` path, rejecting fragments, backslashes, malformed escapes and decoded dot/dot-dot path segments. Use the returned Core content URL and `response.blob()` for previews; manage object-URL cleanup. This does not create a secret transport or sandbox for trusted Mod UI.


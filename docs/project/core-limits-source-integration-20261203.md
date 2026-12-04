# Core limits source integration — 3 December 2026

This is a **source-only candidate documentation record**, covering the four-pass
Core limits workstream. It records static reconciliation, not independent parent
acceptance, trusted component CI, a new assembly, a published release or live
validation. The generated `backend/`, `ui/` and `SOURCE_VERSIONS` in this checkout
remain the upstream assembly payload. Candidate behavior below must not be
inferred from those generated files or assumed available in an installed release.

## Exact source identity

Assembly base: freshly fetched `origin/main`
`dfec672e027e6a844869aa78e6796d4f791458ff`, tree
`809958055f227d547592c28443216ae11c7e810f`, build pin `2026.12.03.4`.
The docs branch is `candidate/core-limits-20261203-docs` in the owned worktree
`/mnt/local/projects/temp/core-limits-20261203/assembly`.

| Component | Unchanged upstream `SOURCE_VERSIONS` pin | Source candidate | Candidate tree |
|---|---|---|---|
| Backend | `c304c3cf196a4d4e4d0ce3a8ffb6524a63937b42` | `047692fdf230c930fd576eb7b8e4e58e23a6130b` | `6aaccc71778aec5048ace8f0458ff38de6c4bf70` |
| UI | `57da3db0606f1b48eaf1b1bc968c38649764c2e2` | `77d1fc6baa5669314ede7711c933e54a8e9b0e4f` | `cdbea15b1515c29a4661fad60de5bc2cd3718472` |

Both upstream component pins are ancestors of their corresponding candidates
(`git merge-base --is-ancestor`, exit 0); both candidate working trees were clean
at inspection. Their local roots are sibling `backend/` and `ui/` worktrees.
These exact candidates are the scope of this record. If final source hashes
change, the parent must update this record and verify the new trees; do not add a
second competing pin ledger. Skills and assembly-input pins are unchanged.

## Contract reconciliation

Source links below are immutable candidate references; local source inspection,
not remote CI evidence, established these findings.

| Pass / affected curated contract | Actual source and boundary |
|---|---|
| 1: successful outputs and retrieval | [Generation receipts](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/mod-generations.mjs), task/scheduler/completion/external-turn receipts preserve successful answer text rather than the former character clips. [Continuity paging](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/mod-continuity.mjs) segments oversized cards with scoped snapshot cursors. [Shell execution](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/harness/exec.mjs) streams complete observed redacted output to artifacts; inline previews, diagnostics and retention remain separate. Historical clipped output is not reconstructed. |
| 2: Mod lifecycle and generic capabilities | [Host](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/mod-host.mjs) defaults ordinary route/tool invocations to **300 seconds**, activation to **10 seconds**, cleanup to **5 seconds**. `BURROW_MOD_ROUTE_TIMEOUT_MS`, `BURROW_MOD_ACTIVATION_TIMEOUT_MS`, `BURROW_MOD_CLEANUP_TIMEOUT_MS` configure defaults; explicit host options win. `serviceCapabilityRequest` has no shared four-call quota and no default capability deadline. Optional host capability/model deadlines, invocation cancellation and shutdown own settlement. [Child proxy](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/mod-host-child.mjs) combines caller and invocation abort signals. Durable generation concurrency remains separately owned. |
| 2: execution/recovery/depth | [Process timeout](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/process-execution-timeout.mjs) and [MCP settings](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/mcp-settings-store.mjs) default to 300,000 ms, with supported overrides. [Recovery](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/model-request-recovery.mjs) and [service config](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/config.mjs) retain finite defaults (3 attempts, 4 extra/run, 30,000 ms wait), allowing owner tuning. [Minion ancestry](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/minion-depth.mjs) and [UI settings](https://github.com/NightShaman/Burrow-UI/blob/77d1fc6baa5669314ede7711c933e54a8e9b0e4f/src/features/settings/MinionSettings.tsx) accept nonnegative safe integers, default 1, without a depth-2 clamp. Saved lineage still narrows authority. |
| 3: capacity and complete prompt sources | [Config](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/config.mjs) no longer invents OpenAI 292,000 / Anthropic 1,000,000 context capacity. Discovery/explicit overrides own facts; absence remains unknown. [Prompt assembly](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/prompt-assembler.mjs) retains model-fit admission. Removing storage/text clips does not promise every source fits every provider. |
| 4: Mod context, profiles and transport | [Mod context validation](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/mod-agent-runtime.mjs) removes the 64-record / 1,000,000-byte aggregate and contributor caps; name/schema/provenance checks remain. [Profiles](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/agent-profile-store.mjs) and [portable context](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/agent-context-config.mjs) preserve full text without the former 48,000/24,000 caps. [MCP transport](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/mcporter-adapter.mjs) preserves general tool stdout separately from diagnostic tails; protocol/image guards remain. |
| 4: browser/server admission | [Backend browser budgets](https://github.com/NightShaman/Burrow-Backend/blob/047692fdf230c930fd576eb7b8e4e58e23a6130b/src/client-budgets.mjs), [UI budget validation](https://github.com/NightShaman/Burrow-UI/blob/77d1fc6baa5669314ede7711c933e54a8e9b0e4f/src/app/clientBudgets.ts) and [authenticated bootstrap](https://github.com/NightShaman/Burrow-UI/blob/77d1fc6baa5669314ede7711c933e54a8e9b0e4f/src/app/ClientBudgetsGate.tsx) agree on browser defaults and runtime overrides. Existing HTTP 96 MiB/30-second and JSON depth-128/1,000,000-item defaults remain configurable allocation/traversal guards, not universal work limits. |

The [ordinary Mod contract](../development/mod-contract.md) and existing
[extension examples](../development/extensions.md) were reconciled within their
legitimate API scope. No standalone Tutor/reference-mod checkout was supplied in
this workstream; its external examples were not changed or certified. No new
universal agent policy is introduced. The candidate Backend's
`docs/core-limits-remediation.md` retains detailed implementation/test history;
its historical intermediate statuses are not fresh acceptance of these trees.

## Assembly and publication boundary

The actual `.github/workflows/assemble.yml` and
`scripts/assembly/README.md` contract preserve curated docs and
replace generated runtime/pins only in the assembly workflow. Repository/manual
dispatch resolves forward-only immutable revisions and requires successful exact
SHA `push`-on-`main` component workflow evidence before scoped SQL validation,
image build, packaged smoke, generated commit, registry publication and release.
Local docs/tests cannot substitute for that evidence. The public docs workflow
can deploy after an eligible public-main push; daily promotion has independent
publishing authority. No workflow was dispatched, disabled or modified here.

The operator authorized fixes and source pushes. Both component candidates above
were pushed to main, invoking their existing CI and Development assembly path.
No Public promotion, live installation or restart was requested. Generated
payloads and source pins remain owned by the assembly workflow; they were not
manually replaced in this documentation branch. No paid/live inference was used.

## Original documentation-task checks (historical)

- `node --test scripts/assembly/*.test.mjs`: **44 tests, 42 passed, 1 failed,
  1 skipped**, exit 1. The failure is missing `js-yaml` while packaging a real
  managed-skill snapshot; no dependency was installed or linked. The existing
  native-installer payload test skips without `BURROW_TEST_ASSEMBLED_ROOT`.
  Passing workflow assertions are local contract tests, not executed CI gates or
  packaged runtime smoke.
- `python3 -m mkdocs build --strict`: unavailable, exit 1 (`No module named
  mkdocs`). No rendered site or browser/Mermaid check was produced. The default
  `python` executable is also absent. Dependencies were not installed.
- Local Markdown target existence, whitespace, scoped diff and source ancestry
  checks were performed; these do not replace strict rendering or browser tests.
- Logs and exit receipts are in the owned sibling directory
  `/mnt/local/projects/temp/core-limits-20261203/assembly-verification/`:
  `assembly-tests.log`, `assembly-tests.exit`, `docs-build.log`, `docs-build.exit`.
- **Parent independent review and source-candidate integration verification
  remain pending.** No backend/UI suites were rerun by this docs task, no
  full-suite green claim is made, and no exact-SHA remote CI, packaged image,
  deployed HTTP, browser or live-provider acceptance is claimed. Parent checks
  must pair these exact sources for depth settings/lineage, authenticated browser
  budget bootstrap, and discovery → editor → serialized save (`discoverySnapshot`
  plus Auto/override ownership); static source agreement is not end-to-end acceptance.

## Residual inventory follow-through — 4 December 2026

The residual Core-wide inventory was remediated in these updated source identities.
Backend `docs/core-limits-remediation.md` records each disposition and evidence:
complete recovered scheduler answers, all admitted group members and valid session
IDs, complete workspace pagination, all deduplicated handoff references, complete
Anthropic normalization, timer-safe video deadlines and reachable optional budgets.
Workspace errors are now explicit while the last complete tree remains usable.
Independent Auditor review identified that last UI omission; a separate reviewer
verified its correction using Chromium component fixtures and 69 focused tests.
Parent observed 114 Backend regression passes without skips, 82 integrated UI
passes, and passing formatting/production build. Exact Backend quick-CI suite
passed 105 tests with 3 expected skips after correcting an obsolete infinite
fixture that expected the deliberately removed repeated-call blocker. No broad
full-suite-green or full assembled/live UI acceptance is claimed. The earlier
pending-parent status above describes the original documentation task, not an
outstanding source hold. Remote CI and generated assembly are separate evidence.

Documentation follow-through: installed the pinned documentation dependencies in
an owned temporary virtual environment; strict MkDocs build passed. Static-site
validation passed for 60 HTML pages and 8,468 internal links/assets, with no
missing targets/fragments. This supersedes the original missing-MkDocs blocker;
it is not browser/Mermaid or full packaged-runtime acceptance.

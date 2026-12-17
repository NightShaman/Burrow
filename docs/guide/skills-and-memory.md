# Skills and memory

Current implementation reviewed **8 November 2026**. [Source coverage](../project/source-map.md) records the exact build and verification limits. Existing commit-linked citations identify historical evidence; they are not links to the current development source.

Use **skills** for reusable instructions, **profile documents** for agent-specific guidance, and **Brains** for explicit saved memories.

Current Core supplies Core and loaded mods' declared operating skills through a dedicated read-only managed catalog; they do not require an ordinary-library Git install. Bundled and Git-managed instructions are read-only; creating a text skill is for your own optional instructions. Meet Tinker and Trixie and inspect the public instructions in [Burrow Skills](https://docs.goblin-kingdom.com/burrow-skills/). The [managed-skills guide](https://docs.goblin-kingdom.com/burrow-skills/managed-skills/) distinguishes the historical 2026.10.19 runtime from the implemented Core/mod-managed catalog.

## Official managed skills

Burrow's official operating skills have their own [repository and user guide](https://docs.goblin-kingdom.com/burrow-skills/). Read the source instructions and companion files before trusting them. Repository visibility helps inspection; it does not certify that a skill is safe.

The historical 2026.10.19 runtime adopted the official `burrow-runtime` Git source automatically. Current Core supplies Core and loaded mods' declared skills automatically from a dedicated read-only catalog, synchronizes at startup and mod lifecycle changes, and checks again every six hours by default. These managed copies are not edited or individually assigned through the ordinary skill editor. Customize a separate operator-owned skill instead.

Public Core refreshes `burrow-runtime` and official companion skills from the [public Skills repository](https://github.com/GoblinKing-Burrow/Burrow-Skills) on its default branch (`main`). New instructions can arrive without a Core upgrade. If the repository is unreachable on first sync, Core can use the packaged copy. Development builds have their own refresh source and packaged fallback. Other mods keep their declared sources and refs.

The manual and Git-import controls below describe ordinary operator-managed skills. See [release status](../project/release-status.md) before expecting the newer mod-managed catalog on an older Core.

## Create a text skill

1. Open **Settings → Skills → New text skill**.
2. Fill in **ID**, **Name**, **Description**, and **Content**. Alternatively, click **Choose text file** to load a `.md`, `.markdown`, or `.txt` file into the form for review.
3. Choose a **Lifecycle**: available, experimental, deprecated, or disabled.
4. Check **Assign globally** if every agent should have access, or leave it unchecked for individual assignment.
5. Click **Create skill**. Loading a file into the editor does not save it until this step.

To assign a saved skill, open **Installed skills**, select it, and use its **Assignments** section. You can also open **Settings → Agents → [agent] → Skills** and check individual assignments. Assignments refer to the same shared skill; they do not create separate copies. A global skill cannot be individually unchecked in the agent view.

Use **Installed skills** to search by name, ID, or description, filter by lifecycle/assignment, edit operator-managed instructions, or delete a skill. Deletion removes the shared copy and its assignments.

[Source: text creation and assignments](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/settings/SkillsSettings.tsx#L70-L153)

## Import a repository skill

1. Open **Settings → Skills → Import from repository**.
2. Enter the repository and **Skill path**. Select a directory for a package with companion files, or `SKILL.md` for instructions only.
3. Under **Ref & automatic updates**, choose a ref if needed. `HEAD` uses the repository default. A commit ID pins immutable content; a tag selects that named ref and can change if its owner moves the tag. Automatic sync is off unless enabled.
4. Click **Preview skill**. Read the actual instructions, included files, and previewed revision.
5. Review **Install ID & availability**, then click **Install skill**.
6. Assign it to the intended agents if you did not assign it globally.

The interface installs files; it does not execute package files during import. If the repository changes after preview, preview again before installing. If an install response times out, reload the library to check whether it completed before retrying.

[Source: repository preview and import](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/settings/SkillRepositoryImport.tsx#L20-L76)

### Update an imported skill

Select it under **Installed skills**. Its **Source** section controls the repository, ref, path, and automatic sync schedule. **Save source** saves that configuration; **Sync now** fetches the upstream content. **Refresh status** checks an ongoing or uncertain result. Schedules use the operator timezone.

Upstream-managed instructions are read-only in the editor; lifecycle and assignments remain editable. Disabling automatic sync retains the installed content. A text-only source can be removed while retaining its text and assignments. A package with companion files cannot be detached here without copying; disable automatic sync instead. Private HTTPS credentials are not configured in this skill form.

[Source: source controls and limitations](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/settings/SkillSourceSettings.tsx#L45-L75)

### What assigning a skill does

Assignment makes the skill available for discovery. It does not inject the full instructions into every prompt or guarantee that a particular turn uses them. The agent can list skills and explicitly load the relevant one. The planner does not automatically select full skill bodies. A disabled skill is unavailable; experimental and deprecated are lifecycle labels, not equivalent to disabled.

[Source: explicit loading](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/backend/src/prompt-skill-selection.mjs#L5-L32) · [Source: lifecycle availability](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/backend/src/skill-catalog.mjs#L21-L26) · [Source: skill discovery and load](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/backend/src/skill-tool-executor.mjs#L5-L17)

## Edit an agent's profile documents

Open **Settings → Agents**, choose the agent, then **Profile documents**. Select **SOUL.md**, **RULES.md**, **ORIENTATION.md**, **PREFERENCES.md**, or **TOOLS.md**. Edit the Markdown and click **Save profile documents**.

In current Core, **Settings → Agents → Global → Global documents** also provides Global Rules and Global Orientation. Each agent independently opts in through **Include Global Rules** and **Include Global Orientation**; included global text comes first, followed by that agent's local text. Both are off by default for existing agents.

Current model-facing context renders readable record headings, such as **Soul**, rather than filesystem paths or `.md` names. Original names and provenance remain in context-build receipts; a displayed record is not an editable host file.

These are agent guidance documents. Writing a permission into a document does not create an operating-system sandbox or an MCP grant; configure actual access separately in [Tools and mods](tools-and-mods.md).

[Source: profile document editor](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/settings/AgentProfileDocuments.tsx#L6-L52)

## Create and correct saved memories

1. Open **Brains** and select the **Agent owner**.
2. Click **New memory**.
3. Add a **Title**, **Content**, and optional **Source references**, one per line.
4. Click **Create memory**.

Search within the selected agent's memories, then select one to read or edit it. Click **Save memory** to save an edit. If another change caused a revision conflict, use **Reload memory** and review the latest version before saving again.

Memories you create or edit through the operator interface are operator-owned; agents cannot modify operator-owned records. Memories are separated by agent owner. They have no automatic expiration or full-memory preload: the agent uses explicit memory tools to retrieve them. A saved fact and its references may become stale; neither proves current runtime state.

[Source: Brains UI](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/brains/BrainsPage.tsx#L72-L119) · [Source: ownership and revisions](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/backend/src/postgres-brain-store.mjs#L43-L56) · [Source: operator mutations](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/backend/scripts/ui/brain-routes.mjs#L23-L26) · [Source: retrieval contract](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/backend/src/action-proposal.mjs#L230-L231)



:::warning[Check the selection before deleting]


**Delete memory** and **Delete selected memories** act directly in this release; there is no confirmation dialog in the Brains page. **Select page** selects only the visible page. Bulk deletion runs independently for each record, so some deletions may succeed while others fail. Read the per-record result before retrying. This page has no restore button.


:::

[Source: deletion behavior](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/brains/BrainsPage.tsx#L83-L118)

### Optional embeddings

Checked **5 November 2026**: open **Settings → General → Continuity** to configure optional background embeddings. **Enable Brains embeddings globally** and **Index conversation history for session search** are separate switches. Conversation indexing is off by default, including upgrades. Both indexes share the selected provider and embedding model or deployment ID; enabling one does not enable the other.

Google and Ollama remain supported. Checked **20 November 2026**: the OpenAI-compatible picker lists enabled, saved models with the exact IDs `text-embedding-3-large`, `text-embedding-3-small` and `text-embedding-ada-002` when present. Chat models, disabled entries and unrecognized compatible IDs are not listed. Enter custom model IDs and Azure deployment IDs manually. A listed or manually entered model does not prove the endpoint can serve embeddings; use **Test** before enabling indexing, then save the coupled settings explicitly.

Enabling a remote provider sends saved memory text and, when conversation indexing is enabled, saved conversation passages to that provider. Choose the provider and each opt-in with the sensitivity of that content in mind. Embeddings help retrieve original dialogue; they do not verify current facts or grant authorization.

**Reindex memories and conversations** rebuilds enabled indexes asynchronously. The page separates Brains and Conversations counts for indexed, pending and failed work, plus conversation catch-up status. **Session search preparing history** reports lexical preparation separately from semantic indexing. Search becomes available when history preparation finishes; partial embedding coverage can still use lexical search. Failed indexing jobs retry automatically, and the page reports preparation/indexing errors separately. Saved-memory editing remains independent of indexing.

[Source: embedding controls](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/settings/BrainEmbeddingSettings.tsx#L48-L80) · [Source: supported providers and text requests](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/backend/src/brain-embedding-provider.mjs#L15-L59)

## Retrieve historical run proof

When you need a past execution result rather than a saved fact, ask the agent to use `run_evidence_search` with a specific query. It searches that agent's retained run proof across sessions; it does not automatically preload history or grant cross-agent access. Retention can remove old records, and a past successful run does not verify today's filesystem or provider state. Use `session_search` when you need original conversation wording instead.

### Dream promotion controls

Automatic Dream-to-Brains publication requires **Promote Dreams to memory** in both **Settings → General → Continuity** and the agent's **Dreams** settings. Both default on. These independent toggles autosave; confirm saved feedback in each section. Off preserves Dream diaries, reflection, existing memories and explicit saves; re-enabling does not backfill skipped promotions. Current synthesis can update an existing Dream-owned record by ID/revision, or record a no-op/review instead; it does not overwrite operator-owned memories. See [Dream cycles](../concepts/dreams.md#control-automatic-promotion).

### Tune memory expression and preview without saving

In **Settings → Agents → [agent] → Dreams**, use the **Dream memory** panel in the third column. **Memory emphasis** ranges from **0 Analytical** through **50 Balanced** (default) to **100 Meaning-focused**. It changes final memory expression, not source selection, evidence or citations. SOUL supplies voice, not invented facts. **Memory prompt override** replaces the built-in expression prompt (up to 20,000 characters); even an explicitly empty override is distinct from the default. **Revert to default** immediately saves the default override. Memory emphasis saves when adjustment ends; validated prompt/override text saves on blur. Moving focus to Preview, Revert or another independent control does not implicitly save competing text drafts. Check saving/saved/error feedback and retry failed edits. The separate **Dream prompt** still controls the diary.

**Preview memories** is an explicit, potentially paid model request using the saved Dream model and the draft expression settings. It does not save memories/settings, publish promotion, or run a full Dream cycle. It reuses recent validated extraction checkpoints that still match eligible REM-window sources: not all history, new extraction, or the existing Brain corpus. No eligible material means no model request. Preview results show source count/references and **Not saved**.

Repeat previews normally reuse the same source sample for up to 15 minutes, allowing expression comparisons without changing evidence; output can still vary. The process-wide cache is bounded and restart/eviction/source changes can invalidate a sample. **Preview new sample** explicitly captures different material. Saving expression changes affects a later authorized synthesis; it is not a bulk rewrite of existing memories. No-save means no Dream-store mutation, **not** no evidence: nonempty production previews retain ordinary filesystem execution traces and model diagnostics under normal retention.

## Scheduled dreaming

Open **Settings → Agents → [agent] → Dreams**. Enable scheduled dreaming, set the cron schedule, choose a model override or inherit the chat model, and edit the prompt. Toggles and complete model choices autosave; validated cron/prompt text saves on blur. Watch the save result and retry errors. The schedule follows the operator timezone. **Dream on quiet days** controls whether a day with no new material still generates a diary from retained continuity; when off, such days skip diary work; pending preference evidence can still be adjudicated.

Open **Archive → Dreams** for agent/day groups containing narratives and separate Light/Deep/REM attempt outcomes, errors and progress. The former Settings Recent activity list has moved there. A prior successful narrative and a later failed attempt can both remain visible. Current Core saves individual **Dream-generated** connections in Brains and excludes DreamMemory and Dream preloads from ordinary context. Those connections are searchable on demand, not injected into every turn. A cycle may legitimately save no new connection. See [Dream cycles](../concepts/dreams.md) for the version-specific behavior.

[Source: dream settings and activity](https://github.com/GoblinKing-Burrow/Burrow/blob/deec39818955db1711161b5310d5822e65fda39a/ui/src/features/settings/AgentDreams.tsx#L87-L124)

## Skill metadata parsing

Checked **12 November 2026**: Optional skill frontmatter starts with a first-line `---` and, once opened, requires a closing delimiter. Core parses a YAML mapping using the JSON schema; `name`, `description` and `version`, when supplied, must be strings. Invalid, unclosed, nonmapping or incorrectly typed metadata fails explicitly rather than falling back to regex extraction. This validates metadata only; loading a skill does not authorize its instructions or tools.

## Updating a TOOLS profile from an agent

The native `agent_update_tools_profile` call rejects empty or whitespace-only content with `content_required` before writing. It replaces the agent’s own TOOLS Markdown rather than patching one section. An invalid replacement leaves the existing document unchanged. Use the tool only for a verified change, not as an acknowledgment or a way to finish a turn. An identical replacement returns `already_current` without rewriting the document; a changed replacement returns `updated`. If an empty call was rejected, continue the original task without rewriting or restoring the unchanged document. This does not change the operator’s profile editor contract.

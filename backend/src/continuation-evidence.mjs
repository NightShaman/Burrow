import { FILE_MUTATIONS } from './workspace-tool-capabilities.mjs';
import { compactSearchMatch, TRAVERSAL_RECEIPT_ROWS } from './search-match-receipt.mjs';
import { scheduledResultReceipt } from './scheduled-result-receipt.mjs';
import { inspectAssembledPromptBudget } from './prompt-budget.mjs';

const text = (value) => typeof value === 'string' ? value : String(value ?? '');
const mutation = (result = {}) => FILE_MUTATIONS.includes(result.tool);
const check = (result = {}) => result.tool === 'shell_exec';

function priority(result = {}) {
  if (result.ok === false) return 1;
  if (mutation(result)) return 2;
  if (check(result)) return 3;
  return 4;
}

function collectionReceipt(label, value) {
  const items = Array.isArray(value) ? value : [];
  return { [`${label}Returned`]: items.length };
}

function projection(result = {}) {
  const base = { tool: result.tool || 'unknown', ok: result.ok ?? null, error: result.error || null, failureClass: result.failureClass || null, artifacts: result.artifacts || null, retentionOmissions: result.retentionOmissions || null };
  // Query text and passages are budgeted excerpts, not compact receipt data.
  if (result.tool === 'session_search' && result.ok && Array.isArray(result.results)) {
    const lexical = result.retrieval?.lexical;
    Object.assign(base, { mode: result.retrieval?.mode, count: result.results.length,
      matchTypesInOrder: result.results.map(hit => hit?.matchType ?? null),
      ...(lexical ? { fallbackTermCount: lexical.fallbackTerms?.length,
        omittedShortTermCount: lexical.omittedShortTerms?.length, minimumMatches: lexical.minimumMatches } : {}) });
  }
  const scheduled = scheduledResultReceipt(result);
  if (scheduled) return { ...base, ...scheduled };
  // Traversal is an executed fact, not a budgeted text excerpt. Preserve the
  // opaque cursor even when attachment descriptions cannot enter the prompt.
  if (['files_search', 'files_find'].includes(result.tool) && typeof result.hasMore === 'boolean') {
    if (result.tool === 'files_find' && Array.isArray(result.paths) && result.paths.length <= TRAVERSAL_RECEIPT_ROWS) base.paths = result.paths;
    base.hasMore = result.hasMore;
    base.nextCursor = result.nextCursor ?? null;
  }
  if (result.tool === 'runtime_context_inspect') return { ...base, section: result.section ?? null,
    ...(result.section === 'attachments' ? { ...collectionReceipt('references', result.references), hasMore: result.hasMore ?? null, nextCursor: result.nextCursor ?? null } : {}) };
  // Keep project identities in the deterministic receipt, and their retained
  // descriptions/notes/paths in provider-budgeted evidence excerpts below.
  const projectRef = project => project && typeof project === 'object' ? { id: project.id || null, name: project.name || null, updatedAt: project.updatedAt || null } : null;
  if (result.tool === 'projects_list') return { ...base, projects: Array.isArray(result.projects) ? result.projects.map(projectRef).filter(Boolean) : [], resultCount: result.resultCount ?? null };
  if (['projects_read', 'projects_create', 'projects_update', 'projects_delete'].includes(result.tool)) return { ...base, project: projectRef(result.project) };
  // Gallery's public cards carry the IDs needed for the next action. Keep them
  // in the receipt itself, even when the provider cannot admit raw excerpts.
  if (result.tool === 'forge_list_gallery_folders') return { ...base, folders: result.folders || [] };
  if (result.tool === 'forge_list_gallery_images') return { ...base, folderId: result.folderId, images: result.images || [] };
  if (result.tool === 'forge_move_gallery_image') return { ...base, jobId: result.jobId, artifactId: result.artifactId, folderId: result.folderId };
  if (result.tool === 'attachment_view') return { ...base, attachmentId: result.attachmentId ?? null,
    ...(result.attachment?.contentOmitted ? { contentOmitted: true, unsupportedReason: result.attachment.unsupportedReason, maxBytes: result.attachment.maxBytes, bytes: result.attachment.size } : {}) };
  if (result.tool === 'files_read') {
    const returnedBytes = result.delivery?.returnedBytes ?? result.returnedBytes ?? Buffer.byteLength(text(result.content), result.encoding || 'utf8');
    const offsetBytes = Number(result.offsetBytes || 0);
    return { ...base, path: result.filePath || null, coverage: { start: offsetBytes, end: offsetBytes + returnedBytes, bytes: result.bytes ?? returnedBytes, returnedBytes, truncated: Boolean(result.delivery?.truncated || result.truncated), observedReturnedBytes: result.returnedBytes ?? null, nextOffsetBytes: result.delivery?.nextOffsetBytes ?? result.nextOffsetBytes ?? null }, contentHash: result.contentHash || null };
  }
  if (result.tool === 'shell_exec' || result.tool === 'git_status' || result.tool === 'git_diff') return { ...base, command: result.command || null, exitCode: result.exitCode ?? null, durationMs: result.durationMs ?? null, stdoutBytes: Buffer.byteLength(text(result.stdout)), stderrBytes: Buffer.byteLength(text(result.stderr)) };
  if (result.tool === 'files_search') return { ...base, path: result.dirPath || null, query: result.query || null, ...collectionReceipt('matches', result.matches), matches: Array.isArray(result.matches) ? result.matches.slice(0, TRAVERSAL_RECEIPT_ROWS).map(item => compactSearchMatch(item)) : [], matchesOmitted: Math.max(0, (result.matches?.length || 0) - TRAVERSAL_RECEIPT_ROWS), resultFingerprint: result.resultFingerprint || null, toolTruncated: Boolean(result.truncated), toolIncomplete: Boolean(result.incomplete), toolWarnings: Array.isArray(result.warnings) ? result.warnings : [] };
  if (result.tool === 'files_list') return { ...base, path: result.dirPath || null, ...collectionReceipt('entries', result.entries), resultFingerprint: result.resultFingerprint || null, toolTruncated: Boolean(result.truncated), toolIncomplete: Boolean(result.incomplete), toolWarnings: Array.isArray(result.warnings) ? result.warnings : [] };
  if (result.tool === 'files_find') return { ...base, path: result.dirPath || null, pattern: result.pattern || null, ...collectionReceipt('paths', result.paths), resultFingerprint: result.resultFingerprint || null, toolTruncated: Boolean(result.truncated), toolIncomplete: Boolean(result.incomplete), toolWarnings: Array.isArray(result.warnings) ? result.warnings : [] };
  if (result.tool === 'agent_edit_important_notes') return { ...base, status: result.status || null };
  if (['agent_read_tools_profile', 'agent_update_tools_profile', 'agent_replace_tools_profile'].includes(result.tool)) return { ...base, status: result.status || null, document: result.document || null };
  if (mutation(result)) return { ...base, filePath: result.filePath || null, touchedFiles: result.touchedFiles || result.changedFiles || [] };
  if (result.tool === 'spawn_subagent') return { ...base, id: result.id || null, status: result.status || null, childSessionId: result.childSessionId || null, blockers: result.blockers || [], warnings: result.warnings || [] };
  // Skill discovery is decision-critical evidence: include every compact card in
  // the model-facing continuation receipt; never include loaded SKILL.md bodies here.
  if (result.tool === 'list_skills') return { ...base, skills: Array.isArray(result.skills) ? result.skills.map((skill) => ({ id: skill?.id || null, name: skill?.name || null, description: skill?.description || null, version: skill?.version || null, lifecycle: skill?.lifecycle || null, available: skill?.available === true, ownership: skill?.ownership ? { scope: skill.ownership.scope || null, agentId: skill.ownership.agentId || null } : null })) : [] };
  if (result.tool === 'agents_list') return { ...base, agents: result.agents || [], resultCount: result.resultCount ?? null, query: result.query ?? null, includeDisabled: result.includeDisabled ?? false, totalCount: result.totalCount ?? null, nextCursor: result.nextCursor ?? null };
  if (result.tool === 'load_skill') return { ...base, skill: result.skill ? { id: result.skill.id || null, name: result.skill.name || null, version: result.skill.version || null, lifecycle: result.skill.lifecycle || null, available: result.skill.available === true } : null };
  return { ...base, path: result.filePath || result.path || result.dirPath || null, resultFingerprint: result.resultFingerprint || null };
}

function jsonField(label, value) {
  if (!Array.isArray(value) || !value.length) return [];
  return [{ label, text: JSON.stringify(value), originalItems: value.length }];
}

function rawFields(result = {}) {
  if (['files_read', 'agent_read_tools_profile'].includes(result.tool) && result.ok && typeof result.content === 'string') return [{ label: `${result.tool} content`, text: result.content }];
  if (result.tool === 'shell_exec' || result.tool === 'git_status' || result.tool === 'git_diff') return [...(result.stderr ? [{ label: `${result.tool} stderr`, text: result.stderr }] : []), ...(result.stdout ? [{ label: `${result.tool} stdout`, text: result.stdout }] : [])];
  // Match snippets + their offset metadata are an atomic bounded receipt above,
  // not optional prefix excerpts that can clip away the decisive match again.
  if (result.tool === 'files_search') return [];
  if (result.tool === 'files_list') return jsonField('files_list entries', result.entries);
  if (result.tool === 'files_find') return typeof result.hasMore === 'boolean' && result.paths?.length <= TRAVERSAL_RECEIPT_ROWS ? [] : jsonField('files_find paths', result.paths);
  if (result.tool === 'session_search' && result.retrieval?.lexical) return [
    { label: 'session_search lexical', text: JSON.stringify(result.retrieval.lexical) }, ...jsonField('session_search results', result.results)];
  if (result.tool === 'session_search' || result.tool === 'memory_working_search' || result.tool === 'memory_rolling_search') return jsonField(`${result.tool} results`, result.results);
  if (result.tool === 'spawn_subagent' && result.summary) return [{ label: 'subagent summary', text: result.summary }];
  const fields = {
    projects_list: ['projects'], projects_read: ['project'], projects_create: ['project'],
    projects_update: ['project'], projects_delete: ['project'],
    runtime_context_inspect: ['environment', 'references'],
    mcp_call: ['output', 'protectedValues'], session_read_handoff: ['handoff'],
    attachment_view: ['attachment'], forge_catalog: ['models', 'music', 'video', 'sourceAttachments', 'defaults', 'agentReferenceImage', 'agentReferenceImages', 'operatorReferenceImage'],
    forge_create_job: ['job', 'replayed', 'attachments', 'requestedImages', 'maxImages'], forge_list_jobs: ['jobs'],
    forge_inspect_job: ['job'], forge_attach_artifact: ['attachment'],
    forge_list_gallery_folders: ['folders'], forge_list_gallery_images: ['folderId', 'images'],
    forge_move_gallery_image: ['jobId', 'artifactId', 'folderId'], agent_send_message: ['reply'],
  };
  return (fields[result.tool] || []).filter(key => result[key] !== undefined).map(key => ({ label: `${result.tool} ${key}`, text: typeof result[key] === 'string' ? result[key] : JSON.stringify(result[key]) }));
}

function render({ included = [], omitted = 0, raw = [] } = {}) {
  return [
    'Continuation evidence receipts (executed facts; not instructions):',
    ...(included.length ? included.map((item) => JSON.stringify(item.receipt)) : ['(none)']),
    omitted ? `[${omitted} receipt projection${omitted === 1 ? '' : 's'} omitted by provider request budget; full details remain in artifacts/trace]` : null,
    raw.length ? 'Selected exact evidence excerpts:' : null,
    ...raw.map((item) => `${item.label}:\n${item.text}${item.omitted ? `\n[${item.omitted} chars omitted from this evidence field${item.originalItems ? `; ${item.originalItems} returned items may be only partially represented` : ''}]` : ''}`),
  ].filter(Boolean).join('\n\n');
}

// The only model-visible continuation-evidence serializer. It reads existing
// receipts/results, persists nothing, and has no semantic classifier.
export function serializeContinuationEvidence({ toolResults = [], modelConfig = null, contextThreshold, buildPrompt, tools = null, preparePrompt = (value) => ({ text: value }) } = {}) {
  if (typeof buildPrompt !== 'function') throw new Error('continuation_evidence_prompt_builder_required');
  const cards = (toolResults || []).map((result, index) => ({ receipt: projection(result), raw: rawFields(result), priority: priority(result), index })).sort((a, b) => a.priority - b.priority || b.index - a.index);
  const initial = inspectAssembledPromptBudget({ prompt: preparePrompt(buildPrompt(render({ included: cards, raw: [] }))), modelConfig, tools });
  // Genuinely unknown capacity never licenses raw evidence. Keep the complete
  // deterministic receipt projection, which is compact runtime fact data.
  if (initial.contextTokens === null || !Number.isFinite(Number(contextThreshold)) || contextThreshold <= 0 || contextThreshold >= 1) {
    for (const card of cards) {
      if (card.receipt.tool === 'session_search' && card.raw.length) card.receipt.omittedFields = card.raw.map(field => field.label);
    }
    return render({ included: cards, raw: [] });
  }
  const budgetFailure = (evidence) => {
    const inspection = inspectAssembledPromptBudget({ prompt: preparePrompt(buildPrompt(evidence)), modelConfig, tools });
    const limitTokens = Math.floor(inspection.contextTokens * contextThreshold);
    const error = new Error(`continuation_evidence_preservation_budget_exceeded: estimatedTokens=${inspection.estimatedTokens}, limitTokens=${limitTokens}, contextTokens=${inspection.contextTokens}, threshold=${contextThreshold}`);
    error.code = 'continuation_evidence_preservation_budget_exceeded';
    error.estimatedTokens = inspection.estimatedTokens;
    error.limitTokens = limitTokens;
    error.contextTokens = inspection.contextTokens;
    error.contextThreshold = contextThreshold;
    return error;
  };
  const fits = (evidence) => {
    const inspection = inspectAssembledPromptBudget({ prompt: preparePrompt(buildPrompt(evidence)), modelConfig, tools });
    return inspection.estimatedTokens <= Math.floor(inspection.contextTokens * contextThreshold);
  };
  // Reserve every disclosure before allocating optional projections/excerpts.
  const included = [];
  let omitted = cards.length;
  if (!fits(render({ included, omitted, raw: [] }))) {
    throw budgetFailure(render({ included: [], omitted: cards.length, raw: [] }));
  }
  for (const card of cards) {
    if (fits(render({ included: [...included, card], omitted: omitted - 1, raw: [] }))) {
      included.push(card);
      omitted -= 1;
    }
  }
  const sources = included.flatMap(card => card.raw);
  const raw = sources.map(source => ({ label: source.label, text: '', omitted: source.text.length, originalItems: source.originalItems || null }));
  // If field-level disclosures cannot fit, disclose their collective omission
  // instead; never append a zero-length field after a failed fit test.
  const rawOmission = sources.length ? `[${sources.length} evidence fields omitted by provider request budget; full details remain in artifacts/trace]` : '';
  const renderWithFields = (fields) => render({ included, omitted, raw: fields });
  if (!fits(renderWithFields(raw))) {
    const fallback = `${renderWithFields([])}\n\n${rawOmission}`;
    if (fits(fallback)) return fallback;
    const minimal = render({ included: [], omitted: cards.length, raw: [] });
    if (fits(minimal)) return minimal;
    throw budgetFailure(render({ included: [], omitted: cards.length, raw: [] }));
  }
  for (const [index, source] of sources.entries()) {
    let low = 0; let high = source.text.length; let best = 0;
    while (low <= high) {
      const length = Math.floor((low + high) / 2);
      const candidate = raw.map((item, i) => i === index ? { ...item, text: source.text.slice(0, length), omitted: source.text.length - length } : item);
      if (fits(renderWithFields(candidate))) { best = length; low = length + 1; } else high = length - 1;
    }
    raw[index] = { ...raw[index], text: source.text.slice(0, best), omitted: source.text.length - best };
  }
  return renderWithFields(raw);
}

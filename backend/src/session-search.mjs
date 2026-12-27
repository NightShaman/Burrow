import { dialogueSnippet, dialogueTurn } from './dialogue-projection.mjs';
import { recallLexicalQuery } from './session-recall-query.mjs';
import { archiveReadCheckpoint, archiveReadTasks } from './archive-read-scope.mjs';
import { archiveReadBudget } from './postgres-archive-read.mjs';
import { isInternalContextSession, canonicalHistorySessionId } from './model-context-boundary.mjs';
import { conversationAuthority } from './conversation-authority.mjs';
import { compressionSummariesFromTranscript } from './session-compression.mjs';

// PostgreSQL owns both live entries and archive evidence when injected. Never
// supplement an empty/failed authority read from workspace JSONL exports.
export async function evidenceTranscript({ conversationStore, agentId, rootDir, sessionId, includeResetHistory = false, signal, deadline }) {
  if (!conversationStore) throw new Error('conversation_store_required');
  const authority = conversationAuthority({ store: conversationStore, agentId });
  const options = { signal, deadline };
  archiveReadCheckpoint(options);
  const [active, archives, metadata] = await archiveReadTasks([
    readOptions => authority.entriesAll(sessionId, readOptions),
    readOptions => conversationStore.listArchives({ agentId, sessionId, limit: null, ...readOptions }),
    readOptions => authority.metadata(sessionId, readOptions),
  ], options);
  const resetGeneration = Math.max(-1, ...archives.filter((archive) => archive.kind === 'reset').map((archive) => Number(archive.generation)));
  const seen = new Set(active.map((entry) => entry.id).filter(Boolean));
  const history = [];
  for (const archive of [...archives].sort((a, b) => Number(b.generation) - Number(a.generation))) {
    const resetArchive = archive.kind === 'reset' || Number(archive.generation) <= resetGeneration
      || Boolean(metadata?.resetAt && archive.createdAt <= metadata.resetAt);
    if (resetArchive && !includeResetHistory) continue;
    for (const entry of [...(archive.entries || [])].reverse()) {
      if (entry.id && seen.has(entry.id)) continue;
      if (entry.id) seen.add(entry.id);
      history.push({ ...entry, metadata: { ...entry.metadata, resetArchive } });
    }
  }
  return [...history.reverse(), ...active].sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
}

async function evidenceSessions({ conversationStore, agentId, rootDir, includeArchived = true, signal, deadline }) {
  if (!conversationStore) throw new Error('conversation_store_required');
  return (await conversationStore.listSessions({ agentId, includeArchived, signal, deadline })).filter(record => !isInternalContextSession(record)).map((record) => ({ ...record, id: record.sessionId }));
}

function normalized(value) {
  return String(value ?? '').toLowerCase();
}

function snippet(text = '', query = '', { maxChars = 240 } = {}) {
  const source = String(text || '');
  if (!source) return '';
  const q = String(query || '').trim();
  const index = q ? source.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (source.length <= maxChars) return source;
  const start = index >= 0 ? Math.max(0, index - Math.floor(maxChars / 3)) : 0;
  const end = Math.min(source.length, start + maxChars);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < source.length ? '…' : '';
  return `${prefix}${source.slice(start, end).trim()}${suffix}`;
}

function parseLimit(value, fallback = 50) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : fallback;
}

function lexicalType(exact, lexical) {
  if (!lexical) return 'source_id';
  if (exact) return 'exact_phrase';
  return lexical.fallbackTerms.length ? 'substring' : 'unfiltered';
}

function handoffMatch(h, query) {
  return queryMatch({ id: h.id, type: 'handoff', content: `${h.title}\n${h.content}\n${h.evidenceSummary}` }, query);
}

function queryMatch(entry, query) {
  if (!query) return { matches: true, score: 0 };
  const haystack = [
    entry.id,
    entry.role,
    entry.type,
    entry.visibility,
    entry.content,
    entry.metadata?.compressionSummary?.text,
  ].map(normalized).join('\n');
  const exact = normalized(query).trim();
  if (exact && exactPhrasePosition(haystack, exact) >= 0) return { matches: true, exact: true, score: 2000 };
  const { fallbackTerms: terms, minimumMatches } = recallLexicalQuery(query);
  if (!terms.length) return { matches: true, score: 0 };
  const positions = terms.map((term) => haystack.indexOf(term));
  const matchedPositions = positions.filter((position) => position >= 0);
  const matchedCount = matchedPositions.length;
  if (matchedCount < minimumMatches) return { matches: false, score: 0 };
  const allTerms = matchedCount === terms.length;
  const coverage = matchedCount / terms.length;
  const span = matchedCount > 1 ? Math.max(...matchedPositions) - Math.min(...matchedPositions) : Number.POSITIVE_INFINITY;
  const proximity = Number.isFinite(span) ? Math.max(0, 100 - Math.floor(span / 8)) : 0;
  return {
    matches: true,
    exact: false,
    score: (allTerms ? 700 : 0) + Math.round(coverage * 400) + (matchedCount * 20) + proximity,
  };
}

function exactPhrasePosition(haystack, phrase) {
  const word = character => character !== '' && (character.charCodeAt(0) > 127 || /[A-Za-z0-9_]/u.test(character));
  let at = 0;
  while ((at = haystack.indexOf(phrase, at)) >= 0) {
    const before = at > 0 ? haystack[at - 1] : '';
    const after = haystack[at + phrase.length] || '';
    if (!word(before) && !word(after)) return at;
    at += 1;
  }
  return -1;
}

export function matchesQuery(entry, query) {
  return queryMatch(entry, query).matches;
}

function recallEligible(entry) {
  if (/\b(?:no (?:recorded|prior-session) (?:decision|evidence)|available prior-session history)\b/iu.test(String(entry?.content || ''))) return false;
  return Boolean(entry.metadata?.compressionSummary) || ((entry?.type ?? 'message') === 'message'
    && ['user', 'assistant', 'agent'].includes(String(entry?.role || ''))
    && (entry?.visibility ?? 'chat') === 'chat'
    && (entry?.entersPrompt ?? true) === true);
}

// Internal ranking signal: never expose the unbounded original content or score
// in the operator response. Spread during aggregation retains this symbol.
const operatorRelevance = Symbol('operatorRelevance');

function operatorRank(left, right, query) {
  const first = left[operatorRelevance], second = right[operatorRelevance];
  // Exact content phrase outranks token co-occurrence; the lexical scorer's
  // existing 1000 exact score can be lower than its 1200+ all-term score.
  const exact = Number(Boolean(second?.exact)) - Number(Boolean(first?.exact));
  return exact || (second?.score ?? recallScore(right, query)) - (first?.score ?? recallScore(left, query))
    || String(right.ts || '').localeCompare(String(left.ts || ''));
}

function recallScore(entry, query) {
  const content = normalized(entry.metadata?.compressionSummary?.text || entry.content);
  const lexical = queryMatch(entry, query);
  const decisionLanguage = /\b(?:decid(?:e|ed|ing)|agreed|require(?:s|d)?|must|should|need(?:s|ed)?|will|won't|do not|don't|keep|remain|stay|real)\b/iu.test(content);
  const incidentalLanguage = /\b(?:fake|mock|dead code|cleanup|remove|removed)\b/iu.test(content);
  const roleWeight = entry.role === 'user' ? 5 : entry.role === 'assistant' ? 4 : entry.role === 'agent' ? 3 : 1;
  return (lexical.exact ? 1_000_000_000 : lexical.score) + (decisionLanguage ? 30 : 0) + roleWeight - (incidentalLanguage ? 15 : 0);
}

function matchesRole(entry, role) {
  if (!role || role === 'any') return true;
  if (role === 'summary') return Boolean(entry.metadata?.compressionSummary);
  return String(entry.role || '') === role;
}

function matchesSourceId(entry, sourceId) {
  if (!sourceId) return true;
  if (entry.id === sourceId) return true;
  const ids = entry.metadata?.compressionSummary?.sourceEntryIds;
  return Array.isArray(ids) && ids.includes(sourceId);
}

function compactEntry(entry, query) {
  const summary = entry.metadata?.compressionSummary || null;
  return {
    id: entry.id,
    ts: entry.ts,
    sessionId: entry.sessionId,
    type: entry.type,
    role: entry.role,
    visibility: entry.visibility,
    entersPrompt: entry.entersPrompt,
    runId: entry.runId || null,
    traceDir: entry.traceDir || null,
    contentSnippet: snippet(entry.content || summary?.text || '', query),
    compressionSummary: summary ? {
      kind: summary.kind,
      version: summary.version,
      createdAt: summary.createdAt,
      source: summary.source,
      sourceTurnCount: summary.sourceTurnCount,
      firstSummarizedEntryId: summary.firstSummarizedEntryId,
      lastSummarizedEntryId: summary.lastSummarizedEntryId,
      firstKeptEntryId: summary.firstKeptEntryId,
      latestEntryId: summary.latestEntryId,
      sourceEntryIds: Array.isArray(summary.sourceEntryIds) ? summary.sourceEntryIds : [],
      textSnippet: snippet(summary.text || '', query),
    } : null,
  };
}

// Native recall, unlike operator/CLI search, returns historical dialogue.
// Keep the original store occurrence private to ranking and window lookups.
function recalledDialogue(entry, scope, query = '', expand = false) {
  const { sessionId } = scope;
  const turn = dialogueTurn(entry, scope);
  return { ...dialogueSnippet(turn, snippet(turn.content, query), expand), sessionId,
    type: entry.metadata?.compressionSummary ? 'summary' : 'message' };
}

function parseTime(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const time = Date.parse(text);
  return Number.isNaN(time) ? null : time;
}

function matchesTime(entry, { since = null, until = null } = {}) {
  const ts = parseTime(entry?.ts);
  if (ts === null) return !since && !until;
  const after = parseTime(since);
  const before = parseTime(until);
  if (after !== null && ts < after) return false;
  if (before !== null && ts > before) return false;
  return true;
}

async function sessionMatchesForAgent({ excludeSession = null, conversationStore = null, agent = {}, role = 'any', query = '', limit = 50, includeSummaries = true, since = null, until = null, includeArchived = true } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  const records = await evidenceSessions({ conversationStore, agentId: agent.agentId, rootDir: agent.rootDir, includeArchived });
  const matches = [];
  let totalMatches = 0;
  let searchedSessionCount = 0;
  for (const record of records) {
    if (excludeSession && await excludeSession(agent.agentId, record.id)) continue;
    searchedSessionCount++;
    const result = await searchSessionEvidence({ conversationStore, agentId: agent.agentId, rootDir: agent.rootDir, sessionId: record.id, query, role, includeSummaries, limit: 200, since, until, preserveOperatorRelevance: true });
    totalMatches += result.totalMatches || 0;
    for (const entry of result.results) {
      matches.push({
        ...entry,
        agentId: agent.agentId || null,
        agentName: agent.agentName || agent.name || agent.agentId || null,
        archived: Boolean(record.archived),
        source: {
          kind: entry.compressionSummary ? 'compression_summary' : 'session_transcript',
          agentId: agent.agentId || null,
          agentName: agent.agentName || agent.name || agent.agentId || null,
          sessionId: record.id,
          currentSession: false,
          store: 'postgres',
        },
      });
    }
  }
  matches.sort((left, right) => operatorRank(left, right, query));
  return { matches: matches.slice(0, parseLimit(limit)), searchedSessionCount, totalMatches };
}

async function indexedEvidenceTranscript({ conversationStore, agentId, sessionId, query, includeResetHistory = false, signal, deadline }) {
  const candidates = []; let after = null;
  // Candidate pages bound payload transfer, without imposing a ranking cutoff.
  // Summary source-ID reports remain complete even when a query excludes them.
  do {
    const page = await conversationStore.searchEvidencePage({ agentId, sessionId, query, includeResetHistory, after, signal, deadline });
    candidates.push(...page.rows); after = page.next;
  } while (after);
  candidates.sort((a,b) => a.source_store === b.source_store
    ? Number(a.generation || 0)-Number(b.generation || 0) || Number(a.ordinal)-Number(b.ordinal)
    : a.source_store === 'live' ? 1 : -1);
  const seen = new Set(); const entries = [];
  for (const row of candidates.reverse()) {
    const entry = row.entry;
    if (entry.id && seen.has(entry.id)) continue;
    if (entry.id) seen.add(entry.id);
    entries.push(row.source_store === 'live' ? entry : { ...entry, metadata: { ...entry.metadata, resetArchive: Boolean(row.reset_archive) } });
  }
  return entries.reverse().sort((a,b) => String(a.ts || '').localeCompare(String(b.ts || '')));
}

export async function searchSessionEvidence({ conversationStore = null, agentId = null, rootDir, sessionId = 'default', query = '', role = 'any', sourceId = null, includeSummaries = true, limit = 50, since = null, until = null, preserveOperatorRelevance = false } = {}) {
  // Reset snapshots are archive-only human history. Session search may retain
  // compacted predecessors for the active conversation, but never traverses a
  // prior reset generation.
  const transcript = typeof conversationStore?.searchEvidencePage === 'function'
    ? await indexedEvidenceTranscript({ conversationStore, agentId, sessionId, query })
    : await evidenceTranscript({ conversationStore, agentId, rootDir, sessionId, includeResetHistory: false });
  const max = parseLimit(limit);
  const entries = transcript
    .filter((entry) => includeSummaries || !entry.metadata?.compressionSummary)
    .filter((entry) => matchesRole(entry, role))
    .filter((entry) => matchesSourceId(entry, sourceId))
    .filter((entry) => matchesTime(entry, { since, until }))
    .filter((entry) => matchesQuery(entry, query));
  const rankedEntries = query
    ? [...entries].sort((left, right) => preserveOperatorRelevance
      ? operatorRank(left, right, query)
      : recallScore(right, query) - recallScore(left, query) || String(right.ts || '').localeCompare(String(left.ts || '')))
    : entries;
  const selectedEntries = query ? rankedEntries.slice(0, max) : rankedEntries.slice(-max);
  const results = selectedEntries.map((entry) => ({ ...compactEntry(entry, query),
    ...(preserveOperatorRelevance ? { [operatorRelevance]: { score: recallScore(entry, query),
      exact: Boolean(query && normalized(entry.content || entry.metadata?.compressionSummary?.text).includes(normalized(query).trim())) } } : {}) }));
  const summaries = compressionSummariesFromTranscript(transcript);
  return {
    ok: true,
    sessionId,
    query: query || null,
    role,
    sourceId: sourceId || null,
    since: since || null,
    until: until || null,
    count: results.length,
    totalMatches: entries.length,
    results,
    compression: {
      summaryCount: summaries.length,
      coveredSourceEntryIds: [...new Set(summaries.flatMap((summary) => Array.isArray(summary.sourceEntryIds) ? summary.sourceEntryIds : []))],
    },
  };
}

/**
 * Read-only, lossless historical recall for one agent's own session store.
 * Callers cannot select an arbitrary agent data root. Reset snapshots remain
 * outside automatic prompt/context construction, but this explicit tool may
 * retrieve them with reset-archive provenance.
 */
async function searchAgentSessionEvidenceOwned({ conversationStore = null, continuityStore = null, toolSchemas = [], rootDir, additionalRootDirs = [], dataRoot = null, agentId = null, sessionId = 'default', query = '', scope = 'agent_sessions', role = 'any', includeSummaries = false, limit = 12, since = null, until = null, sourceId = null, sourceSessionId = null, neighborCount = 1, signal, deadline } = {}) {
  // Explicit retrieval may search reset snapshots; ordinary prompt/context never does.
  const normalizedScope = 'agent_sessions';
  const max = parseLimit(limit, 12);
  if (!conversationStore) throw new Error('conversation_store_required');
  const roots = [null];
  archiveReadCheckpoint({ signal, deadline });
  const metadataStore = { getMetadata: args => conversationStore.getMetadata({ ...args, signal, deadline }) };
  const currentSessionId = await canonicalHistorySessionId(metadataStore, { agentId, sessionId: String(sessionId || 'default') });
  if (sourceSessionId) sourceSessionId = await canonicalHistorySessionId(metadataStore, { agentId, sessionId: sourceSessionId });
  if (typeof conversationStore.searchRecallCandidates === 'function') return indexedAgentSessionEvidence({
    conversationStore, continuityStore, toolSchemas, agentId, currentSessionId, query, role, includeSummaries, limit: max, since, until, sourceId, sourceSessionId, neighborCount, signal, deadline,
  });
  const lexical = sourceId ? null : recallLexicalQuery(query);
  const sessionRecords = (await Promise.all(roots.map(async (candidateRoot) => (await evidenceSessions({ conversationStore, agentId, rootDir: candidateRoot, includeArchived: true, signal, deadline })).map((record) => ({ rootDir: candidateRoot, sessionId: record.id }))))).flat();
  const orderedSessions = [
    ...roots.map((candidateRoot) => ({ rootDir: candidateRoot, sessionId: currentSessionId })),
    ...sessionRecords.filter((record) => record.sessionId !== currentSessionId),
  ];
  const seenEntries = new Set();
  const matches = [];
  for (const candidate of orderedSessions) {
    archiveReadCheckpoint({ signal, deadline });
    if (sourceSessionId && candidate.sessionId !== sourceSessionId) continue;
    const transcript = typeof conversationStore?.searchEvidencePage === 'function'
      ? await indexedEvidenceTranscript({ conversationStore, agentId, sessionId: candidate.sessionId, query: sourceId ? '' : query, includeResetHistory: true, signal, deadline })
      : await evidenceTranscript({ conversationStore, agentId, rootDir: candidate.rootDir, sessionId: candidate.sessionId, includeResetHistory: true, signal, deadline });
    for (const entry of transcript) {
      const entryKey = JSON.stringify([candidate.rootDir, candidate.sessionId, entry.id || [entry.ts, entry.role, entry.content]]);
      if (seenEntries.has(entryKey) || !recallEligible(entry) || (!includeSummaries && entry.metadata?.compressionSummary) || !matchesRole(entry, role) || !matchesTime(entry, { since, until })) continue;
      const hit = sourceId ? null : queryMatch(entry, query);
      if (sourceId ? entry.id !== sourceId : !hit.matches) continue;
      seenEntries.add(entryKey);

      matches.push({
        ...recalledDialogue(entry, { agentId, sessionId: candidate.sessionId, ownTools: toolSchemas,
          resetArchive: Boolean(entry.metadata?.resetArchive) }, query, sourceId),
        matchType: lexicalType(hit?.exact, lexical),
        expandable: Boolean(entry.id),
        recallScore: recallScore(entry, query),
        source: {
          kind: 'session_transcript',
          sessionId: candidate.sessionId,
          currentSession: candidate.sessionId === currentSessionId,
          resetArchive: Boolean(entry.metadata?.resetArchive),
          store: 'postgres',
        },
      });
    }
  }
  matches.sort((left, right) => {
    const relevance = Number(right.recallScore || 0) - Number(left.recallScore || 0);
    if (relevance) return relevance;
    const current = Number(Boolean(right.source.currentSession)) - Number(Boolean(left.source.currentSession));
    return current || String(right.ts || '').localeCompare(String(left.ts || ''));
  });
  // Neighbors are original dialogue, not search candidates. Resolve only the
  // selected sessions so query pruning cannot turn distant matches into neighbors.
  const neighborTranscripts = new Map();
  for (const match of matches.slice(0, max)) {
    const sid = match.source.sessionId;
    if (!neighborTranscripts.has(sid)) neighborTranscripts.set(sid,
      (await evidenceTranscript({ conversationStore, agentId, sessionId: sid, includeResetHistory: true, signal, deadline }))
        .filter(entry => recallEligible(entry) && !entry.metadata?.compressionSummary));
    const dialogue = neighborTranscripts.get(sid);
    const index = dialogue.findIndex(entry => entry.id === match.id);
    const radius = Math.min(3, Math.max(0, Number(neighborCount) || 0));
    match.neighbors = index < 0 ? [] : dialogue.slice(Math.max(0, index - radius), index + radius + 1)
      .filter(entry => entry.id !== match.id).map(entry => recalledDialogue(entry, {
        agentId, sessionId: sid, ownTools: toolSchemas, resetArchive: Boolean(entry.metadata?.resetArchive) }));
  }
  const activeAgentId = String(agentId || '').trim();
  const handoffs = !sourceId && activeAgentId && continuityStore
    ? await continuityStore.list({ agentId: activeAgentId, limit: 5 })
    : [];
  const handoffMatches = handoffs
    .filter((handoff) => matchesTime({ ts: handoff.updatedAt }, { since, until }))
    .filter((handoff) => handoffMatch(handoff, query).matches)
    .map((handoff) => ({
      id: handoff.id,
      ts: handoff.updatedAt,
      sessionId: handoff.sessionId,
      type: 'handoff',
      role: 'system',
      visibility: 'local',
      entersPrompt: false,
      matchType: lexicalType(handoffMatch(handoff, query).exact, lexical),
      contentSnippet: snippet(handoff.content, query),
      handoff: { title: handoff.title, sourceRefs: handoff.sourceRefs, evidenceSummary: handoff.evidenceSummary, expiresAt: handoff.expiresAt },
      source: { kind: 'session_handoff', sessionId: handoff.sessionId, currentSession: handoff.sessionId === currentSessionId, store: 'postgres' },
      recallScore: 45 + (handoff.sessionId === currentSessionId ? 5 : 0),
    }));
  const allMatches = [...matches, ...handoffMatches];
  allMatches.sort((left, right) => {
    const relevance = Number(right.recallScore || 0) - Number(left.recallScore || 0);
    if (relevance) return relevance;
    const current = Number(Boolean(right.source.currentSession)) - Number(Boolean(left.source.currentSession));
    return current || String(right.ts || '').localeCompare(String(left.ts || ''));
  });
  const results = allMatches.slice(0, max).map(({ recallScore: _recallScore, ...entry }) => entry);
  return {
    ok: true,
    tool: 'session_search',
    query: query || null,
    retrieval: { mode: 'lexical', lexical },
    scope: normalizedScope,
    sessionId: currentSessionId,
    searchedSessionCount: orderedSessions.length,
    count: results.length,
    totalMatches: allMatches.length,
    results,
  };
}

/** One absolute owner budget spans metadata, ranking and original windows. */
export async function searchAgentSessionEvidence(options = {}) {
  const budget = archiveReadBudget(options);
  try {
    const result = await searchAgentSessionEvidenceOwned({ ...options, signal: budget.signal, deadline: budget.deadline });
    archiveReadCheckpoint(budget);
    return result;
  } finally { budget.dispose(); }
}

function recalledRow(row, agentId, ownTools, query, expand) {
  return recalledDialogue(row.entry, { agentId, sessionId: row.session_id, ownTools,
    resetArchive: Boolean(row.reset_archive) }, query, expand);
}

async function indexedAgentSessionEvidence({ conversationStore, continuityStore, toolSchemas, agentId, currentSessionId, query, role, includeSummaries, limit, since, until, sourceId, sourceSessionId, neighborCount, signal, deadline }) {
  const options = { signal, deadline };
  const found = await conversationStore.searchRecallCandidates({ agentId, query, role, includeSummaries, limit, since, until, sourceId, sourceSessionId, currentSessionId, includeResetHistory: true, ...options });
  archiveReadCheckpoint(options);
  // Query embeddings locate passages only. Original expansion remains exact and
  // never contacts a provider. Whole lexical matches retain priority for
  // names/IDs; semantic evidence precedes incidental substring fallbacks.
  let semanticRows = [];
  const enoughExact = found.rows.length >= limit && found.rows.every(row => row.lexical_exact === true);
  if (!sourceId && query && !enoughExact && conversationStore.embeddings && found.readiness?.ready !== false) {
    // Optional semantic ranking must not consume the whole lexical owner budget.
    // A provider outage returns proven keyword hits, not a failed history search.
    try {
      semanticRows = await conversationStore.embeddings.candidates({agentId,query,role,limit,since,until,sourceSessionId,includeResetHistory:true,...options,
        deadline:Math.min(deadline ?? Infinity,performance.now()+1500)});
    } catch(error) { archiveReadCheckpoint(options); }
    archiveReadCheckpoint(options);
  }
  const lexical = sourceId ? null : recallLexicalQuery(query);
  const rows = [...found.rows];
  const identityOf = row => JSON.stringify([row.session_id,row.entry?.id || [row.source_store,row.source_id,String(row.ordinal)]]);
  const identities = new Map(rows.map((row,index) => [identityOf(row),index]));
  for (const row of semanticRows) {
    const identity=identityOf(row);
    if (!identities.has(identity)) { identities.set(identity,rows.length); rows.push(row); }
    else {
      const index=identities.get(identity);
      rows[index]={...rows[index],semantic_score:row.semantic_score};
    }
  }
  const matches = rows.map((row, index) => {
    // Merged rows keep their lexical slot; appended rows are semantic only.
    const matchType = index >= found.rows.length ? 'semantic'
      : lexicalType(row.lexical_exact === true, lexical) + (row.semantic_score !== undefined ? '+semantic' : '');
    const entry = row.entry;
    return { ...recalledRow(row, agentId, toolSchemas, query, sourceId), matchType,
      expandable: Boolean(entry.id),
      _relevanceTier: row.lexical_exact === true ? 2 : row.semantic_score !== undefined ? 1 : 0,
      recallScore: row.lexical_exact === true ? Number(row.score ?? 2000)
        : row.semantic_score !== undefined ? Number(row.semantic_score) : Number(row.score ?? recallScore(entry, query)),
      ...(row.semantic_score !== undefined ? {semanticScore:Number(row.semantic_score)} : {}),
      source: { kind: 'session_transcript', sessionId: row.session_id, currentSession: row.session_id === currentSessionId, resetArchive: Boolean(row.reset_archive), store: 'postgres' },
      _occurrence: row };
  });
  const handoffs = !sourceId && agentId && continuityStore
    ? await continuityStore.list({ agentId, limit: 5, ...options }) : [];
  const handoffMatches = handoffs.filter(h => (!sourceSessionId || h.sessionId === sourceSessionId)
    && matchesTime({ ts: h.updatedAt }, { since, until })
    && handoffMatch(h, query).matches)
    .map(h => ({ id: h.id, ts: h.updatedAt, sessionId: h.sessionId, type: 'handoff', role: 'system', visibility: 'local', entersPrompt: false,
      matchType: lexicalType(handoffMatch(h, query).exact, lexical),
      contentSnippet: snippet(h.content, query), handoff: { title: h.title, sourceRefs: h.sourceRefs, evidenceSummary: h.evidenceSummary, expiresAt: h.expiresAt },
      source: { kind: 'session_handoff', sessionId: h.sessionId, currentSession: h.sessionId === currentSessionId, store: 'postgres' },
      recallScore: 45 + (h.sessionId === currentSessionId ? 5 : 0) }));
  const selected = [...matches, ...handoffMatches].sort((a,b) => (b._relevanceTier||0)-(a._relevanceTier||0)
    || b.recallScore-a.recallScore
    || Number(b.source.currentSession)-Number(a.source.currentSession)
    || String(b.ts||'').localeCompare(String(a.ts||''))).slice(0,limit);
  // A maximum of two owned archive reads execute concurrently (shared gate).
  // Each query hydrates <=6 original rows; no entriesAll/listArchives reads.
  if(found.readiness?.ready === false) for(const match of selected) {match.neighbors=[];match.neighborsReady=false;}
  await archiveReadTasks(selected.filter(x=>x._occurrence && found.readiness?.ready !== false).map(match => async readOptions => {
    const rows = await conversationStore.recallNeighbors({ agentId, sessionId: match.source.sessionId,
      sourceId: match.id, occurrence: match._occurrence, neighborCount, ...readOptions });
    match.neighbors = rows.map(row => recalledRow(row, agentId, toolSchemas));
  }), options);
  return { ok: true, tool: 'session_search', query: query || null, scope: 'agent_sessions', sessionId: currentSessionId,
    searchedSessionCount: found.searchedSessionCount, count: selected.length,
    totalMatches: Math.max(found.totalMatches, matches.length) + handoffMatches.length,
    retrieval: {mode: semanticRows.length ? 'hybrid' : 'lexical', semanticCandidates:semanticRows.length, lexical,...(found.readiness?{readiness:found.readiness}:{})},
    results: selected.map(({ recallScore: _score, _occurrence: _row, _relevanceTier: _tier, ...entry }) => entry) };
}

export async function searchBurrowSessionEvidence({ excludeSession = null, conversationStore = null, agents = [], query = '', role = 'any', limit = 50, includeSummaries = true, since = null, until = null, includeArchived = true } = {}) {
  if (!conversationStore) throw new Error('conversation_store_required');
  const max = parseLimit(limit);
  const normalizedAgents = (Array.isArray(agents) ? agents : [])
    .filter((agent) => agent && (conversationStore || agent.rootDir))
    .map((agent) => ({ ...agent, agentId: String(agent.agentId || agent.id || '').trim() || null }));
  const perAgent = await Promise.all(normalizedAgents.map((agent) => sessionMatchesForAgent({ excludeSession, conversationStore, agent, query, role, limit: max, includeSummaries, since, until, includeArchived })));
  const matches = perAgent.flatMap((result) => result.matches);
  matches.sort((left, right) => operatorRank(left, right, query));
  const results = matches.slice(0, max).map((match) => {
    const { [operatorRelevance]: _ranking, ...publicMatch } = match;
    return publicMatch;
  });
  return {
    ok: true,
    tool: 'operator_session_search',
    operatorSearch: true,
    entersPrompt: false,
    query: query || null,
    scope: 'burrow',
    role,
    since: since || null,
    until: until || null,
    agentCount: normalizedAgents.length,
    searchedSessionCount: perAgent.reduce((sum, result) => sum + Number(result.searchedSessionCount || 0), 0),
    count: results.length,
    totalMatches: perAgent.reduce((sum, result) => sum + Number(result.totalMatches || 0), 0),
    results,
  };
}

export const __test__ = { snippet, matchesTime };

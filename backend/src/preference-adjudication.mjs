import { createModelAdapter } from './model-adapter.mjs';
import { selectPreferenceSupport } from './preference-support-selection.mjs';
import { preferenceStatements, preferenceCurationIdentity, preferenceCurationReviewPrompt } from './preference-curation.mjs';
import { preferenceConversationContext, preferenceRuleReviewIdentity, preferenceRuleReviewPrompt, preferenceBaselineAsync, preferenceOperatorBaselineAt, recoverablePreferenceSignalIds, applyPreferenceUpdateAsync, parsePreferenceAdjudication, preferenceAdjudicationPrompt, preferenceLearningStateAsync, preferenceSignalsAsync, validatePreferenceAdjudication } from './preference-learning.mjs';

function text(value) { return String(value ?? '').trim(); }
const parseReview = value => { try { return JSON.parse(value); } catch { return null; } };

// Keep the runner's shared prompt budget and model-completion policies injectable.
export function createPreferenceAdjudicator({ fitsPrompt, completeTextResult }) {
  return async function adjudicatePreferencesAsync({ agentId, profileStore, metadataStore, generatedAt, modelAdapter = null, modelConfig = null, traceLogger = null, onProgress = null, cycleStore = null, sourceMessages = [] } = {}) {
    if (!profileStore?.atomicPreferenceUpdate) throw new Error('dream_profile_store_required');
    let signals = [];
    try {
      if (await profileStore.preferencesMode?.(agentId) === 'manual') return { disposition: 'manual_mode', signalCount: 0 };
      const persistedState = await metadataStore.get(`preference-learning:${agentId}`);
      const state = persistedState || await preferenceLearningStateAsync({ agentId, metadataStore });
      const retained = await preferenceSignalsAsync({ agentId, metadataStore, limit: null });
      const legacyBlocked = state.version < 2 && state.reviewedDisposition === 'operator_baseline_newer';
      const receipts = legacyBlocked && cycleStore?.listArchiveDreamCycleReceipts ? await cycleStore.listArchiveDreamCycleReceipts({ agentId }) : [];
      const recoveredSignalIds = recoverablePreferenceSignalIds({ state, receipts, signals: retained });
      const reviewed = new Set(state.reviewedSignalIds || []);
      const baseline = await preferenceBaselineAsync({ agentId, profileStore });
      const rules = typeof profileStore.preferenceRulesSnapshot === 'function' ? await profileStore.preferenceRulesSnapshot(agentId) : null;
      const currentLines = new Set(preferenceStatements(baseline?.markdown));
      const guidance = (state.guidance || []).filter(item => currentLines.has(item.text));
      const maintenanceDue = /^# (?:PREFERENCES|Operator Preferences)\s*$/imu.test(baseline?.markdown || '') && currentLines.size > 0 && (!state.lastMaintenanceAt || Date.parse(generatedAt) - Date.parse(state.lastMaintenanceAt) >= 86400_000);
      const operatorAt = preferenceOperatorBaselineAt(baseline, state);
      const sources = new Map(sourceMessages.filter(item => item.role === 'user' && item.operatorInput !== false).map(item => [item.sourceRef, item]));
      const grounded = retained.map(item => {
        // Extraction/storage time is never an original operator event date.
        const originals = (item.sourceRefs || []).map(ref => sources.get(ref));
        if (!originals.length || originals.some(source => !source)) return item;
        const dates = originals.map(source => Object.hasOwn(source, 'preferenceAt') ? source.preferenceAt : source.at);
        const dated = dates.every(value => Number.isFinite(Date.parse(value))) ? dates.sort() : [];
        return { ...item, sourceAt: dated[0] || null, sourceEndAt: dated.at(-1) || null,
          evidence: originals.map(source => ({ sourceRef: source.sourceRef, at: Object.hasOwn(source, 'preferenceAt') ? source.preferenceAt : source.at, content: source.content })),
          context: item.context?.length ? item.context : preferenceConversationContext(sourceMessages, item.sourceRefs) };
      });
      const pending = grounded.filter(item => !reviewed.has(item.id) || recoveredSignalIds.includes(item.id));
      const pendingCount = pending.length;
      if (!pendingCount && !maintenanceDue) return { disposition: 'no_new_signals', signalCount: 0 };
      const eligible = pending.filter(item => item.sourceRefs?.length && item.evidence?.length === item.sourceRefs.length && (!operatorAt || (item.sourceAt && Date.parse(item.sourceAt) > Date.parse(operatorAt))));
      const deferredSignalCount = pendingCount - eligible.length;
      const maintenance = !eligible.length && maintenanceDue;
      if (!eligible.length && !maintenance) return { disposition: 'deferred', signalCount: pendingCount, deferredSignalCount, reason: 'source_predates_operator_baseline_or_unknown' };
      const legacySupportSignalIds = state.legacySupportSignalIds || (!state.curationVersion ? grounded.filter(item => reviewed.has(item.id)).map(item => item.id) : []);
      const supported = new Set([...legacySupportSignalIds, ...(state.heldSignalIds || []), ...guidance.flatMap(item => item.signalIds || [])]);
      // Bootstrap only from retained actual evidence, never invent source dates
      // for legacy Markdown. Later cycles retain only held/current support.
      const supportSignals = grounded.filter(item => reviewed.has(item.id) && !recoveredSignalIds.includes(item.id) && supported.has(item.id));
      const audit = await metadataStore.get(`preference-audit:${agentId}`);
      const priorGuidance = (audit?.entries || []).filter(entry => entry.disposition === 'updated').flatMap(entry => entry.guidance || []);
      const promptFor = (items, history = []) => preferenceAdjudicationPrompt({ preferences: baseline?.markdown ?? '', signals: items, priorGuidance, rules, maintenance, guidance, supportSignals: history, generatedAt, operatorAt });
      // New evidence is batched oldest first. Held evidence is background support,
      // not pending work that can monopolize every batch or trigger busy loops.
      signals = [];
      for (const item of eligible.sort((a, b) => String(a.sourceAt || a.observedAt).localeCompare(String(b.sourceAt || b.observedAt)))) {
        const trial = [...signals, item];
        if (!fitsPrompt(promptFor(trial), modelConfig)) {
          if (!signals.length) return { disposition: 'deferred', pending: true, signalCount: pendingCount, reason: 'preference_evidence_exceeds_model_budget' };
          break;
        }
        signals = trial;
      }
      if (!fitsPrompt(promptFor(signals), modelConfig)) return { disposition: 'deferred', pending: true, signalCount: pendingCount, reason: 'preference_evidence_exceeds_model_budget' };
      let adapter = modelAdapter;
      if (!adapter && modelConfig?.model) adapter = createModelAdapter({ config: { ...modelConfig, temperature: 0, reasoningEffort: 'off' } });
      if (!adapter) return { disposition: 'model_unavailable', signalCount: pendingCount };
      const complete = content => completeTextResult({ content, modelAdapter: adapter, modelConfig, traceLogger, onProgress });
      const selection = await selectPreferenceSupport({ history: supportSignals, signals, preferences: baseline?.markdown || '', cursor: state.supportCursor || 0, fitsPrompt, modelConfig, promptFor, complete });
      if (!fitsPrompt(promptFor(signals, selection.support), modelConfig)) return { disposition: 'deferred', pending: true, signalCount: pendingCount, reason: 'preference_evidence_exceeds_model_budget' };
      const proposal = parsePreferenceAdjudication((await complete(promptFor(signals, selection.support))).text);
      const historyIds = new Set((Array.isArray(proposal?.changes) ? proposal.changes : []).flatMap(change => Array.isArray(change?.signalIds) ? change.signalIds : []));
      const reviewSignals = selection.support.filter(item => historyIds.has(item.id));
      const curation = { signals: [...signals, ...reviewSignals], guidance, generatedAt, rules, operatorAt, authorization: null };
      const validate = ruleAuthorization => validatePreferenceAdjudication({ proposal, signals, preferences: baseline?.markdown ?? '', rules, maintenance, ruleAuthorization, curation });
      let ruleAuthorization = null;
      let validation = validate(ruleAuthorization);
      if (validation.reason === 'rule_intent_review_required') {
        const authorization = parseReview((await complete(preferenceRuleReviewPrompt({ proposal, signals, rules }))).text);
        if (authorization?.approved !== true) return { disposition: 'review', pending: true, signalCount: pendingCount, reason: 'rule_intent_review_required', reviewReason: text(authorization?.reason) || 'RULES change needs clear standing intent and ownership.' };
        ruleAuthorization = { approved: true, identity: preferenceRuleReviewIdentity({ proposal, signals, rules }) };
        validation = validate(ruleAuthorization);
      }
      if (validation.reason === 'preference_curation_review_required') {
        const args = { proposal, signals: curation.signals, preferences: baseline?.markdown ?? '', guidance, generatedAt, rules, operatorAt };
        const reviewPrompt = preferenceCurationReviewPrompt(args);
        if (!fitsPrompt(reviewPrompt, modelConfig)) return { disposition: 'deferred', pending: true, signalCount: pendingCount, reason: 'preference_evidence_exceeds_model_budget' };
        const authorization = parseReview((await complete(reviewPrompt)).text);
        if (authorization?.approved !== true) return { disposition: 'review', pending: true, signalCount: pendingCount, reason: 'preference_curation_review_required', reviewReason: text(authorization?.reason) || 'Preference pattern or meaning is not adequately supported.' };
        curation.authorization = { approved: true, identity: preferenceCurationIdentity(args) };
        validation = validate(ruleAuthorization);
      }
      if (validation.reason === 'preference_review_required') return { disposition: 'review', pending: true, signalCount: pendingCount, reason: validation.reason, reviewReason: proposal.reviewReason };
      if (!validation.ok) return { disposition: 'rejected', signalCount: pendingCount, pending: true, reason: validation.reason || null };
      if ((proposal.holdSignalIds || []).some(id => !validation.signals.some(item => item.id === id)) ||
          !Array.isArray(proposal.discardHeldSignalIds || []) || (proposal.discardHeldSignalIds || []).some(id => ![...(state.heldSignalIds || []), ...legacySupportSignalIds].includes(id))) return { disposition: 'rejected', signalCount: pendingCount, pending: true, reason: 'preference_hold_ungrounded' };
      const update = await applyPreferenceUpdateAsync({ agentId, markdown: validation.disposition === 'noop' ? null : proposal.markdown, sourceSignals: validation.signals,
        baseline, recoveredSignalIds, legacyReviewedAt: state.lastReviewedAt, profileStore, maintenance, reviewSignals: reviewSignals.map(item => retained.find(original => original.id === item.id)), rulesBaseline: rules, ruleAmendments: validation.ruleAmendments,
        curation: { baseline: persistedState || {}, legacySupportSignalIds, supportCursor: selection.cursor, evidenceSignals: curation.signals, changes: proposal.changes || [], holdSignalIds: proposal.holdSignalIds || [], discardHeldSignalIds: proposal.discardHeldSignalIds || [] }, at: generatedAt });
      return { disposition: update.applied ? 'updated' : update.reason, signalCount: pendingCount, deferredSignalCount,
        maintenance, rulesChanged: update.rulesChanged === true, pending: !update.reviewed || pendingCount > validation.signals.length,
        heldSignalCount: update.state?.heldSignalIds?.length || 0, signalIds: validation.signals.map(item => item.id), reason: proposal.reason };
    } catch (error) { return { disposition: 'failed', pending: true, signalCount: signals.length, reason: String(error?.message || error) }; }
  };
}

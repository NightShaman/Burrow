import { proofRunKey } from './postgres-session-values.mjs';
import { isStructuredAssistantTurn } from './chat-result-metadata.mjs';
import { initialBudget } from './persistent-turn.mjs';
import { randomUUID } from 'node:crypto';
import { classifyRuntimeOutcome } from './runtime-outcome.mjs';
import { migrationLockKey } from './postgres-foundation.mjs';
import { RECOVERY_TRANSCRIPT_MAX_MESSAGES, assessInterruptedRunRecovery } from './recovery-resume-policy.mjs';
import { isDisplayChatMessage as isChatMessage } from './session-entry.mjs';
import { continuityStateStore } from './postgres-continuity-state-store.mjs';
import { continuityOwner } from './postgres-continuity-owner.mjs';

// Runtime identity is not a PID: independent hosts may reuse the same PID.
const runtimeOwner = 'runtime';
function objectiveProvenance(head, sessionId) {
 if (head?.sessionId !== sessionId) return null;
 if (head?.objectiveProvenance) return head.objectiveProvenance;
 // Older heads were written by the same claim owner before explicit stamps.
 // Only that known durable ownership protocol can establish legacy provenance.
 if (head?.ownershipProtocol !== 'postgres-session-lock-v1' || typeof head.ownerId !== 'string' || !head.ownerId || typeof head.objective !== 'string' || !head.objective.trim()
   || typeof head.runId !== 'string' || !head.runId || !Number.isSafeInteger(head.generation) || head.generation < 1) return null;
 return {kind:'continuity-head-v1',sessionId,runId:head.runId,generation:head.generation};
}

const repairsByPool = new WeakMap();
export function postgresContinuity({ store, agentId, ownerId = runtimeOwner, clock = () => new Date().toISOString() }) {
 const state = continuityStateStore(store, agentId, clock);
 const owner = continuityOwner(store.pool, ownerId);
 let repairs=repairsByPool.get(store.pool);
 if(!repairs){repairs=new Map();repairsByPool.set(store.pool,repairs);}
 const repairKey=sessionId=>JSON.stringify([agentId,sessionId]);
 ownerId = owner.id;
 const scope = sessionId => ({agentId,sessionId});
 const boundary = sessionId => migrationLockKey(`burrow-session-boundary:${JSON.stringify([agentId,sessionId])}`);
 const matches = (head,args,state='running') => head?.state===state && head.runId===String(args.runId) && Number(head.generation)===Number(args.generation) && head.ownerId===ownerId;
 // Check the current session under its row lock, not a bounded transcript
 // preview. A completed answer vetoes replay but cannot mint a missing receipt.
 async function fenceAnsweredRun(metadata, client, sessionId) {
  const { interruptedRun: manifest, recoveryQueue: queue } = metadata;
  if (queue?.status !== 'pending' || !queue.autoResume || manifest?.status !== 'interrupted'
      || !manifest.runId || manifest.sessionId !== sessionId) return metadata;
  const turns = await store.activeRunEntries({agentId, sessionId, keys:[proofRunKey(manifest)],
    visibility:'chat', transactionClient:client});
  if (!turns.some(turn => turn.runId === manifest.runId && isStructuredAssistantTurn(turn)
      && turn.metadata.terminalStatus === 'completed')) return metadata;
  const reason = 'terminal_response_already_persisted';
  return { ...metadata, interruptedRun: { ...manifest, status: 'recovered', recoveredAt: clock() },
    recoveryQueue: { ...queue, status: 'completed', autoResume: false, decision: 'skip',
      decisionReason: reason, result: reason, completedAt: clock() } };
 }
 const updateMetadata = async args => {
  await owner.ready();
  return state.update({...args, update: async (metadata,client) => {
   await owner.ready();
   const next = await args.update(metadata,client);
   return next.recoveryQueue !== metadata.recoveryQueue
    ? fenceAnsweredRun(next,client,args.sessionId) : next;
  }});
 };
 return {
  async close() { await owner.close(); },
  async saveBudget({sessionId,runId,generation},persistent) {
   await updateMetadata({...scope(sessionId),update:metadata=>{
    const head=metadata.continuityHead;
    if(!matches(head,{runId,generation}) || !head.persistent) throw Object.assign(new Error('chat_run_not_found'),{statusCode:404});
    return {...metadata,continuityHead:{...head,persistent}};
   }});
  },
  async reconcile({sessionId}) {
   const transcript=(await store.projection({...scope(sessionId),visibility:'chat',limit:RECOVERY_TRANSCRIPT_MAX_MESSAGES,predicate:isChatMessage})).filter(isChatMessage);
   const key=repairKey(sessionId), repair=repairs.get(key);
   const reconciled=await updateMetadata({...scope(sessionId),update:async (metadata,client)=>{
    metadata = await fenceAnsweredRun(metadata,client,sessionId);
    const head=metadata.continuityHead, queue=metadata.recoveryQueue;
    // A finalizer owns the session boundary throughout its callback and receipt.
    // Probe without waiting while holding the session row: a current finalizer
    // may need that row. A missing guard permits repair even with a live owner.
    const finalizing=head?.state==='finalizing' && head.ownershipProtocol==='postgres-session-lock-v1';
    const needsRepair=finalizing && repair && head.finalizationId===repair;
    const abandoned=needsRepair || (head && (finalizing || head.state==='running') && head.ownershipProtocol==='postgres-session-lock-v1' && !(await owner.alive(head.ownerId)));
    if(finalizing && (!abandoned || !(await client.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired',[boundary(sessionId)])).rows[0].acquired)) return metadata;
    const abandonedQueue=queue?.status==='running' && queue.ownershipProtocol==='postgres-session-lock-v1' && !(await owner.alive(queue.ownerId));
    if(!abandoned && !abandonedQueue)return metadata;
    // A recovery attempt is never promoted into a fresh interrupted objective.
    // If its owner disappears, preserve the original manifest and terminate the
    // same queue lineage instead of creating recovery-of-recovery work.
    if(abandonedQueue){
     if(head?.state==='completed' && head.runId===queue.claimedByRunId) return {...metadata,recoveryQueue:{...queue,status:'completed',autoResume:false,completedAt:head.completedAt},interruptedRun:{...metadata.interruptedRun,status:'recovered',recoveredByRunId:head.runId}};
     const at=clock();
     return {...metadata,recoveryQueue:{...queue,status:'failed',autoResume:false,completedAt:at,result:'recovery_owner_lost'},...(head?.runId===queue.claimedByRunId && ['running','finalizing'].includes(head.state)?{continuityHead:{...head,state:'retired',retiredAt:at,reason:'recovery_owner_lost'}}:{})};
    }
    const manifest=abandoned ? {version:1,sessionId,runId:head.runId,generation:head.generation,status:'interrupted',...(head.recoveryPolicy?{recoveryPolicy:head.recoveryPolicy}:{}),reason:head.state==='finalizing'?'terminal_finalization_abandoned':'process_lost',interruptedAt:clock(),objective:head.objective || transcript.findLast(entry=>entry.role==='user' || entry.role==='agent')?.content || null,...(objectiveProvenance(head,sessionId)?{objectiveProvenance:objectiveProvenance(head,sessionId)}:{}),pendingVerification:['Reconcile durable effects and terminal receipts before continuing.']} : metadata.interruptedRun;
    if(!manifest)return metadata;
    const assessment=['mod-follow-through','workflow-follow-through'].includes(manifest.recoveryPolicy)
     ? {action:'needs_user_input',autoResume:false,reason:manifest.recoveryPolicy==='workflow-follow-through'?'workflow_follow_through_interrupted':'mod_follow_through_interrupted',transcriptMessages:transcript.length}
     : finalizing && head.finalizationId
     ? {action:'needs_user_input',autoResume:false,reason:'terminal_receipt_requires_repair',transcriptMessages:transcript.length}
     : await assessInterruptedRunRecovery({sessionId,manifest,readChatMessages:async()=>transcript});
    return {...metadata,interruptedRun:manifest,recoveryQueue:{version:1,key:`${manifest.runId}:${manifest.generation}`,status:'pending',decision:assessment.action,decisionReason:assessment.reason,autoResume:assessment.autoResume,transcriptMessages:assessment.transcriptMessages,...(assessment.transcriptCoverage?{transcriptCoverage:assessment.transcriptCoverage}:{}),queuedAt:clock(),attempts:Number(queue?.attempts||0)},...(abandoned?{continuityHead:{...head,state:'interrupted',interruptedAt:clock()}}:{})};
   }});
   if(repair && repairs.get(key)===repair && (reconciled.continuityHead?.state!=='finalizing' || reconciled.continuityHead.finalizationId!==repair)) repairs.delete(key);
  },
  async read({sessionId}) {return (await state.read(sessionId))?.continuityHead || null;},
  async current(args) {await owner.ready();return matches(await this.read(args),args);},
  async claim({sessionId,runId,persistentHours,objective=null,expectedResetGeneration,expectedFollowThroughOrigin,chatInputId,recoveryPolicy=null,requireRecoveryClaim=false,foregroundChat=false,signal=null}) {
   signal?.throwIfAborted();
   await this.reconcile({sessionId});
   let result;
   await updateMetadata({...scope(sessionId),update:async (metadata,client)=>{
    if(expectedResetGeneration!==undefined && Number(metadata.resetGeneration||0)!==expectedResetGeneration) throw Object.assign(new Error('chat_input_generation_conflict'),{statusCode:409});
    if (expectedFollowThroughOrigin) {
      const { rows } = await client.query('SELECT created_at FROM conversation_sessions WHERE agent_id=$1 AND session_id=$2', [agentId, sessionId]);
      const origin = expectedFollowThroughOrigin;
      if (metadata.archived || metadata.deleted || String(metadata.conversationId || sessionId) !== origin.conversationId
        || (!rows[0]?.created_at ? null : `${Number(metadata.resetGeneration || 0)}:${new Date(rows[0].created_at).toISOString()}`) !== origin.resetIdentity) throw new Error('mod_follow_through_origin_changed');
    }
    if(chatInputId){
     const input=await client.query("SELECT i.status,i.generation,i.cancel_requested,(h.held AND h.generation=i.generation) AS held FROM chat_inputs i LEFT JOIN chat_input_sessions h USING(agent_id,session_id) WHERE i.id=$1 AND i.agent_id=$2 AND i.session_id=$3 AND i.run_id=$4",[chatInputId,agentId,sessionId,runId]);
     if(!input.rows[0] || input.rows[0].status!=='running' || Number(input.rows[0].generation)!==Number(metadata.resetGeneration||0) || input.rows[0].held || input.rows[0].cancel_requested) throw Object.assign(new Error('chat_input_not_admitted'),{statusCode:409});
    }
    const prior=metadata.continuityHead;
    // Never infer remote owner death from local PID state. Recovery must explicitly close it.
    const recovery=metadata.recoveryQueue;
    const recoveryBusy=recovery?.status==='running' && (recovery.ownerId!==ownerId || recovery.claimedByRunId!==runId);
    const ownsCurrentRecovery=recovery?.status==='running' && recovery.ownerId===ownerId && recovery.claimedByRunId===String(runId);
    if(requireRecoveryClaim && (!ownsCurrentRecovery || metadata.interruptedRun?.status!=='interrupted')) throw new Error('recovery_manifest_required');
    const uncertain=recoveryBusy || prior?.state==='finalizing' || (prior?.state==='running' && prior.ownerId!==ownerId);
    if(uncertain){result={...prior,current:false,reason:'active_or_abandoned_owner_requires_reconciliation'};return metadata;}
    if(foregroundChat && !chatInputId){
     signal?.throwIfAborted();
     // An explicit new foreground turn ends an empty Stop hold. Do this under
     // the same session lock as submissions, Stop, reset and the new run head:
     // existing queued/held/running work must never be resumed or overtaken.
     const pending=await client.query(`SELECT 1 FROM chat_inputs WHERE agent_id=$1 AND session_id=$2
      AND generation=$3 AND intent='queue_next' AND status IN ('queued','held','running') LIMIT 1`,
     [agentId,sessionId,Number(metadata.resetGeneration||0)]);
     if(pending.rowCount) throw Object.assign(new Error('chat_session_busy_use_explicit_intent'),{statusCode:409});
     signal?.throwIfAborted();
     await client.query('UPDATE chat_input_sessions SET held=FALSE WHERE agent_id=$1 AND session_id=$2 AND generation=$3 AND held',
      [agentId,sessionId,Number(metadata.resetGeneration||0)]);
     signal?.throwIfAborted();
    }
    const head={version:1,sessionId,ownerId,ownershipProtocol:'postgres-session-lock-v1',objective,...(['scheduled-task','group-chat','mod-follow-through','workflow-follow-through'].includes(recoveryPolicy)?{recoveryPolicy}:{}),processId:process.pid,generation:Number(prior?.generation||0)+1,runId:String(runId),latestRunId:prior?.latestRunId||metadata.lastRunId||null,state:'running',claimedAt:clock(),completedAt:null};
    if(requireRecoveryClaim) {
      if(prior?.persistent && prior.runId===metadata.interruptedRun.runId) head.persistent=prior.persistent;
    } else if(persistentHours!=null) head.persistent=initialBudget(persistentHours,head.claimedAt);
    const recoveryManifest=metadata.interruptedRun?.status==='interrupted' && (recovery?.status==='pending' || ownsCurrentRecovery)
     ? metadata.interruptedRun : null;
    if (typeof objective === 'string' && objective.trim()) head.objectiveProvenance={kind:'continuity-claim-v1',sessionId,runId:String(runId),generation:head.generation};
    result={...head,current:true,recoveryManifest};
    return {...metadata,continuityHead:head,...(chatInputId && recovery?.status==='pending' && !recovery.autoResume ? {recoveryQueue:{...recovery,status:'running',claimedByRunId:String(runId),manualInputId:chatInputId,ownerId,ownershipProtocol:'postgres-session-lock-v1',autoResume:false}} : {})};
   }});return result;
  },
  async interrupt(args) {
   let manifest;
   const transcript=(await store.projection({...scope(args.sessionId),visibility:'chat',limit:RECOVERY_TRANSCRIPT_MAX_MESSAGES,predicate:isChatMessage})).filter(isChatMessage);
   const saved=await updateMetadata({...scope(args.sessionId),update:async metadata=>{
    const head=metadata.continuityHead;
    manifest={version:1,sessionId:args.sessionId,runId:args.runId,generation:args.generation,status:'interrupted',reason:args.reason,interruptedAt:clock(),objective:args.objective||null,lastCompletedStep:args.lastCompletedStep||null,pendingVerification:args.pendingVerification||[],changedFiles:args.changedFiles||[],traceRef:args.traceRef||null};
    if(!['running','finalizing'].includes(head?.state) || head.ownerId!==ownerId || head?.runId!==String(args.runId) || (args.generation!=null && Number(head.generation)!==Number(args.generation))) return metadata;
    manifest={...manifest,runId:head.runId,generation:head.generation,objective:head.objective || manifest.objective,...(objectiveProvenance(head,args.sessionId)?{objectiveProvenance:objectiveProvenance(head,args.sessionId)}:{}),...(head.recoveryPolicy?{recoveryPolicy:head.recoveryPolicy}:{})};
    const assessment=await assessInterruptedRunRecovery({sessionId:args.sessionId,manifest,readChatMessages:async()=>transcript});
    if(head.recoveryPolicy==='scheduled-task') { manifest.recoveryPolicy=head.recoveryPolicy; assessment.autoResume=false; assessment.action='needs_user_input'; assessment.reason='scheduled_task_requires_explicit_retry'; }
    return {...metadata,interruptedRun:manifest,recoveryQueue:{version:1,key:`${args.runId}:${args.generation ?? 'unknown'}`,status:'pending',decision:assessment.action,decisionReason:assessment.reason,transcriptMessages:assessment.transcriptMessages,...(assessment.transcriptCoverage?{transcriptCoverage:assessment.transcriptCoverage}:{}),autoResume:assessment.autoResume,queuedAt:manifest.interruptedAt,attempts:0},continuityHead:{...head,state:'interrupted',interruptedAt:manifest.interruptedAt}};
   }});return saved.interruptedRun?.runId===manifest.runId && saved.interruptedRun.generation===manifest.generation ? saved.interruptedRun : manifest;
  },
  async pending({limit=100,onReconcileFailure=error=>console.warn('continuity_reconciliation_failed',error?.code || error?.name)}={}) {
   const blocked=new Set();
   for(const session of await state.sessions()) {
    try { await this.reconcile({sessionId:session.sessionId}); }
    catch(error) { blocked.add(session.sessionId); onReconcileFailure(error); }
   }
   const sessions=(await state.sessions({pending:true,limit})).filter(session=>!blocked.has(session.sessionId));
   // Pending queues from earlier versions may predate the answer fence.
   const eligible = [];
   for (const {sessionId} of sessions) {
    try {
     const checked = await updateMetadata({...scope(sessionId),update:(metadata,client)=>fenceAnsweredRun(metadata,client,sessionId)});
     eligible.push({sessionId,...checked});
    } catch (error) { onReconcileFailure(error); }
   }
   return eligible.map(session=>({sessionId:session.sessionId,manifest:session.interruptedRun,continuation:session.recoveryQueue})).filter(item=>item.manifest?.status==='interrupted' && item.continuation?.autoResume && item.continuation.status==='pending').sort((a,b)=>String(a.continuation.queuedAt).localeCompare(String(b.continuation.queuedAt))).slice(0,limit);
  },
  async claimRecovery({sessionId,recoveryRunId}) {
   let result={ok:false};
   await updateMetadata({...scope(sessionId),update:async (metadata,client)=>{
    metadata = await fenceAnsweredRun(metadata,client,sessionId);
    const queue=metadata.recoveryQueue,manifest=metadata.interruptedRun;
    if(['scheduled-task','group-chat'].includes(manifest?.recoveryPolicy) || ['running','finalizing'].includes(metadata.continuityHead?.state) || !manifest || !queue?.autoResume || queue.status!=='pending')return metadata;
    const continuation={...queue,status:'running',ownershipProtocol:'postgres-session-lock-v1',claimedAt:clock(),claimedByRunId:recoveryRunId,ownerId,attempts:Number(queue.attempts||0)+1};
    result={ok:true,manifest,continuation};return {...metadata,recoveryQueue:continuation};
   }});return result;
  },
  async completeRecovery({sessionId,recoveryRunId,ok,result}) {
   let outcome={ok:false,stale:true};
   await updateMetadata({...scope(sessionId),update:metadata=>{
    const queue=metadata.recoveryQueue;
    if(queue?.status!=='running' || queue.claimedByRunId!==recoveryRunId || queue.ownerId!==ownerId)return metadata;
    const continuation={...queue,status:ok?'completed':'failed',autoResume:false,completedAt:clock(),result};outcome={ok:true,stale:false,continuation};
    return {...metadata,recoveryQueue:continuation,...(ok&&metadata.interruptedRun?{interruptedRun:{...metadata.interruptedRun,status:'recovered',recoveredByRunId:recoveryRunId,recoveredAt:continuation.completedAt}}:{})};
   }});return outcome;
  },
  async retire({sessionId,runId,generation=null,reason='cancellation_deadline_exceeded',objective=null,recovery=false}) {
   return owner.guard(async () => {
    let outcome={ok:false,stale:true};
    await updateMetadata({...scope(sessionId),update:metadata=>{
     const head=metadata.continuityHead;
     if(head?.state!=='running' || head.ownerId!==ownerId || head.runId!==String(runId) || (generation!=null && Number(head.generation)!==Number(generation))) return metadata;
     const at=clock();
     if(recovery){
      const queue=metadata.recoveryQueue;
      const continuation=queue?.status==='running' && queue.claimedByRunId===String(runId) && queue.ownerId===ownerId
       ? {...queue,status:'failed',autoResume:false,completedAt:at,result:reason}
       : queue;
      outcome={ok:true,stale:false,head:{...head,state:'retired',retiredAt:at,reason},continuation};
      return {...metadata,continuityHead:outcome.head,recoveryQueue:continuation};
     }
     const manifest={version:1,sessionId,runId:String(runId),generation:head.generation,status:'interrupted',reason,interruptedAt:at,objective:head.objective||objective||null,...(objectiveProvenance(head,sessionId)?{objectiveProvenance:objectiveProvenance(head,sessionId)}:{}),...(head.recoveryPolicy?{recoveryPolicy:head.recoveryPolicy}:{}),lastCompletedStep:null,pendingVerification:['Reconcile durable effects and terminal receipts before continuing.'],changedFiles:[],traceRef:null};
     const continuation={version:1,key:`${manifest.runId}:${manifest.generation}`,status:'pending',decision:'needs_user_input',decisionReason:reason,transcriptMessages:0,autoResume:false,queuedAt:at,attempts:0};
     outcome={ok:true,stale:false,head:{...head,state:'retired',retiredAt:at,reason},manifest,continuation};
     return {...metadata,continuityHead:outcome.head,interruptedRun:manifest,recoveryQueue:continuation};
    }});
    return outcome;
   }, boundary(sessionId));
  },
  async commit(args) {
   const finalizationId=randomUUID();
   let claimed=false;
   try { return await owner.guard(async () => {
   let head;
   const isFinalization=(candidate,status)=>matches(candidate,args,status) && candidate.finalizationId===finalizationId;
   try {
    await updateMetadata({...scope(args.sessionId),update:metadata=>{
     head=metadata.continuityHead;
     if(!matches(head,args))return metadata;
     claimed=true;head={...head,state:'finalizing',finalizationId,finalizationStartedAt:clock()};return {...metadata,continuityHead:head};
    }});
   } catch(error) {
    // Do not start the callback unless the exact fence transition is durable.
    head=await this.read(args);
    if(!isFinalization(head,'finalizing'))throw error;
   }
   if(!claimed)return {ok:false,stale:true,head,value:null};
   let value;
   try {value=typeof args.commit==='function'?await args.commit(head):null;}
   catch(error){await this.interrupt({...args,reason:'terminal_finalization_failed'});throw error;}
   const at=clock();
   for(let attempt=0; ; attempt++) {
    let completed=false,completionEvent=null;
    try {
     await updateMetadata({...scope(args.sessionId),update:async (metadata,client)=>{
      head=metadata.continuityHead;
      if(!isFinalization(head,'finalizing'))return metadata;
      // Only transactional receipt writes can be retried; never re-enter commit().
      if (args.onCompleted) completionEvent = await args.onCompleted(client,value,at);
      head={...head,state:'completed',latestRunId:String(args.runId),completedAt:at};completed=true;
      const manualRecovery=metadata.recoveryQueue?.manualInputId && metadata.recoveryQueue.claimedByRunId===String(args.runId);
      const recovered=classifyRuntimeOutcome(value || {}).ok;
      return {...metadata,continuityHead:head,completedAt:at,retentionEligibleAt:at,...(manualRecovery ? {
       recoveryQueue:{...metadata.recoveryQueue,status:recovered?'completed':'failed',autoResume:false,completedAt:at,result:value?.decision || (recovered?'completed':'failed')},
       ...(recovered && metadata.interruptedRun ? {interruptedRun:{...metadata.interruptedRun,status:'recovered',recoveredByRunId:String(args.runId)}} : {})} : {})};
     }});
     return {ok:completed,stale:!completed,head,value,completionEvent};
    } catch(error) {
     // Read under the same guard before retrying a possibly committed receipt.
     // If retries exhaust, reconciliation can retire this head for manual repair
     // once the guard is gone, without ever rerunning the terminal effects.
     head=await this.read(args);
     if(completed && isFinalization(head,'completed'))return {ok:true,stale:false,head,value,completionEvent};
     if(attempt || owner.lost || !isFinalization(head,'finalizing'))throw error;
    }
   }
   }, boundary(args.sessionId)); }
   catch(error) {
    if(claimed) repairs.set(repairKey(args.sessionId),finalizationId);
    throw error;
   }
  },
 };
}

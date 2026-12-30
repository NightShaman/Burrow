import { MINION_HARNESSES } from './minion-harnesses.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';

const nonblank = value => typeof value === 'string' && Boolean(value.trim());
const deny = () => { throw new Error('mod_calling_thread_evidence_unavailable'); };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const threadPrefix = 'calling-thread-v1:';
export function redactThreadRefs(text, replacement) {
  return text.replace(/calling-thread-v1:[0-9a-f-]{36}/gi, replacement);
}

// Routing metadata is not a grant. The host requires an effective capability;
// storage checks live operator authority at capture, admission and claim read.
export function callingThreadScope({ connection, action, agentId, sessionId }) {
  const ownerModId = connection?.mod?.id;
  const host = connection?.mod?.host;
  const route = host?.callingThreadRoute;
  if (!nonblank(ownerModId) || connection.transport !== 'mod' || connection.id !== `mod.${ownerModId}` ||
      host?.supportsCallingThreadEvidence !== true || !nonblank(route?.tool) || action.mcpToolName !== route.tool ||
      !nonblank(route.settingPrefix) || !nonblank(route.resourceField)) return;
  const args = action.mcpArguments;
  const resourceId = args?.[route.resourceField];
  if (!nonblank(args?.requestId) || !nonblank(resourceId)) return;
  const scopeId = createHash('sha256').update(JSON.stringify([['agent', agentId, sessionId], args.requestId])).digest('hex');
  return { ownerModId, scopeId, resourceId, settingName: route.settingPrefix + scopeId };
}

export function threadViewId(ownerModId, ref) {
  if (!nonblank(ownerModId) || typeof ref !== 'string' || !ref.startsWith(threadPrefix)) deny();
  const id = ref.slice(threadPrefix.length);
  if (!uuid.test(id)) deny();
  return id;
}

export function threadAssignmentReader(modStoreFactory) {
  return async ({ ownerModId, settingName, key, task }) => {
    if (!nonblank(settingName)) deny();
    const record = await modStoreFactory(ownerModId).get(settingName);
    if (!record) deny();
    const binding = record.callingThreadAssignments;
    if (binding?.version !== 1 || !Array.isArray(binding.workers) || typeof task !== 'string') deny();
    const matches = binding.workers.filter(worker => worker?.idempotencyKey === key);
    if (matches.length !== 1 || matches[0].taskSha256 !== createHash('sha256').update(task).digest('hex')) deny();
    return { ...matches[0], scopeId: binding.scopeId, resourceId: binding.resourceId, ref: record.callingThreadEvidenceRef };
  };
}

export async function authorizeThreadJob({ ref, ownerModId, key, payload, db, readAssignment }) {
  const id = threadViewId(ownerModId, ref);
  if (typeof key !== 'string' || !key.trim() || key.length > 256 || !db?.describeThreadView || !readAssignment ||
      !MINION_HARNESSES.includes(payload.harness)) deny();
  const row = await db.describeThreadView(ownerModId, id);
  if (!row || !row.resourceId || !row.scopeId) deny();
  const grant = await readAssignment({ ownerModId, settingName: row.settingName, key, task: payload.task });
  if (!grant || grant.scopeId !== row.scopeId || grant.resourceId !== row.resourceId || grant.ref !== ref ||
      grant.idempotencyKey !== key || !isDeepStrictEqual(grant.target, payload.target) ||
      ['executionHostId','harness','model','connectionId','reasoningEffort'].some(k => grant[k] !== payload[k])) deny();
  return { id, ownerModId, scopeId: row.scopeId, resourceId: row.resourceId };
}

export async function workerThreadView({ ownerModId, key, payload, jobId, claimToken, db, readAssignment }) {
  if (!db?.readClaim || !db.readThreadView ||
      !uuid.test(jobId) || !uuid.test(claimToken)) deny();
  const job = await db.readClaim(jobId, { ownerModId, idempotencyKey: key, claimToken });
  if (!job || job.id !== jobId || job.ownerModId !== ownerModId || job.idempotencyKey !== key ||
      !isDeepStrictEqual(job.payload, payload)) deny();
  const binding = await authorizeThreadJob({ ref: payload.callingThreadEvidenceRef, ownerModId, key, payload, db, readAssignment });
  const view = await db.readThreadView({ ...binding, jobId, claimToken, key });
  if (!view) deny();
  return view;
}

import path from 'node:path';

function hasParentTrace(entries) {
  return entries.some(({name})=>/^(?:events(?:-stream)?|router|model|tool-calls|memory|verifier)\.jsonl$/u.test(name)
    || ['summary.json','trace.json','terminal.json'].includes(name)
    || /(?:summary|answer|result|final).*\.(?:md|txt)$/iu.test(name));
}

// A lone subagents directory can be a flat child or a session run's
// collection. Prefer a nested child named artifacts for ambiguous receipts.
async function hasChildEvidence(dir,sources) {
  const entries = await sources.entries(dir);
  const isEvidence = item=>item.isFile() && ['receipt.json','model-events.jsonl','model-recovery.jsonl'].includes(item.name);
  if (entries.some(isEvidence)) return true;
  // A child named subagents may itself own only a child collection.
  // Consume marker/id pairs so a session run named subagents stays distinct.
  if (entries.some(item=>item.isDirectory() && item.name==='subagents')) {
    const collection = path.join(dir,'subagents');
    for (const child of await sources.entries(collection)) {
      if (child.isDirectory() && await hasChildEvidence(path.join(collection,child.name),sources)) return true;
    }
  }
  if (!entries.some(item=>item.isDirectory() && item.name==='artifacts')) return false;
  const files = await sources.entries(path.join(dir,'artifacts'));
  return files.length > 0 && files.every(item=>item.isFile() && !isEvidence(item));
}

export async function flatChildren(entries,base,sources) {
  if (hasParentTrace(entries.filter(item=>item.isFile()))) return true;
  const items = await sources.entries(base);
  return items.every(item=>item.isDirectory()) && (
    items.some(item=>!['artifacts','subagents'].includes(item.name))
    || (items.some(item=>item.name==='subagents') && await hasChildEvidence(path.join(base,'subagents'),sources))
    || (items.some(item=>item.name==='artifacts') && await hasChildEvidence(path.join(base,'artifacts'),sources)));
}

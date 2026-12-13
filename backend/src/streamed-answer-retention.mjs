const MINIMUM_STREAM_OVERLAP = 16;

// Keep the exact streamed prefix not already represented at the end of the
// terminal answer. This mirrors the chat UI helper and preserves whitespace.
export function trimStreamedAnswer(streamedAnswer, finalAnswer) {
  const limit = Math.min(streamedAnswer.length, finalAnswer.length);
  if (limit < MINIMUM_STREAM_OVERLAP) return streamedAnswer;
  const pattern = finalAnswer.slice(0, limit);
  const prefixes = new Uint32Array(limit);
  for (let index = 1, matched = 0; index < limit; index += 1) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = prefixes[matched - 1];
    if (pattern[index] === pattern[matched]) matched += 1;
    prefixes[index] = matched;
  }
  let overlap = 0;
  for (let index = streamedAnswer.length - limit; index < streamedAnswer.length; index += 1) {
    while (overlap > 0 && (overlap === limit || streamedAnswer[index] !== pattern[overlap])) overlap = prefixes[overlap - 1];
    if (streamedAnswer[index] === pattern[overlap]) overlap += 1;
  }
  return overlap >= MINIMUM_STREAM_OVERLAP ? streamedAnswer.slice(0, streamedAnswer.length - overlap) : streamedAnswer;
}

export function retainedStreamMetadata({ streamedAnswer, finalAnswer, thoughts = [], status = 'complete', runId = 'run' } = {}) {
  const metadata = {};
  const answer = String(finalAnswer || '');
  const streamed = String(streamedAnswer || '');
  if ((status !== 'complete' || answer) && streamed.trim() && answer !== streamed) {
    const retained = trimStreamedAnswer(streamed, answer);
    if (retained) metadata.streamedAnswer = retained;
  }
  const comparable = value => String(value || '').trim().replace(/\s+/g, ' ');
  const items = (Array.isArray(thoughts) ? thoughts : [])
    .map((item, index) => ({ id: `${runId}:thought:${index + 1}`, text: item.text, ts: item.ts || new Date().toISOString(), ...(Number.isFinite(item.modelCall) ? { modelCall: item.modelCall } : {}), status: status === 'complete' ? 'complete' : 'streaming' }))
    .filter(item => typeof item.text === 'string' && item.text && (!answer || comparable(item.text) !== comparable(answer)));
  if (items.length) metadata.progress = { status, items };
  return metadata;
}

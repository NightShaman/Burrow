// Request-local attestation: only the canonical budget projector may replace an
// exact transcript with a compacted/steered one. Snapshot values so mutation
// after preparation cannot authorize a different replay.
const replayPreparations = new WeakMap();
// Slot identity controls the *next* refresh. It is intentionally non-enumerable
// in a provider message; include it by position in the local proof only.
function transcript(messages) {
  const anchors = messages?.map(message => {
    const metadata = message?.metadata;
    return metadata?.providerMessageSource
      ? [metadata.providerMessageSource, metadata.steeringId, metadata.providerSpeaker] : null;
  });
  return { messages, anchors };
}
export const replaySnapshot = messages => JSON.stringify(transcript(messages));
const replaySource = ({ baseMessages, toolCalls, toolResults }) =>
  JSON.stringify({ base: transcript(baseMessages), toolCalls, toolResults });

export function hasReplayPreparation(messages) {
  return replayPreparations.has(messages);
}
export function isPreparedPoolReplay(messages, source) {
  const proof = replayPreparations.get(messages);
  return Boolean(proof && proof.source === replaySource(source) && proof.messages === replaySnapshot(messages));
}
export function attestPreparation(result, source) {
  replayPreparations.set(result.messages, { source: replaySource(source), messages: replaySnapshot(result.messages) });
  return result;
}

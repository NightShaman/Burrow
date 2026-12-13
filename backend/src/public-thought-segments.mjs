// Public transport deltas only. Never pass provider replay/private reasoning.
// The state is incremental so durable paging and live consumers use one rule.
export function createPublicThoughtState() {
  return { modelCall: undefined, thought: [], segments: [] };
}
export function retainPublicThoughtDelta(state, event) {
  if (event.modelCall !== undefined && event.modelCall !== state.modelCall) {
    state.thought = [];
    state.modelCall = event.modelCall;
  }
  if (event.type !== 'thought' || typeof event.delta !== 'string') return state;
  state.thought.push(event.delta);
  const modelCall = Number.isSafeInteger(state.modelCall) && state.modelCall >= 0 ? state.modelCall : null;
  if (state.segments.at(-1)?.modelCall !== modelCall) state.segments.push({ modelCall, text: '' });
  state.segments.at(-1).text += event.delta;
  if (event.thoughtPartial === true) state.segments.at(-1).thoughtPartial = true;
  return state;
}

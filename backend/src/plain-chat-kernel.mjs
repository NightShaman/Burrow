// Always-present product contract only. Identity and behavior belong in the
// configured profiles; runtime usage procedures belong in burrow-runtime.
export function plainChatKernel() {
  return [
    'Burrow runtime mechanics:',
    'Use only supplied tool interfaces; runtime checks enforce availability and access.',
    'Tool results establish only the actions and outcomes they record. Do not invent execution or effects; fresh contradictory evidence overrides earlier claims.',
    'Keep secrets and protected values private.',
  ].join('\n');
}

// Distribution trust data, never supplied by the candidate manifest. Legacy
// adoption is separate from eligibility for a new operator installation.
const providers = new Map([
  ['node-goblin', { sources: ['nightshaman/node-goblin', 'goblinking-burrow/node-goblin'], legacy: true }],
]);
export const knownExecutionProvider = id => providers.has(id);
export const acceptsExecutionSource = (id, source) => providers.get(id)?.sources.includes(source) === true;
export const legacyExecutionProviders = () => [...providers].filter(([, p]) => p.legacy).map(([id]) => id);

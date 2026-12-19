// One tokenizer for SQL bindings, transcript/handoff matching and tool evidence.
export function recallLexicalQuery(query) {
  const phrase = String(query || '').toLowerCase().trim();
  const tokens = [...new Set(phrase.match(/[a-z0-9][a-z0-9._-]*/gu) || [])];
  const fallbackTerms = tokens.filter(term => term.length >= 3);
  return { phrase, fallbackTerms, omittedShortTerms: tokens.filter(term => term.length < 3),
    minimumMatches: Math.min(2, fallbackTerms.length) };
}

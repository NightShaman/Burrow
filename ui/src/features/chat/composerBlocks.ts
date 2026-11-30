export type ComposerBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string; language: string };

// Recognize conventional pasted language headers, not arbitrary first-line prose.
// Everything else after the opening ticks is code, including a same-line sentence.
const languageHeader =
  /^(?:text|txt|plaintext|plain|markdown|md|mdx|js|jsx|javascript|ts|tsx|typescript|json|jsonc|html|xml|svg|css|scss|sass|less|py|python|bash|sh|shell|zsh|fish|powershell|ps1|ps|bat|cmd|sql|yaml|yml|toml|ini|conf|config|env|dotenv|dockerfile|docker|makefile|make|diff|patch|c|h|cpp|c\+\+|csharp|cs|c#|java|kotlin|kt|go|rust|rs|ruby|rb|php|swift|r|lua|perl|pl|vue|svelte|graphql|gql|http|log|logs)$/iu;

/** Project a Markdown edit and its actual insertion endpoint into native fields. */
export function parseComposerEdit(source: string, position = source.length) {
  const value = source.replace(/\r\n?/gu, '\n');
  const offset = source.slice(0, position).replace(/\r\n?/gu, '\n').length;
  const blocks: ComposerBlock[] = [];
  let caret: { block: number; offset: number } | undefined;
  const opening = /^ {0,3}(`{3,})([^\n`]*)$/gmu;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = opening.exec(value))) {
    if (match.index < cursor) continue;
    let before = value.slice(cursor, match.index);
    if (before.endsWith('\n')) before = before.slice(0, -1);
    if (!caret && offset < match.index)
      caret = { block: blocks.length, offset: Math.min(before.length, offset - cursor) };
    blocks.push({ kind: 'text', text: before });
    const header = match[2];
    const language = languageHeader.test(header.trim()) ? header.trim() : '';
    const bodyStart = match.index + match[0].length;
    const hasNewline = value[bodyStart] === '\n';
    const contentStart = bodyStart + (hasNewline ? 1 : 0);
    const closing = new RegExp('^ {0,3}`{' + match[1].length + ',}[ \\t]*$', 'gmu');
    closing.lastIndex = contentStart;
    const end = hasNewline ? closing.exec(value) : null;
    const prefix = header && !language ? header + (hasNewline ? '\n' : '') : '';
    let text = prefix + value.slice(contentStart, end?.index ?? value.length);
    // One newline belongs to the closing delimiter, not the editable code.
    if (end && text.endsWith('\n')) text = text.slice(0, -1);
    if (!caret && (!end || offset < end.index)) {
      const codeOffset =
        offset < contentStart
          ? prefix
            ? offset - (bodyStart - header.length)
            : 0
          : prefix.length + offset - contentStart;
      caret = { block: blocks.length, offset: Math.max(0, Math.min(text.length, codeOffset)) };
    }
    blocks.push({ kind: 'code', text, language });
    cursor = end ? end.index + end[0].length : value.length;
    if (value[cursor] === '\n') cursor++;
    if (!caret && offset < cursor) caret = { block: blocks.length, offset: 0 };
    opening.lastIndex = cursor;
    if (!end) break;
  }
  if (!caret) caret = { block: blocks.length, offset: Math.max(0, offset - cursor) };
  blocks.push({ kind: 'text', text: value.slice(cursor) });
  return { blocks, caret };
}

/** Markdown remains the persisted draft and wire format; the editor only projects it. */
export function parseComposerBlocks(source: string): ComposerBlock[] {
  return parseComposerEdit(source).blocks;
}

export function serializeComposerBlocks(blocks: ComposerBlock[]): string {
  return blocks
    .map((block, index) => {
      if (block.kind === 'text') return block.text;
      const longestRun = (block.text.match(/`+/gu) ?? []).reduce(
        (longest, run) => Math.max(longest, run.length),
        0,
      );
      const fence = '`'.repeat(Math.max(3, longestRun + 1));
      const before = index > 0 && blocks[index - 1].text ? '\n' : '';
      const after =
        index < blocks.length - 1 && (blocks[index + 1].text || index + 2 < blocks.length)
          ? '\n'
          : '';
      return `${before}${fence}${block.language}\n${block.text}\n${fence}${after}`;
    })
    .join('');
}

export function composerHasContent(value: string): boolean {
  return parseComposerBlocks(value).some((block) => block.text.trim());
}

/** Native Tab indentation; Shift+Tab stays native so the field is not a keyboard trap. */
export function indentComposerCode(value: string, start: number, end: number) {
  if (!value.slice(start, end).includes('\n')) {
    return {
      text: value.slice(0, start) + '  ' + value.slice(end),
      start: start + 2,
      end: start + 2,
    };
  }
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const selected = value.slice(lineStart, end).replace(/^(?!$)/gmu, '  ');
  return {
    text: value.slice(0, lineStart) + selected + value.slice(end),
    start: start + 2,
    end: end + selected.length - (end - lineStart),
  };
}

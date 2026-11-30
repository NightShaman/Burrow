import { describe, expect, it } from 'vitest';
import {
  composerHasContent,
  indentComposerCode,
  parseComposerBlocks,
  serializeComposerBlocks,
  type ComposerBlock,
} from './composerBlocks';

const code = (text: string, language = ''): ComposerBlock => ({ kind: 'code', text, language });
const prose = (text = ''): ComposerBlock => ({ kind: 'text', text });

describe('Markdown-backed composer blocks', () => {
  it.each([
    'ordinary text',
    'use `inline code` here',
    'a `` double tick',
    'a ``` inline fence',
    '```literal```',
  ])('leaves normal/inline entry alone: %s', (text) => {
    expect(parseComposerBlocks(text)).toEqual([prose(text)]);
    expect(serializeComposerBlocks([prose(text)])).toBe(text);
  });

  it('opens an empty code area on the third tick without needing Enter or a closing fence', () => {
    expect(parseComposerBlocks('```')).toEqual([prose(), code(''), prose()]);
    expect(serializeComposerBlocks(parseComposerBlocks('```'))).toBe('```\n\n```');
    expect(composerHasContent('```\n\n```')).toBe(false);
  });

  it.each([
    [
      '```This is the first sentence.\nSecond line\n```',
      'This is the first sentence.\nSecond line',
    ],
    ['```Hello\n```', 'Hello'],
    ['```const first = 1;\n\n  next();\n```', 'const first = 1;\n\n  next();'],
    ['```\n\n  indented\n\nend\n\n```', '\n  indented\n\nend\n'],
    ['```\n\tline\n\n', '\tline\n\n'],
    ['```json\r\n{\r\n  "ok": true\r\n}\r\n```', '{\n  "ok": true\n}'],
  ])('preserves the full editable body: %s', (source, expected) => {
    const blocks = parseComposerBlocks(source);
    expect(blocks[1].text).toBe(expected);
    expect(parseComposerBlocks(serializeComposerBlocks(blocks))).toEqual(blocks);
  });

  it('keeps a conventional pasted language header separate from code', () => {
    const blocks = parseComposerBlocks('Before\n```typescript\n  const answer = 42;\n```\nAfter');
    expect(blocks).toEqual([
      prose('Before'),
      code('  const answer = 42;', 'typescript'),
      prose('After'),
    ]);
    expect(serializeComposerBlocks(blocks)).toBe(
      'Before\n```typescript\n  const answer = 42;\n```\nAfter',
    );
  });

  it.each([
    '',
    'first line',
    '\nfirst\n\n  last\n',
    '```\n```js\nfirst\n```\n',
    '``````\n\tlast\n\n',
  ])('round trips nested ticks and exact whitespace: %j', (text) => {
    const blocks = [prose('Before\n'), code(text), prose('\nAfter')];
    const markdown = serializeComposerBlocks(blocks);
    expect(parseComposerBlocks(markdown)).toEqual(blocks);
  });

  it('separates adjacent code areas even when there is no intervening prose', () => {
    const blocks = [prose(), code('one'), prose(), code('two', 'js'), prose()];
    expect(parseComposerBlocks(serializeComposerBlocks(blocks))).toEqual(blocks);
  });

  it('recognizes actual content without counting fences as a message', () => {
    expect(composerHasContent('before\n```\n\n```')).toBe(true);
    expect(composerHasContent('```\n  first\n```')).toBe(true);
    expect(composerHasContent('```\n \n```')).toBe(false);
  });
});

describe('literal code indentation', () => {
  it('inserts two spaces at the caret or replaces a selection', () => {
    expect(indentComposerCode('abc', 1, 2)).toEqual({ text: 'a  c', start: 3, end: 3 });
  });
  it('indents all selected lines without dropping blank lines', () => {
    expect(indentComposerCode('one\n\ntwo\nend', 0, 8)).toEqual({
      text: '  one\n\n  two\nend',
      start: 2,
      end: 12,
    });
  });
});

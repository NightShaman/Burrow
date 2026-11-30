import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRef, useState } from 'react';
import { ChatComposer } from './ChatComposer';
import { ChatMessage } from './ChatMessage';
import { ComposerInput, type ComposerInputHandle } from './ComposerInput';
import { useComposerHistory } from './useComposerHistory';
import type { ChatAttachment } from '../../app/api';

vi.mock('./EmojiPicker', () => ({
  EmojiPicker: ({ onChoose }: { onChoose: (text: string) => void }) => (
    <button onClick={() => onChoose('💜')}>Purple heart</button>
  ),
}));
afterEach(cleanup);

function Fixture({
  initial = '',
  onSend = vi.fn(),
  onAttach = vi.fn(),
  parentKey = vi.fn(),
  attached = [],
  historyValues = ['old message'],
}: {
  initial?: string;
  onSend?: (value: string) => void;
  onAttach?: (files: File[]) => void;
  parentKey?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  attached?: ChatAttachment[];
  historyValues?: string[];
}) {
  const [draft, setDraft] = useState(initial);
  const [sent, setSent] = useState('');
  const history = useComposerHistory(draft, historyValues, setDraft);
  return (
    <>
      <ChatComposer
        draft={draft}
        setDraft={history.setDraft}
        attached={attached}
        onAttach={onAttach}
        onRemoveAttachment={() => {}}
        onSend={() => {
          onSend(draft);
          setSent(draft);
          setDraft('');
        }}
        onKeyDown={(event) => {
          parentKey(event);
          if (!event.defaultPrevented) history.onKeyDown(event);
        }}
        placeholder="Message…"
      />
      <output data-testid="draft">{draft}</output>
      <button onClick={() => setDraft('Different conversation')}>Switch draft</button>
      {sent && <ChatMessage side="operator" name="You" avatar="Y" time="Now" text={sent} />}
    </>
  );
}
const message = () => screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
const code = (n = 1) =>
  screen.getByRole('textbox', { name: `Code block ${n}` }) as HTMLTextAreaElement;
const after = (n = 1) =>
  screen.getByRole('textbox', {
    name: `Message after code block ${n}`,
  }) as HTMLTextAreaElement;
function change(input: HTMLTextAreaElement, value: string, caret = value.length) {
  fireEvent.change(input, { target: { value, selectionStart: caret, selectionEnd: caret } });
}

describe('editable code in the existing composer', () => {
  it('hands typing to code on the third backtick and keeps Enter multiline', () => {
    const onSend = vi.fn();
    render(<Fixture onSend={onSend} />);
    for (const ticks of ['`', '``']) {
      change(message(), ticks);
      expect(screen.queryByRole('textbox', { name: 'Code block 1' })).toBeNull();
    }
    change(message(), '```');
    expect(document.activeElement).toBe(code());
    expect(code().value).toBe('');
    expect(
      (screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    change(code(), 'The first line\n\n  indented\n\tlast\n');
    fireEvent.keyDown(code(), { key: 'Enter' });
    fireEvent.keyDown(code(), { key: 'Enter', shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    expect(code().value).toBe('The first line\n\n  indented\n\tlast\n');
    fireEvent.keyDown(code(), { key: 'Enter', ctrlKey: true });
    expect(onSend).toHaveBeenCalledWith('```\nThe first line\n\n  indented\n\tlast\n\n```');
    expect(document.querySelector('pre code')?.textContent).toBe(
      'The first line\n\n  indented\n\tlast\n\n',
    );
    expect(document.activeElement).toBe(message());
  });

  it('normalizes a restored same-line first sentence before an unedited send', () => {
    const onSend = vi.fn();
    render(
      <Fixture
        initial={'```The first sentence must not disappear.\n\n  second\n```'}
        onSend={onSend}
      />,
    );
    expect(code().value).toBe('The first sentence must not disappear.\n\n  second');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith(
      '```\nThe first sentence must not disappear.\n\n  second\n```',
    );
    expect(document.querySelector('pre code')?.textContent).toBe(
      'The first sentence must not disappear.\n\n  second\n',
    );
  });

  it('preserves leading blanks in the wire and Copy code while retaining the established display trimming', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('isSecureContext', true);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const body = '\n\n  first\n\nlast\n';
    const onSend = vi.fn();
    render(<Fixture initial={'```\n' + body + '\n```'} onSend={onSend} />);
    expect(code().value).toBe(body);
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith('```\n' + body + '\n```');
    fireEvent.click(screen.getByRole('button', { name: 'Copy code block' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(body));
    vi.unstubAllGlobals();
  });

  it('places a complete multiple-block paste endpoint in the final prose field', () => {
    render(<Fixture />);
    change(message(), 'Before\n```js\none\n```\nBetween\n```\ntwo\n```\nAfter');
    expect(code().value).toBe('one');
    expect(code(2).value).toBe('two');
    expect(document.activeElement).toBe(after(2));
    expect(after(2).selectionStart).toBe(5);
    change(after(2), 'After the paste');
    expect(code().value).toBe('one');
    expect(screen.getByTestId('draft').textContent).toContain('After the paste');
  });

  it('can continue text, create another snippet, and remove an empty code area', () => {
    render(<Fixture />);
    change(message(), 'Before\n```');
    change(code(), 'first');
    fireEvent.click(screen.getByRole('button', { name: 'Continue message' }));
    expect(document.activeElement).toBe(after());
    change(after(), 'Between\n```');
    expect(document.activeElement).toBe(code(2));
    fireEvent.keyDown(code(2), { key: 'Backspace' });
    expect(screen.queryByRole('textbox', { name: 'Code block 2' })).toBeNull();
    expect(document.activeElement).toBe(after());
    expect(after().value).toBe('Between');
    fireEvent.keyDown(code(), { key: 'Escape' });
    expect(document.activeElement).toBe(after());
  });

  it.each(['', '\n  \t\n'])('dismisses an empty code block with Escape: %j', (body) => {
    const onSend = vi.fn();
    render(<Fixture initial={'Before\n```\n' + body + '\n```\nAfter'} onSend={onSend} />);
    code().focus();
    fireEvent.keyDown(code(), { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: 'Code block 1' })).toBeNull();
    expect(message().value).toBe('Before\nAfter');
    expect(document.activeElement).toBe(message());
    expect(message().selectionStart).toBe('Before'.length);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith('Before\nAfter');
  });

  it('offers an explicit remove control and returns an accidental empty block to plain text', () => {
    render(<Fixture />);
    change(message(), '```');
    fireEvent.click(screen.getByRole('button', { name: 'Remove code block 1' }));
    expect(screen.queryByRole('textbox', { name: 'Code block 1' })).toBeNull();
    expect(message().value).toBe('');
    expect(document.activeElement).toBe(message());
    change(message(), 'Normal text again');
    expect(screen.getByTestId('draft').textContent).toBe('Normal text again');
  });

  it.each([1, 2, 3])('removes only code block %i and preserves the surrounding draft', (number) => {
    const onSend = vi.fn();
    const texts = ['Before', 'Between one', 'Between two', 'After'];
    const snippets = ['first', 'second', 'third'];
    render(
      <Fixture
        initial={texts
          .map((text, index) => text + (index < 3 ? '\n```\n' + snippets[index] + '\n```\n' : ''))
          .join('')}
        onSend={onSend}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: `Remove code block ${number}` }));
    expect(screen.getAllByRole('textbox', { name: /^Code block / })).toHaveLength(2);
    const remaining = snippets.filter((_, index) => index !== number - 1);
    expect(code().value).toBe(remaining[0]);
    expect(code(2).value).toBe(remaining[1]);
    const merged = number === 1 ? message() : after(number - 1);
    expect(merged.value).toBe(texts[number - 1] + '\n' + texts[number]);
    expect(document.activeElement).toBe(merged);
    const expected = screen.getByTestId('draft').textContent;
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledWith(expected);
    expect(expected).not.toContain(snippets[number - 1]);
  });

  it('does not dismiss an empty block while Escape belongs to an IME composition', () => {
    render(<Fixture initial="```" />);
    code().focus();
    fireEvent.keyDown(code(), { key: 'Escape', isComposing: true });
    expect(document.activeElement).toBe(code());
    expect(screen.getByTestId('draft').textContent).toBe('```\n\n```');
  });

  it('indents literal code and never recalls history while editing it', () => {
    const parentKey = vi.fn();
    render(<Fixture initial={'```\nline\n```'} parentKey={parentKey} />);
    code().setSelectionRange(0, 0);
    fireEvent.keyDown(code(), { key: 'Tab' });
    expect(code().value).toBe('  line');
    expect(code().selectionStart).toBe(2);
    fireEvent.keyDown(code(), { key: 'ArrowUp' });
    expect(parentKey).not.toHaveBeenCalled();
    fireEvent.keyDown(after(), { key: 'ArrowUp' });
    expect(parentKey).toHaveBeenCalledOnce();
    expect(code().value).toBe('  line');
  });

  it('delegates prose Enter/Tab to parent mention handlers before sending', () => {
    const onSend = vi.fn();
    const parentKey = vi.fn((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key === 'Enter' || event.key === 'Tab') event.preventDefault();
    });
    render(<Fixture initial={'```\ncode\n```\n@Sma'} parentKey={parentKey} onSend={onSend} />);
    fireEvent.keyDown(after(), { key: 'Enter' });
    fireEvent.keyDown(after(), { key: 'Tab' });
    expect(parentKey).toHaveBeenCalledTimes(2);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('keeps nested backticks literal and chooses a safe longer sending fence', () => {
    const onSend = vi.fn();
    render(<Fixture initial="```" onSend={onSend} />);
    change(code(), '```js\n  inside\n```');
    fireEvent.keyDown(code(), { key: 'Enter', metaKey: true });
    expect(onSend).toHaveBeenCalledWith('````\n```js\n  inside\n```\n````');
    expect(document.querySelector('pre code')?.textContent).toBe('```js\n  inside\n```\n');
  });

  it('keeps structure and focus stable until text composition ends', () => {
    const onSend = vi.fn();
    render(<Fixture onSend={onSend} />);
    const input = message();
    input.focus();
    fireEvent.compositionStart(input);
    change(input, '```文');
    expect(screen.queryByRole('textbox', { name: 'Code block 1' })).toBeNull();
    expect(message().value).toBe('```文');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input, { data: '文' });
    expect(code().value).toBe('文');
    expect(document.activeElement).toBe(code());
  });

  it.each(['old', '```\nold\n```'])(
    'blocks mouse submission until composition is committed: %j',
    (initial) => {
      const onSend = vi.fn();
      render(<Fixture initial={initial} onSend={onSend} />);
      const input = initial.startsWith('```') ? code() : message();
      fireEvent.compositionStart(input);
      change(input, 'old日本語');
      const send = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement;
      expect(send.disabled).toBe(true);
      fireEvent.mouseDown(send);
      fireEvent.click(send);
      expect(onSend).not.toHaveBeenCalled();
      fireEvent.compositionEnd(input, { data: '日本語' });
      expect(send.disabled).toBe(false);
      fireEvent.click(send);
      expect(onSend).toHaveBeenCalledWith(
        initial.startsWith('```') ? '```\nold日本語\n```' : 'old日本語',
      );
    },
  );

  it.each(['```\nnewest code\n```', '```First sentence\nsecond\n```'])(
    'continues recalled code history and restores the unsent draft: %j',
    (latest) => {
      render(<Fixture initial="Unsent original" historyValues={['older plain text', latest]} />);
      message().setSelectionRange(0, 0);
      fireEvent.keyDown(message(), { key: 'ArrowUp' });
      expect(code()).toBeTruthy();
      after().setSelectionRange(0, 0);
      fireEvent.keyDown(after(), { key: 'ArrowDown' });
      expect(message().value).toBe('Unsent original');
      message().setSelectionRange(0, 0);
      fireEvent.keyDown(message(), { key: 'ArrowUp' });
      message().setSelectionRange(0, 0);
      fireEvent.keyDown(message(), { key: 'ArrowUp' });
      expect(message().value).toBe('older plain text');
      message().setSelectionRange(message().value.length, message().value.length);
      fireEvent.keyDown(message(), { key: 'ArrowDown' });
      expect(code()).toBeTruthy();
      fireEvent.keyDown(after(), { key: 'ArrowDown' });
      expect(message().value).toBe('Unsent original');
    },
  );

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'does not send code while the IME consumes Enter: %j',
    (composition) => {
      const onSend = vi.fn();
      render(<Fixture initial={'```\n日本語\n```'} onSend={onSend} />);
      fireEvent.keyDown(code(), { key: 'Enter', ctrlKey: true, ...composition });
      expect(onSend).not.toHaveBeenCalled();
    },
  );

  it('inserts emoji in the active code selection and remains usable after a draft reset', async () => {
    render(<Fixture initial={'```\nHello world\n```'} />);
    code().focus();
    code().setSelectionRange(6, 11);
    fireEvent.select(code());
    fireEvent.click(screen.getByRole('button', { name: 'Insert emoji' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Purple heart' }));
    expect(code().value).toBe('Hello 💜');
    fireEvent.click(screen.getByRole('button', { name: 'Switch draft' }));
    message().setSelectionRange(22, 22);
    fireEvent.select(message());
    fireEvent.click(screen.getByRole('button', { name: 'Insert emoji' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Purple heart' }));
    expect(message().value).toBe('Different conversation💜');
  });

  it('continues image clipboard admission from inside code without swallowing text pastes', () => {
    const onAttach = vi.fn();
    render(<Fixture initial={'```\ncode\n```'} onAttach={onAttach} />);
    const image = new File(['image'], 'image.png', { type: 'image/png' });
    fireEvent.paste(code(), { clipboardData: { files: [image] } });
    expect(onAttach).toHaveBeenCalledWith([image]);
    expect(
      fireEvent.paste(code(), { clipboardData: { files: [], getData: () => '  literal' } }),
    ).toBe(true);
  });

  it('still recalls plain messages and leaves inline code in the normal text field', () => {
    render(<Fixture initial="use `inline` here" />);
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    message().setSelectionRange(0, 0);
    fireEvent.keyDown(message(), { key: 'ArrowUp' });
    expect(message().value).toBe('old message');
    message().setSelectionRange(message().value.length, message().value.length);
    fireEvent.keyDown(message(), { key: 'ArrowDown' });
    expect(message().value).toBe('use `inline` here');
  });
});

it('reconciles stale block selections after send clear before an emoji insertion', () => {
  const handle = createRef<ComposerInputHandle>();
  function InputFixture() {
    const [value, setValue] = useState('```\ncode\n```');
    return (
      <ComposerInput
        ref={handle}
        value={value}
        onChange={setValue}
        onSend={() => setValue('')}
        onKeyDown={() => {}}
        onPaste={() => {}}
        placeholder="Message"
        menuOpen={false}
        activeOption={0}
      />
    );
  }
  render(<InputFixture />);
  code().focus();
  fireEvent.keyDown(code(), { key: 'Enter', ctrlKey: true });
  act(() => handle.current?.insertText('💜'));
  expect(message().value).toBe('💜');
});

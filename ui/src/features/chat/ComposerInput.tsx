import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, KeyboardEvent, Ref } from 'react';
import {
  indentComposerCode,
  parseComposerBlocks,
  parseComposerEdit,
  serializeComposerBlocks,
  type ComposerBlock,
} from './composerBlocks';

type Caret = { block: number; start: number; end: number };
export type ComposerInputHandle = {
  focus: () => void;
  rememberSelection: () => void;
  insertText: (text: string) => void;
};

type Props = {
  ref: Ref<ComposerInputHandle>;
  value: string;
  onChange: (value: string) => void;
  onCompositionChange?: (composing: boolean) => void;
  onSend: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  placeholder: string;
  menuOpen: boolean;
  activeOption: number;
  scopeKey?: string;
};

/** Native text fields keep code literal, IME-safe, and in the existing composer. */
export function ComposerInput({
  ref,
  value,
  onChange,
  onCompositionChange,
  onSend,
  onKeyDown,
  onPaste,
  placeholder,
  menuOpen,
  activeOption,
  scopeKey = '',
}: Props) {
  const parsedBlocks = useMemo(() => parseComposerBlocks(value), [value]);
  const [composition, setComposition] = useState<{
    scopeKey: string;
    value: string;
    blocks: ComposerBlock[];
  } | null>(null);
  const composing = composition?.value === value && composition?.scopeKey === scopeKey;
  const blocks = composing ? composition.blocks : parsedBlocks;
  const hasCode = blocks.length > 1;
  const inputs = useRef(new Map<number, HTMLTextAreaElement>());
  const selection = useRef<Caret>({ block: 0, start: 0, end: 0 });
  const pendingCaret = useRef<Caret | null>(null);
  const restoreFocus = useRef(false);
  const rememberSelection = (block = selection.current.block) => {
    const input = inputs.current.get(block);
    if (input) selection.current = { block, start: input.selectionStart, end: input.selectionEnd };
  };
  const focus = (caret: Caret) => {
    const input = inputs.current.get(caret.block);
    input?.focus();
    input?.setSelectionRange(caret.start, caret.end);
    selection.current = caret;
  };
  const commit = (next: ComposerBlock[], caret?: Caret) => {
    pendingCaret.current = caret ?? null;
    onChange(serializeComposerBlocks(next));
  };
  const removeCodeBlock = (index: number) => {
    const before = blocks[index - 1].text;
    const after = blocks[index + 1].text;
    const separator =
      before && after && !before.endsWith('\n') && !after.startsWith('\n') ? '\n' : '';
    commit(
      [
        ...blocks.slice(0, index - 1),
        { kind: 'text', text: before + separator + after },
        ...blocks.slice(index + 2),
      ],
      { block: index - 1, start: before.length, end: before.length },
    );
  };
  const changeBlock = (index: number, text: string, start: number, end = start) => {
    const block = blocks[index];
    if (block.kind === 'code') {
      commit(
        blocks.map((item, i) => (i === index ? { ...block, text } : item)),
        {
          block: index,
          start,
          end,
        },
      );
      return;
    }
    const { blocks: inserted, caret } = parseComposerEdit(text, start);
    const next = [...blocks.slice(0, index), ...inserted, ...blocks.slice(index + 1)];
    commit(
      next,
      inserted.length > 1
        ? { block: index + caret.block, start: caret.offset, end: caret.offset }
        : { block: index, start, end },
    );
  };
  useImperativeHandle(ref, () => ({
    focus: () => {
      const input = inputs.current.get(selection.current.block) ?? inputs.current.get(0);
      input?.focus();
    },
    rememberSelection: () => rememberSelection(),
    insertText: (text) => {
      const saved = selection.current;
      const index = blocks[saved.block] ? saved.block : 0;
      const block = blocks[index];
      const start = Math.min(saved.start, block.text.length);
      const end = Math.min(saved.end, block.text.length);
      changeBlock(
        index,
        block.text.slice(0, start) + text + block.text.slice(end),
        start + text.length,
      );
    },
  }));
  useLayoutEffect(() => onCompositionChange?.(composing), [composing, onCompositionChange]);
  useLayoutEffect(() => {
    if (composition && !composing) setComposition(null);
    for (const input of inputs.current.values()) {
      input.style.height = hasCode ? 'auto' : '';
      if (hasCode) input.style.height = `${input.scrollHeight}px`;
    }
    if (composing) return;
    const canonical = serializeComposerBlocks(parsedBlocks);
    if (canonical !== value) {
      // Restored/history drafts must send exactly what their editable fields show.
      onChange(canonical);
    }
    if (!blocks[selection.current.block]) selection.current = { block: 0, start: 0, end: 0 };
    if (pendingCaret.current) {
      focus(pendingCaret.current);
      pendingCaret.current = null;
    } else if (
      restoreFocus.current &&
      !Array.from(inputs.current.values()).includes(document.activeElement as HTMLTextAreaElement)
    ) {
      focus(selection.current);
    }
    restoreFocus.current = false;
  }, [value, hasCode, composing]);

  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>, index: number) => {
    if (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const block = blocks[index];
    const input = event.currentTarget;
    if (block.kind === 'code') {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        onSend();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        if (!block.text.trim()) removeCodeBlock(index);
        else focus({ block: index + 1, start: 0, end: 0 });
      } else if (
        event.key === 'Tab' &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        const edit = indentComposerCode(block.text, input.selectionStart, input.selectionEnd);
        changeBlock(index, edit.text, edit.start, edit.end);
      } else if (event.key === 'Backspace' && !block.text) {
        event.preventDefault();
        removeCodeBlock(index);
      }
      // Enter and Shift+Enter are native multiline editing, never send/history.
      return;
    }
    onKeyDown(event);
  };

  return (
    <div className={`composer-editor${hasCode ? ' composer-editor-blocks' : ''}`}>
      {blocks.map((block, index) => {
        const codeNumber = Math.ceil(index / 2);
        const textarea = (
          <textarea
            ref={(input) => {
              if (input) inputs.current.set(index, input);
              else {
                if (inputs.current.get(index) === document.activeElement)
                  restoreFocus.current = true;
                inputs.current.delete(index);
              }
            }}
            id={index === 0 ? 'chat-message' : undefined}
            name={index === 0 ? 'message' : undefined}
            data-composer-segment={hasCode ? 'true' : undefined}
            data-composer-boundary={
              hasCode
                ? index === 0
                  ? 'start'
                  : index === blocks.length - 1
                    ? 'end'
                    : undefined
                : undefined
            }
            className={block.kind === 'code' ? 'composer-code-input' : 'composer-text-input'}
            aria-label={
              block.kind === 'code'
                ? `Code block ${codeNumber}`
                : index === 0
                  ? 'Message'
                  : `Message after code block ${codeNumber}`
            }
            aria-describedby={block.kind === 'code' ? `composer-code-help-${index}` : undefined}
            aria-haspopup={index === 0 ? 'listbox' : undefined}
            aria-controls={index === 0 && menuOpen ? 'composer-options' : undefined}
            aria-expanded={index === 0 ? menuOpen : undefined}
            aria-activedescendant={
              index === 0 && menuOpen ? `composer-option-${activeOption}` : undefined
            }
            rows={block.kind === 'code' ? 3 : hasCode ? 1 : 2}
            spellCheck={block.kind === 'code' ? false : undefined}
            autoCapitalize={block.kind === 'code' ? 'off' : undefined}
            autoCorrect={block.kind === 'code' ? 'off' : undefined}
            wrap={block.kind === 'code' ? 'off' : 'soft'}
            value={block.text}
            onSelect={() => rememberSelection(index)}
            onClick={() => rememberSelection(index)}
            onFocus={() => rememberSelection(index)}
            onCompositionStart={() => setComposition({ scopeKey, value, blocks })}
            onCompositionEnd={(event) => {
              const input = event.currentTarget;
              setComposition(null);
              changeBlock(index, input.value, input.selectionStart, input.selectionEnd);
            }}
            onChange={(event) => {
              const input = event.currentTarget;
              if (composing || (event.nativeEvent as InputEvent).isComposing) {
                setComposition({
                  scopeKey,
                  value,
                  blocks: blocks.map((item, i) =>
                    i === index ? { ...item, text: input.value } : item,
                  ),
                });
              } else changeBlock(index, input.value, input.selectionStart, input.selectionEnd);
            }}
            onPaste={onPaste}
            onKeyDown={(event) => keyDown(event, index)}
            placeholder={
              block.kind === 'code'
                ? 'Type or paste code…'
                : index === 0
                  ? placeholder
                  : 'Continue message…'
            }
          />
        );
        return block.kind === 'code' ? (
          <div className="composer-code-block" key={index}>
            <div className="composer-code-header">
              <span>{block.language || 'Code'}</span>
              <div className="composer-code-actions">
                <button type="button" onClick={() => focus({ block: index + 1, start: 0, end: 0 })}>
                  Continue message
                </button>
                <button
                  type="button"
                  className="composer-code-remove"
                  aria-label={`Remove code block ${codeNumber}`}
                  title="Remove code block"
                  onClick={() => removeCodeBlock(index)}
                >
                  <span aria-hidden="true">×</span>
                </button>
              </div>
            </div>
            <span className="sr-only" id={`composer-code-help-${index}`}>
              Enter adds a line. Tab indents; Shift+Tab leaves the field. Escape removes an empty
              block or continues the message. Control or Command+Enter sends.
            </span>
            {textarea}
          </div>
        ) : (
          <div className="composer-text-block" key={index}>
            {textarea}
          </div>
        );
      })}
    </div>
  );
}

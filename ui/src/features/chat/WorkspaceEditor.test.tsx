import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Editor } from './WorkspaceEditor';

afterEach(cleanup);

it.each([
  ['SOUL.md', true],
  ['notes.MARKDOWN', true],
  ['notes.txt', true],
  ['app.tsx', false],
  ['settings.json', false],
  ['README', false],
])('sets native spellcheck appropriately for %s', (path, enabled) => {
  render(
    <Editor
      tab={{ id: path, label: path, path, kind: 'file', content: 'Some prose', fileLoaded: true }}
      setTabs={vi.fn()}
      onSave={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const editor = screen.getByRole('textbox');
  expect(editor.getAttribute('spellcheck')).toBe(String(enabled));
  expect(editor).toHaveProperty('readOnly', false);
});

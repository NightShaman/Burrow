import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { UnsavedChangesProvider } from '../../app/UnsavedChanges';
import { AgentProfileDocuments } from './AgentProfileDocuments';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const apiMock = vi.mocked(api);
const documents = [
  { kind: 'SOUL', markdown: 'Soul' },
  { kind: 'RULES', markdown: 'Local rules' },
  { kind: 'ORIENTATION', markdown: 'Local orientation' },
  { kind: 'PREFERENCES', markdown: 'Keep the current preferences.' },
  { kind: 'TOOLS', markdown: 'Tools' },
];
const globalProfile = { useGlobalRules: true, useGlobalOrientation: false };
const writes = () => apiMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
const savedBody = (index = 0) => JSON.parse(writes()[index][1]!.body as string);
let overflow: HTMLDivElement | undefined;
afterEach(() => {
  cleanup();
  overflow?.remove();
  overflow = undefined;
  vi.resetAllMocks();
});
function mount(split = true) {
  if (split) {
    overflow = document.createElement('div');
    document.body.append(overflow);
  }
  return render(
    <UnsavedChangesProvider>
      <AgentProfileDocuments agentId="node::agent/name" overflowTarget={overflow} />
    </UnsavedChangesProvider>,
  );
}
async function openPreferences(split = true) {
  await screen.findByRole('checkbox', { name: /Include Global Rules/ });
  if (split) fireEvent.click(screen.getByRole('button', { name: 'PREFERENCES.md' }));
  else fireEvent.click(screen.getByText('Show local profile documents'));
  return {
    mode: screen.getByRole('combobox', { name: 'Preferences mode' }),
    editor: screen.getByLabelText(split ? 'Markdown' : 'PREFERENCES.md'),
    save: screen.getByRole('button', { name: 'Save profile documents' }),
  };
}

it.each([true, false])(
  'defaults legacy agents to Auto and saves mode with unchanged text (split=%s)',
  async (split) => {
    apiMock.mockImplementation(async (_path, init) =>
      init?.method === 'PUT' ? {} : { documents, globalProfile },
    );
    mount(split);
    await screen.findByRole('checkbox', { name: /Include Global Rules/ });
    if (split) expect(screen.queryByRole('combobox', { name: 'Preferences mode' })).toBeNull();
    const { mode, editor, save } = await openPreferences(split);
    expect(mode).toHaveProperty('value', 'auto');
    expect(save).toHaveProperty('disabled', true);
    fireEvent.change(mode, { target: { value: 'manual' } });
    expect(writes()).toHaveLength(0);
    expect(editor).toHaveProperty('value', 'Keep the current preferences.');
    expect(editor).toHaveProperty('disabled', false);
    expect(
      screen.getByText(/Only operator edits; automatic updates and maintenance are off/),
    ).toBeTruthy();
    // Returning to the accepted mode is clean and does not rewrite anything.
    fireEvent.change(mode, { target: { value: 'auto' } });
    expect(save).toHaveProperty('disabled', true);
    fireEvent.change(mode, { target: { value: 'manual' } });
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveProperty('disabled', true));
    expect(writes()).toHaveLength(1);
    expect(writes()[0][0]).toBe('/api/agents/agent%2Fname/profile-documents');
    expect(savedBody()).toEqual({ documents, globalProfile, preferencesMode: 'manual' });
    expect(mode).toHaveProperty('value', 'manual');
    expect(editor).toHaveProperty('value', 'Keep the current preferences.');
  },
);

it('loads Manual, keeps the editor editable, and saves edited text and Auto in one request', async () => {
  apiMock.mockImplementation(async (_path, init) =>
    init?.method === 'PUT' ? {} : { documents, globalProfile, preferencesMode: 'manual' },
  );
  mount();
  const { mode, editor, save } = await openPreferences();
  expect(mode).toHaveProperty('value', 'manual');
  expect(editor).toHaveProperty('disabled', false);
  fireEvent.change(editor, { target: { value: 'Operator revised preferences.' } });
  fireEvent.change(mode, { target: { value: 'auto' } });
  expect(editor).toHaveProperty('value', 'Operator revised preferences.');
  fireEvent.click(save);
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(writes()).toHaveLength(1);
  expect(savedBody()).toEqual({
    documents: documents.map((item) =>
      item.kind === 'PREFERENCES' ? { ...item, markdown: 'Operator revised preferences.' } : item,
    ),
    globalProfile,
    preferencesMode: 'auto',
  });
  // Successful save advances both baselines; later selection needs no guard.
  fireEvent.click(screen.getByRole('button', { name: 'TOOLS.md' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.getByLabelText('Markdown')).toHaveProperty('value', 'Tools');
  expect(screen.queryByRole('combobox', { name: 'Preferences mode' })).toBeNull();
});

it.each(['auto', 'manual'] as const)(
  'global autosave preserves accepted %s and does not commit competing mode/text drafts',
  async (acceptedMode) => {
    apiMock.mockImplementation(async (_path, init) =>
      init?.method === 'PUT' ? {} : { documents, globalProfile, preferencesMode: acceptedMode },
    );
    mount();
    const { mode, editor, save } = await openPreferences();
    const draftMode = acceptedMode === 'auto' ? 'manual' : 'auto';
    fireEvent.change(mode, { target: { value: draftMode } });
    fireEvent.change(editor, { target: { value: 'Uncommitted text' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Include Global Orientation/ }));
    await waitFor(() => expect(mode).toHaveProperty('disabled', false));
    expect(savedBody()).toEqual({
      documents,
      globalProfile: { ...globalProfile, useGlobalOrientation: true },
      preferencesMode: acceptedMode,
    });
    expect(mode).toHaveProperty('value', draftMode);
    expect(editor).toHaveProperty('value', 'Uncommitted text');
    expect(save).toHaveProperty('disabled', false);
    fireEvent.click(save);
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(savedBody(1).preferencesMode).toBe(draftMode);
    expect(
      savedBody(1).documents.find((item: { kind: string }) => item.kind === 'PREFERENCES').markdown,
    ).toBe('Uncommitted text');
    expect(savedBody(1).globalProfile.useGlobalOrientation).toBe(true);
  },
);

it.each(['Stay', 'Discard', 'Save'])(
  'mode-only drafts participate in the shared document navigation guard: %s',
  async (choice) => {
    apiMock.mockImplementation(async (_path, init) =>
      init?.method === 'PUT' ? {} : { documents, globalProfile, preferencesMode: 'manual' },
    );
    mount();
    const { mode } = await openPreferences();
    fireEvent.change(mode, { target: { value: 'auto' } });
    fireEvent.click(screen.getByRole('button', { name: 'TOOLS.md' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog.textContent).toContain('Unsaved changes');
    fireEvent.click(screen.getByRole('button', { name: choice }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    if (choice === 'Stay') {
      expect(mode).toHaveProperty('value', 'auto');
      expect(screen.getByLabelText('Markdown')).toHaveProperty(
        'value',
        'Keep the current preferences.',
      );
      expect(writes()).toHaveLength(0);
    } else {
      expect(screen.getByLabelText('Markdown')).toHaveProperty('value', 'Tools');
      fireEvent.click(screen.getByRole('button', { name: 'PREFERENCES.md' }));
      expect(screen.getByRole('combobox', { name: 'Preferences mode' })).toHaveProperty(
        'value',
        choice === 'Save' ? 'auto' : 'manual',
      );
      expect(writes()).toHaveLength(choice === 'Save' ? 1 : 0);
      expect(screen.getByRole('button', { name: 'Save profile documents' })).toHaveProperty(
        'disabled',
        true,
      );
    }
  },
);

it('failed guarded Save preserves mode, text and selection; retry succeeds and clears unload protection', async () => {
  let fail = true;
  apiMock.mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT') {
      if (fail) throw new Error('preferences unavailable');
      return {};
    }
    return { documents, globalProfile, preferencesMode: 'auto' };
  });
  mount();
  const { mode, editor, save } = await openPreferences();
  fireEvent.change(mode, { target: { value: 'manual' } });
  fireEvent.change(editor, { target: { value: 'Keep this failed draft' } });
  const before = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(before);
  expect(before.defaultPrevented).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'TOOLS.md' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(screen.getAllByRole('alert')[0].textContent).toContain('preferences unavailable');
  expect(mode).toHaveProperty('value', 'manual');
  expect(editor).toHaveProperty('value', 'Keep this failed draft');
  expect(save).toHaveProperty('disabled', false);
  fail = false;
  fireEvent.click(save);
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(writes()).toHaveLength(2);
  expect(savedBody(1)).toEqual(savedBody());
  expect(screen.queryByRole('alert')).toBeNull();
  const after = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(after);
  expect(after.defaultPrevented).toBe(false);
});

it('locks mode, text and Save while the atomic request is in flight and prevents duplicates', async () => {
  let finish!: (value: unknown) => void;
  apiMock.mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT')
      return new Promise((resolve) => {
        finish = resolve;
      });
    return { documents, globalProfile, preferencesMode: 'auto' };
  });
  mount();
  const { mode, editor, save } = await openPreferences();
  fireEvent.change(mode, { target: { value: 'manual' } });
  fireEvent.click(save);
  expect(save).toHaveProperty('disabled', true);
  expect(mode).toHaveProperty('disabled', true);
  expect(editor).toHaveProperty('disabled', true);
  expect(save.textContent).toBe('Saving…');
  fireEvent.click(save);
  expect(writes()).toHaveLength(1);
  await act(async () => finish({}));
  expect(mode).toHaveProperty('disabled', false);
  expect(editor).toHaveProperty('disabled', false);
  expect(save).toHaveProperty('disabled', true);
});

it('agent changes reset mode and ignore an obsolete agent load', async () => {
  let finish!: (value: unknown) => void;
  apiMock.mockImplementation(async (path) => {
    if (path.includes('/agents/a/'))
      return new Promise((resolve) => {
        finish = resolve;
      });
    return {
      documents,
      globalProfile,
      ...(path.includes('/agents/b/') ? { preferencesMode: 'manual' } : {}),
    };
  });
  const rendered = render(<AgentProfileDocuments agentId="a" />);
  rendered.rerender(<AgentProfileDocuments agentId="b" />);
  const { mode, editor } = await openPreferences(false);
  expect(mode).toHaveProperty('value', 'manual');
  await act(async () => finish({ documents: [], globalProfile, preferencesMode: 'auto' }));
  expect(mode).toHaveProperty('value', 'manual');
  expect(editor).toHaveProperty('value', 'Keep the current preferences.');
  rendered.rerender(<AgentProfileDocuments agentId="c" />);
  const nextMode = await screen.findByRole('combobox', { name: 'Preferences mode' });
  expect(nextMode).toHaveProperty('disabled', false);
  expect(nextMode).toHaveProperty('value', 'auto');
});

it.each([false, true])(
  'obsolete global autosave completion cannot change the new agent (failure=%s)',
  async (fail) => {
    let finish!: () => void;
    apiMock.mockImplementation(async (path, init) => {
      if (init?.method === 'PUT')
        return new Promise((resolve, reject) => {
          finish = () => (fail ? reject(new Error('old agent offline')) : resolve({}));
        });
      return {
        documents,
        globalProfile: { useGlobalRules: path.includes('/agents/b/'), useGlobalOrientation: false },
        preferencesMode: path.includes('/agents/b/') ? 'manual' : 'auto',
      };
    });
    const rendered = render(<AgentProfileDocuments agentId="a" />);
    const rules = await screen.findByRole('checkbox', { name: /Include Global Rules/ });
    expect(rules).toHaveProperty('checked', false);
    fireEvent.click(rules);
    rendered.rerender(<AgentProfileDocuments agentId="b" />);
    const { mode } = await openPreferences(false);
    expect(mode).toHaveProperty('value', 'manual');
    await act(async () => finish());
    expect(screen.getByRole('checkbox', { name: /Include Global Rules/ })).toHaveProperty(
      'checked',
      true,
    );
    expect(mode).toHaveProperty('value', 'manual');
    expect(screen.getByRole('button', { name: 'Save profile documents' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

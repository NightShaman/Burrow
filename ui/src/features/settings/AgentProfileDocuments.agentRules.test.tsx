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
  { kind: 'AGENT_RULES', markdown: 'Keep the current important notes.' },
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
async function openRules(split = true) {
  await screen.findByRole('checkbox', { name: /Include Global Rules/ });
  if (split) fireEvent.click(screen.getByRole('button', { name: 'Important Notes' }));
  else fireEvent.click(screen.getByText('Show local profile documents'));
  return {
    editor: screen.getByLabelText(split ? 'Markdown' : 'Important Notes'),
    save: screen
      .getAllByRole('button', { name: 'Save changes' })
      .find((button) => !button.closest('fieldset.profile-global-controls'))!,
  };
}

it.each([true, false])(
  'edits Important Notes without workflow controls (split=%s)',
  async (split) => {
    apiMock.mockImplementation(async (_path, init) =>
      init?.method === 'PUT' ? {} : { documents, globalProfile, preferencesMode: 'manual' },
    );
    mount(split);
    const { editor, save } = await openRules(split);
    expect(screen.queryByRole('combobox', { name: 'Preferences mode' })).toBeNull();
    expect(screen.queryByText(/system can curate/)).toBeNull();
    expect(editor).toHaveProperty('value', 'Keep the current important notes.');
    expect(save).toHaveProperty('disabled', true);
    fireEvent.change(editor, { target: { value: 'Operator revised rules.' } });
    expect(writes()).toHaveLength(0);
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveProperty('disabled', true));
    expect(writes()[0][0]).toBe('/api/agents/agent%2Fname/profile-documents');
    expect(savedBody()).toEqual({
      documents: documents.map((item) =>
        item.kind === 'AGENT_RULES' ? { ...item, markdown: 'Operator revised rules.' } : item,
      ),
      globalProfile,
    });
  },
);

it('global save does not commit competing Important Notes drafts', async () => {
  apiMock.mockImplementation(async (_path, init) =>
    init?.method === 'PUT' ? {} : { documents, globalProfile },
  );
  mount();
  const { editor, save } = await openRules();
  fireEvent.change(editor, { target: { value: 'Uncommitted text' } });
  fireEvent.click(screen.getByRole('checkbox', { name: /Include Global Orientation/ }));
  expect(writes()).toHaveLength(0);
  fireEvent.click(document.querySelector('.profile-global-controls button.primary')!);
  await waitFor(() => expect(editor).toHaveProperty('disabled', false));
  expect(savedBody()).toEqual({
    documents,
    globalProfile: { ...globalProfile, useGlobalOrientation: true },
  });
  expect(editor).toHaveProperty('value', 'Uncommitted text');
  expect(save).toHaveProperty('disabled', false);
  fireEvent.click(save);
  await waitFor(() => expect(writes()).toHaveLength(2));
  expect(
    savedBody(1).documents.find((item: { kind: string }) => item.kind === 'AGENT_RULES').markdown,
  ).toBe('Uncommitted text');
  expect(savedBody(1).globalProfile.useGlobalOrientation).toBe(true);
});

it.each(['Stay', 'Discard', 'Save'])(
  'guards Important Notes drafts on document navigation: %s',
  async (choice) => {
    apiMock.mockImplementation(async (_path, init) =>
      init?.method === 'PUT' ? {} : { documents, globalProfile },
    );
    mount();
    const { editor } = await openRules();
    fireEvent.change(editor, { target: { value: 'Draft rules' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tools' }));
    expect((await screen.findByRole('alertdialog')).textContent).toContain('Unsaved changes');
    fireEvent.click(screen.getAllByRole('button', { name: choice }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    if (choice === 'Stay') {
      expect(editor).toHaveProperty('value', 'Draft rules');
      expect(writes()).toHaveLength(0);
    } else {
      expect(screen.getByLabelText('Markdown')).toHaveProperty('value', 'Tools');
      fireEvent.click(screen.getByRole('button', { name: 'Important Notes' }));
      expect(screen.getByLabelText('Markdown')).toHaveProperty(
        'value',
        choice === 'Save' ? 'Draft rules' : 'Keep the current important notes.',
      );
      expect(writes()).toHaveLength(choice === 'Save' ? 1 : 0);
      expect(
        screen
          .getAllByRole('button', { name: 'Save changes' })
          .find((button) => !button.closest('fieldset.profile-global-controls'))!,
      ).toHaveProperty('disabled', true);
    }
  },
);

it('failed guarded Save preserves text and selection; retry clears unload protection', async () => {
  let fail = true;
  apiMock.mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT') {
      if (fail) throw new Error('rules unavailable');
      return {};
    }
    return { documents, globalProfile };
  });
  mount();
  const { editor, save } = await openRules();
  fireEvent.change(editor, { target: { value: 'Keep this failed draft' } });
  const before = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(before);
  expect(before.defaultPrevented).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Tools' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(screen.getAllByRole('alert')[0].textContent).toContain('rules unavailable');
  expect(editor).toHaveProperty('value', 'Keep this failed draft');
  expect(save).toHaveProperty('disabled', false);
  fail = false;
  fireEvent.click(save);
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(writes()).toHaveLength(2);
  expect(savedBody(1)).toEqual(savedBody());
  const after = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(after);
  expect(after.defaultPrevented).toBe(false);
});

it('locks text and Save while a request is in flight and prevents duplicates', async () => {
  let finish!: (value: unknown) => void;
  apiMock.mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT')
      return new Promise((resolve) => {
        finish = resolve;
      });
    return { documents, globalProfile };
  });
  mount();
  const { editor, save } = await openRules();
  fireEvent.change(editor, { target: { value: 'Saved rules' } });
  fireEvent.click(save);
  expect(save).toHaveProperty('disabled', true);
  expect(editor).toHaveProperty('disabled', true);
  expect(save.textContent).toBe('Save changes');
  fireEvent.click(save);
  expect(writes()).toHaveLength(1);
  await act(async () => finish({}));
  expect(editor).toHaveProperty('disabled', false);
  expect(save).toHaveProperty('disabled', true);
});

it('ignores an obsolete agent load', async () => {
  let finish!: (value: unknown) => void;
  apiMock.mockImplementation(async (path) => {
    if (path.includes('/agents/a/'))
      return new Promise((resolve) => {
        finish = resolve;
      });
    return { documents, globalProfile };
  });
  const rendered = render(<AgentProfileDocuments agentId="a" />);
  rendered.rerender(<AgentProfileDocuments agentId="b" />);
  const { editor } = await openRules(false);
  await act(async () => finish({ documents: [], globalProfile }));
  expect(editor).toHaveProperty('value', 'Keep the current important notes.');
});

it.each([false, true])(
  'obsolete global save completion cannot change the new agent (failure=%s)',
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
      };
    });
    const rendered = render(<AgentProfileDocuments agentId="a" />);
    const rules = await screen.findByRole('checkbox', { name: /Include Global Rules/ });
    fireEvent.click(rules);
    fireEvent.click(document.querySelector('.profile-global-controls button.primary')!);
    rendered.rerender(<AgentProfileDocuments agentId="b" />);
    const { editor, save } = await openRules(false);
    await act(async () => finish());
    expect(screen.getByRole('checkbox', { name: /Include Global Rules/ })).toHaveProperty(
      'checked',
      true,
    );
    expect(editor).toHaveProperty('value', 'Keep the current important notes.');
    expect(save).toHaveProperty('disabled', true);
    expect(screen.queryByRole('alert')).toBeNull();
  },
);

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { GlobalProfileDocuments } from './GlobalProfileDocuments';
import { AgentProfileDocuments } from './AgentProfileDocuments';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const apiMock = vi.mocked(api);
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('edits and saves the complete Global Rules and Orientation set', async () => {
  apiMock.mockImplementation(async (_path, init) =>
    init?.method === 'PUT'
      ? {
          documents: [
            { kind: 'RULES', markdown: 'Changed rules' },
            { kind: 'ORIENTATION', markdown: 'Global orientation' },
          ],
        }
      : {
          documents: [
            { kind: 'RULES', markdown: 'Global rules' },
            { kind: 'ORIENTATION', markdown: 'Global orientation' },
          ],
        },
  );
  const overflow = document.createElement('div');
  document.body.append(overflow);
  render(<GlobalProfileDocuments overflowTarget={overflow} />);
  await screen.findByRole('button', { name: 'Global Rules' });
  const rules = screen.getByLabelText('Markdown');
  expect(rules).toHaveProperty('value', 'Global rules');
  expect(rules.getAttribute('spellcheck')).toBe('true');
  expect(screen.queryByLabelText('Global Orientation')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Global Orientation' }));
  expect(screen.getByLabelText('Markdown')).toHaveProperty('value', 'Global orientation');
  fireEvent.click(screen.getByRole('button', { name: 'Global Rules' }));
  fireEvent.change(screen.getByLabelText('Markdown'), { target: { value: 'Changed rules' } });
  fireEvent.click(
    screen
      .getAllByRole('button', { name: 'Save changes' })
      .find((button) => !button.closest('fieldset.profile-global-controls'))!,
  );
  await waitFor(() =>
    expect(
      apiMock.mock.calls.some(
        ([path, init]) =>
          path === '/api/settings/global-profile-documents' && init?.method === 'PUT',
      ),
    ).toBe(true),
  );
  const [, init] = apiMock.mock.calls.find(([, request]) => request?.method === 'PUT')!;
  expect(JSON.parse(init?.body as string)).toEqual({
    documents: [
      { kind: 'RULES', markdown: 'Changed rules' },
      { kind: 'ORIENTATION', markdown: 'Global orientation' },
    ],
  });
  overflow.remove();
});

const agentDocuments = [
  { kind: 'SOUL', markdown: 'Soul' },
  { kind: 'RULES', markdown: 'Local rules' },
  { kind: 'ORIENTATION', markdown: 'Local orientation' },
  { kind: 'AGENT_RULES', markdown: '' },
  { kind: 'TOOLS', markdown: '' },
] as const;

it('immediately persists each include-global control with the complete profile payload', async () => {
  apiMock.mockImplementation(async (_path, init) =>
    init?.method === 'PUT'
      ? {}
      : {
          documents: agentDocuments,
          globalProfile: { useGlobalRules: true, useGlobalOrientation: false },
        },
  );
  const overflow = document.createElement('div');
  document.body.append(overflow);
  try {
    render(<AgentProfileDocuments agentId="smatchet" overflowTarget={overflow} />);
    const rules = await screen.findByRole('checkbox', { name: /Include Global Rules/ });
    const orientation = screen.getByRole('checkbox', { name: /Include Global Orientation/ });
    expect(rules).toHaveProperty('checked', true);
    expect(orientation).toHaveProperty('checked', false);
    expect(screen.getByText('Global Rules first, then this agent’s Rules.')).toBeTruthy();
    expect(screen.getByText('Use only this agent’s Orientation.')).toBeTruthy();

    fireEvent.click(rules);
    fireEvent.click(document.querySelector('.profile-global-controls button.primary')!);
    await waitFor(() =>
      expect(apiMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1),
    );
    let [, init] = apiMock.mock.calls.find(([, request]) => request?.method === 'PUT')!;
    expect(JSON.parse(init?.body as string)).toEqual({
      documents: agentDocuments,
      globalProfile: { useGlobalRules: false, useGlobalOrientation: false },
    });

    fireEvent.click(orientation);
    fireEvent.click(document.querySelector('.profile-global-controls button.primary')!);
    await waitFor(() =>
      expect(apiMock.mock.calls.filter(([, request]) => request?.method === 'PUT')).toHaveLength(2),
    );
    [, init] = apiMock.mock.calls.filter(([, request]) => request?.method === 'PUT')[1];
    expect(JSON.parse(init?.body as string)).toEqual({
      documents: agentDocuments,
      globalProfile: { useGlobalRules: false, useGlobalOrientation: true },
    });
  } finally {
    overflow.remove();
  }
});

it('surfaces an include-global save failure and restores the persisted checkbox state', async () => {
  apiMock.mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT') throw new Error('settings unavailable');
    return {
      documents: agentDocuments,
      globalProfile: { useGlobalRules: false, useGlobalOrientation: false },
    };
  });
  const overflow = document.createElement('div');
  document.body.append(overflow);
  try {
    render(<AgentProfileDocuments agentId="smatchet" overflowTarget={overflow} />);
    const rules = await screen.findByRole('checkbox', { name: /Include Global Rules/ });
    fireEvent.click(rules);
    fireEvent.click(document.querySelector('.profile-global-controls button.primary')!);
    expect(rules).toHaveProperty('checked', true);
    const alerts = await screen.findAllByRole('alert');
    expect(alerts).not.toHaveLength(0);
    expect(
      alerts.every(
        (alert) => alert.textContent === 'Could not save profile documents: settings unavailable',
      ),
    ).toBe(true);
    expect(rules).toHaveProperty('checked', true);
    fireEvent.click(document.querySelector('.profile-global-controls button.secondary')!);
    await waitFor(() => expect(rules).toHaveProperty('checked', false));
    expect(screen.getByText('Use only this agent’s Rules.')).toBeTruthy();
  } finally {
    overflow.remove();
  }
});

it.each([false, true])(
  'omits retired profile documents on load and save with overflow=%s while preserving Important Notes',
  async (withOverflow) => {
    apiMock.mockImplementation(async (_path, init) =>
      init?.method === 'PUT'
        ? {}
        : {
            documents: [
              ...agentDocuments.map((document) =>
                document.kind === 'AGENT_RULES'
                  ? { ...document, markdown: 'Keep current preference learning' }
                  : document,
              ),
              { kind: 'DREAM_MEMORY', markdown: 'Obsolete filing cabinet' },
            ],
            globalProfile: { useGlobalRules: true, useGlobalOrientation: false },
          },
    );
    const overflow = withOverflow ? document.createElement('div') : null;
    if (overflow) document.body.append(overflow);
    try {
      render(<AgentProfileDocuments agentId="node::agent/name" overflowTarget={overflow} />);
      await screen.findByRole('checkbox', { name: /Include Global Rules/ });
      expect(screen.queryByRole('button', { name: 'DreamMemory.md' })).toBeNull();
      expect(screen.queryByLabelText('DreamMemory.md')).toBeNull();
      expect(screen.queryByDisplayValue('Obsolete filing cabinet')).toBeNull();
      if (withOverflow) {
        expect(
          [...document.querySelectorAll('.profile-document-selector button')].map(
            (button) => button.textContent,
          ),
        ).toEqual(['Soul', 'Rules', 'Orientation', 'Important Notes', 'Tools']);
        fireEvent.click(screen.getByRole('button', { name: 'Important Notes' }));
      } else {
        fireEvent.click(screen.getByText('Show local profile documents'));
      }
      const editor = screen.getByLabelText(withOverflow ? 'Markdown' : 'Important Notes');
      expect(editor).toHaveProperty('value', 'Keep current preference learning');
      fireEvent.change(editor, { target: { value: 'Updated preferences' } });
      fireEvent.click(
        screen
          .getAllByRole('button', { name: 'Save changes' })
          .find((button) => !button.closest('fieldset.profile-global-controls'))!,
      );
      await waitFor(() =>
        expect(apiMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1),
      );
      const [path, init] = apiMock.mock.calls.find(([, request]) => request?.method === 'PUT')!;
      expect(path).toBe('/api/agents/agent%2Fname/profile-documents');
      expect(JSON.parse(init?.body as string)).toEqual({
        documents: agentDocuments.map((document) =>
          document.kind === 'AGENT_RULES'
            ? { ...document, markdown: 'Updated preferences' }
            : document,
        ),
        globalProfile: { useGlobalRules: true, useGlobalOrientation: false },
      });
      expect(apiMock.mock.calls.every(([request]) => request.endsWith('/profile-documents'))).toBe(
        true,
      );
    } finally {
      cleanup();
      overflow?.remove();
    }
  },
);

it.each([true, false])(
  'enables native spellcheck for every agent document (split editor: %s)',
  async (split) => {
    apiMock.mockResolvedValue({ documents: agentDocuments, globalProfile: {} });
    const overflow = document.createElement('div');
    document.body.append(overflow);
    try {
      render(
        <AgentProfileDocuments agentId="smatchet" overflowTarget={split ? overflow : undefined} />,
      );
      await screen.findByRole('checkbox', { name: /Include Global Rules/ });
      if (split) {
        for (const label of ['Soul', 'Rules', 'Orientation', 'Important Notes', 'Tools']) {
          fireEvent.click(screen.getByRole('button', { name: label }));
          expect(overflow.querySelector('h2')?.textContent).toBe(label);
          expect(screen.getByLabelText('Markdown').getAttribute('spellcheck')).toBe('true');
        }
      } else {
        for (const editor of document.querySelectorAll('textarea')) {
          expect(editor.getAttribute('spellcheck')).toBe('true');
        }
        expect(document.querySelectorAll('textarea')).toHaveLength(5);
      }
    } finally {
      overflow.remove();
    }
  },
);

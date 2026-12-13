import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { AgentReferenceSheets } from './AgentReferenceSheets';

vi.mock('../../app/api', () => ({
  api: vi.fn(),
  fetchApi: vi.fn(async () => new Response(null, { status: 404 })),
}));
vi.mock('./AgentReferencePhoto', () => ({
  AgentReferencePhoto: () => <div>Legacy reference photo</div>,
}));
const base = '/api/agents/quill/reference-sheets';
const sheets = ['look', 'colors', 'tattoos'].map((role) => ({
  id: role,
  role,
  fileName: `${role}.png`,
  contentUrl: `${base}/${role}/content`,
  mimeType: 'image/png',
}));
const library = (defaultSheetIds: string[]) => ({
  ok: true,
  agentId: 'quill',
  sheets,
  defaultSheetIds,
  legacyPortrait: null,
});

it('saves multiple ordered defaults without replacing the active sheet', async () => {
  vi.mocked(api)
    .mockReset()
    .mockResolvedValueOnce(library(['look', 'colors']))
    .mockResolvedValueOnce(library(['look', 'colors', 'tattoos']))
    .mockResolvedValueOnce(library(['look', 'tattoos', 'colors']));
  render(
    <AgentReferenceSheets agentId="quill" name="Quill" disabled={false} onBusyChange={vi.fn()} />,
  );
  await screen.findByText('Default references · Look + Colors');
  const dialog = within(screen.getByRole('dialog', { hidden: true }));
  fireEvent.click(dialog.getByText('tattoos.png'));
  fireEvent.click(dialog.getByLabelText('Use by default'));
  await screen.findByText('Default references · Look + Colors + Tattoos');
  fireEvent.click(dialog.getByText('Move earlier'));
  await screen.findByText('Default references · Look + Tattoos + Colors');
  expect(api).toHaveBeenLastCalledWith(
    `${base}/defaults`,
    expect.objectContaining({
      method: 'PUT',
      body: '{"defaultSheetIds":["look","tattoos","colors"]}',
    }),
  );
});

it('keeps the old photo control when connected to an older backend', async () => {
  vi.mocked(api)
    .mockReset()
    .mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }));
  render(
    <AgentReferenceSheets agentId="quill" name="Quill" disabled={false} onBusyChange={vi.fn()} />,
  );
  await waitFor(() => expect(screen.getByText('Legacy reference photo')).toBeTruthy());
});

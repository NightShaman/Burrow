import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { AgentReferenceSheets } from './AgentReferenceSheets';

afterEach(cleanup);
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

it('focuses a paste field and uploads clipboard image data without a file picker', async () => {
  vi.mocked(api)
    .mockReset()
    .mockResolvedValue(library(['look']));
  render(
    <AgentReferenceSheets agentId="quill" name="Quill" disabled={false} onBusyChange={vi.fn()} />,
  );
  const dialog = screen.getByRole('dialog', { hidden: true });
  dialog.setAttribute('open', '');
  fireEvent.click(await within(dialog).findByText('Paste'));
  const target = await within(dialog).findByRole('textbox', { name: /Paste reference sheet/ });
  expect(document.activeElement).toBe(target);
  fireEvent.paste(target, {
    clipboardData: {
      items: [
        {
          type: 'image/png',
          getAsFile: () => new File(['png'], 'clipboard.png', { type: 'image/png' }),
        },
      ],
    },
  });
  await waitFor(() =>
    expect(api).toHaveBeenLastCalledWith(
      base,
      expect.objectContaining({ method: 'POST', body: expect.stringContaining('clipboard.png') }),
    ),
  );
});

it('renames a sheet and selects its settings portrait without changing Forge defaults', async () => {
  const initial = { ...library(['look', 'colors']), portraitSheetId: null };
  const renamed = {
    ...initial,
    sheets: [
      ...sheets.slice(0, 2),
      { ...sheets[2], name: 'Ink placement', role: 'custom', customRole: 'Left side' },
    ],
  };
  vi.mocked(api)
    .mockReset()
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(renamed)
    .mockResolvedValueOnce({ ...renamed, portraitSheetId: 'tattoos' });
  render(
    <AgentReferenceSheets agentId="quill" name="Quill" disabled={false} onBusyChange={vi.fn()} />,
  );
  const element = screen.getByRole('dialog', { hidden: true });
  element.setAttribute('open', '');
  const dialog = within(element);
  fireEvent.click(await dialog.findByText('tattoos.png'));
  expect(dialog.queryByText('Move earlier')).toBeNull();
  fireEvent.click(dialog.getByText('Edit details'));
  fireEvent.change(dialog.getByLabelText('Sheet name'), { target: { value: 'Ink placement' } });
  fireEvent.change(dialog.getByLabelText('Role (optional)'), { target: { value: 'Left side' } });
  fireEvent.click(dialog.getByText('Save details'));
  await dialog.findByText('Ink placement');
  expect(api).toHaveBeenLastCalledWith(
    `${base}/tattoos`,
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ name: 'Ink placement', role: 'custom', customRole: 'Left side' }),
    }),
  );
  fireEvent.click(dialog.getByText('Use as Settings portrait'));
  await dialog.findByText(/Left side · Settings portrait/);
  expect(api).toHaveBeenLastCalledWith(
    `${base}/portrait`,
    expect.objectContaining({ method: 'PUT', body: '{"portraitSheetId":"tattoos"}' }),
  );
  expect(screen.getByText('Default references · Look + Colors')).toBeTruthy();
});

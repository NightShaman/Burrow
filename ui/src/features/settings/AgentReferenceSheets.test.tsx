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
  fireEvent.click(screen.getByText('Manage sheets'));
  const dialog = within(screen.getByRole('dialog', { hidden: true }));
  fireEvent.click(dialog.getByText('tattoos.png'));
  fireEvent.click(dialog.getByLabelText('Use by default'));
  fireEvent.click(
    dialog.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await screen.findByText('Default references · Look + Colors + Tattoos');
  fireEvent.click(dialog.getByText('Move earlier'));
  fireEvent.click(
    dialog.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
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
  fireEvent.click(screen.getByText('Manage sheets'));
  const dialog = screen.getByRole('dialog', { hidden: true });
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
  fireEvent.click(
    screen.getAllByText('Save changes').find((b) => !(b as HTMLButtonElement).disabled)!,
  );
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
  fireEvent.click(screen.getByText('Manage sheets'));
  const element = screen.getByRole('dialog', { hidden: true });
  const dialog = within(element);
  fireEvent.click(await dialog.findByText('tattoos.png'));
  expect(dialog.queryByText('Move earlier')).toBeNull();
  fireEvent.click(dialog.getByText('Edit details'));
  fireEvent.change(dialog.getByLabelText('Sheet name'), { target: { value: 'Ink placement' } });
  fireEvent.change(dialog.getByLabelText('Role (optional)'), { target: { value: 'Left side' } });
  fireEvent.click(
    dialog.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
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

it('keeps new sheet text verbatim, resets it after upload and clears only the selected sheet', async () => {
  const referenceText = '  Gold eyes\n Violet ink  ';
  const initial = { ...library([]), portraitSheetId: null };
  const added = {
    ...initial,
    sheets: [...sheets, { ...sheets[0], id: 'new', fileName: 'new.png', referenceText }],
  };
  vi.mocked(api)
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(added)
    .mockResolvedValueOnce(initial);
  render(
    <AgentReferenceSheets agentId="quill" name="Quill" disabled={false} onBusyChange={vi.fn()} />,
  );
  fireEvent.click(screen.getByText('Manage sheets'));
  const element = screen.getByRole('dialog', { hidden: true });
  const dialog = within(element);
  const draft = (await dialog.findByLabelText('New sheet reference text')) as HTMLTextAreaElement;
  fireEvent.change(draft, { target: { value: referenceText } });
  fireEvent.change(dialog.getByLabelText('Add reference sheet image'), {
    target: { files: [new File(['png'], 'new.png', { type: 'image/png' })] },
  });
  fireEvent.click(
    screen.getAllByText('Save changes').find((b) => !(b as HTMLButtonElement).disabled)!,
  );
  await waitFor(() => expect(dialog.queryByText('Unsaved changes')).toBeNull());
  expect(api).toHaveBeenLastCalledWith(
    base,
    expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining(JSON.stringify(referenceText)),
    }),
  );
  expect(draft.value).toBe('');
  fireEvent.click(dialog.getByText('Edit details'));
  fireEvent.change(dialog.getByDisplayValue(referenceText, { normalizer: (value) => value }), {
    target: { value: '  ' },
  });
  fireEvent.click(
    dialog.getAllByText('Save changes').find((button) => !(button as HTMLButtonElement).disabled)!,
  );
  await dialog.findByText('Edit details');
  expect(api).toHaveBeenLastCalledWith(
    `${base}/new`,
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ name: 'new.png', referenceText: null }),
    }),
  );
});

it('guards sheet switches, removal, Escape and close without mixing upload and edit drafts', async () => {
  const data = { ...library([]), portraitSheetId: null };
  vi.mocked(api)
    .mockReset()
    .mockResolvedValueOnce(data)
    .mockRejectedValueOnce(new Error('Save failed'))
    .mockResolvedValueOnce(data);
  render(
    <AgentReferenceSheets agentId="quill" name="Quill" disabled={false} onBusyChange={vi.fn()} />,
  );
  const click = (text: string) => fireEvent.click(screen.getAllByText(text).at(-1)!);
  click('Manage sheets');
  fireEvent.click(await screen.findByText('Edit details'));
  const change = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change('Reference text (optional)', 'draft');
  change('New sheet reference text', 'upload');
  click('look.png');
  click('colors.png');
  click('Stay');
  expect(screen.getByDisplayValue('draft')).toBeTruthy();
  click('Remove sheet');
  click('Confirm removal');
  click('Stay');
  fireEvent.keyDown(document, { key: 'Escape' });
  click('Stay');
  click('colors.png');
  click('Save');
  await screen.findByText('Save failed');
  expect(screen.getByDisplayValue('draft')).toBeTruthy();
  click('colors.png');
  click('Save');
  await screen.findByText('Edit details');
  expect(api).toHaveBeenLastCalledWith(
    `${base}/look`,
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ name: 'look.png', referenceText: 'draft' }),
    }),
  );
  click('Edit details');
  expect(screen.getByDisplayValue('colors.png')).toBeTruthy();
  change('Reference text (optional)', 'discard me');
  click('Close');
  click('Discard');
  expect(screen.queryByText('Save')).toBeNull();
  click('Stay');
  expect(screen.getByDisplayValue('upload')).toBeTruthy();
  click('Close');
  click('Discard');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(api).toHaveBeenCalledTimes(3);
});

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { DreamPromotionSettings } from './DreamPromotionSettings';
vi.mock('../../app/api', () => ({ api: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const toggle = () =>
  screen.getByRole('checkbox', { name: 'Promote Dreams to memory' }) as HTMLInputElement;
it('defaults missing values to false and persists both values across remount', async () => {
  let settings = {};
  vi.mocked(api).mockImplementation(async (_path, init) => {
    if (init?.method === 'PUT') settings = JSON.parse(init.body as string);
    return settings;
  });
  let view = render(<DreamPromotionSettings />);
  await waitFor(() => expect(toggle().disabled).toBe(false));
  expect(toggle().checked).toBe(false);
  for (const value of [true, false]) {
    fireEvent.click(toggle());
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    fireEvent.click(screen.getByText('Save changes'));
    await waitFor(() => expect(toggle().disabled).toBe(false));
    expect(settings).toEqual({ promoteDreamsToMemory: value });
    view.unmount();
    view = render(<DreamPromotionSettings />);
    await waitFor(() => expect(toggle().disabled).toBe(false));
    expect(toggle().checked).toBe(value);
  }
});
it('blocks edits on failed read, retries, and preserves failed save draft', async () => {
  vi.mocked(api)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ promoteDreamsToMemory: false })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ promoteDreamsToMemory: true });
  render(<DreamPromotionSettings />);
  await screen.findByRole('alert');
  expect(toggle().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Retry loading promotion settings' }));
  await waitFor(() => expect(toggle().disabled).toBe(false));
  expect(toggle().checked).toBe(false);
  fireEvent.click(toggle());
  expect(screen.getByText('Unsaved changes')).toBeTruthy();
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Could not save/);
  expect(toggle().checked).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});
it('ignores a late save after navigation', async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(api).mockImplementation(async (_path, init) =>
    init?.method === 'PUT'
      ? new Promise((r) => {
          resolve = r;
        })
      : { promoteDreamsToMemory: true },
  );
  const view = render(<DreamPromotionSettings />);
  await waitFor(() => expect(toggle().disabled).toBe(false));
  fireEvent.click(toggle());
  expect(screen.getByText('Unsaved changes')).toBeTruthy();
  fireEvent.click(screen.getByText('Save changes'));
  view.unmount();
  render(<DreamPromotionSettings />);
  await waitFor(() => expect(toggle().disabled).toBe(false));
  await act(async () => resolve({ promoteDreamsToMemory: false }));
  expect(toggle().checked).toBe(true);
});

it('shows actionable load diagnostics instead of an empty or default success', async () => {
  vi.mocked(api).mockRejectedValueOnce(
    Object.assign(new Error('Settings database is offline.'), {
      code: 'settings_unavailable',
      status: 503,
    }),
  );
  render(<DreamPromotionSettings />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Settings database is offline.');
  expect(alert.textContent).toContain('settings_unavailable; HTTP 503');
});

import { cleanup, waitFor, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OperatorBroadcast } from './OperatorBroadcast';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('loads on demand, preserves hidden selections and retries only failed recipients', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        recipients: [
          { id: 'a', name: 'One', kind: 'agent' },
          { id: 'r', name: 'Two', kind: 'resident' },
        ],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        results: [
          { id: 'r', ok: true },
          { id: 'a', ok: false, error: 'Busy' },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ results: [{ id: 'a', ok: true }] }));
  vi.stubGlobal('fetch', request);
  render(<OperatorBroadcast />);
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Broadcast' }));
  await screen.findByText('Residents');
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.queryByText('Two')).toBeNull();
  fireEvent.click(screen.getByText('Everyone'));
  screen.getByText('Send to 2');
  fireEvent.click(screen.getByText('Residents'));
  screen.getByText('Send to 1');
  expect(screen.queryByText('Clear')).toBeNull();
  fireEvent.click(screen.getByText('Individuals'));
  screen.getByText('Send to 0');
  fireEvent.click(screen.getByRole('checkbox', { name: /Two/ }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'One' } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });
  fireEvent.click(screen.getByText('Send to 2'));
  await screen.findByText(/One: Busy/);
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
    recipientIds: ['r', 'a'],
    mode: 'message',
    message: 'hello',
  });
  fireEvent.click(screen.getByText('Announcement'));
  fireEvent.click(screen.getByText('Send to 1'));
  await screen.findByText('Sent to 1 of 1.');
  expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({
    recipientIds: ['a'],
    mode: 'announcement',
    message: 'hello',
  });
});
it('hides Residents without eligible residents and collapses the picker for Agents', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(Response.json({ recipients: [{ id: 'a', name: 'One', kind: 'agent' }] })),
  );
  render(<OperatorBroadcast />);
  fireEvent.click(screen.getByRole('button', { name: 'Broadcast' }));
  await waitFor(() =>
    expect((screen.getByText('Individuals') as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(screen.getByText('Individuals'));
  screen.getByText('One');
  expect(screen.queryByText('Residents')).toBeNull();
  fireEvent.click(screen.getByText('Agents'));
  screen.getByText('Send to 1');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('searchbox')).toBeNull();
});

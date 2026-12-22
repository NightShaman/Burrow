import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  await screen.findByText('Two');
  fireEvent.click(screen.getByText('All Residents'));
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

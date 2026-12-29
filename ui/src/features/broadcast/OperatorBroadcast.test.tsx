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
    sendId: expect.any(String),
    recipientIds: ['r', 'a'],
    mode: 'message',
    message: 'hello',
  });
  const firstId = JSON.parse(request.mock.calls[1][1].body).sendId;
  fireEvent.click(screen.getByText('Announcement'));
  fireEvent.click(screen.getByText('Send to 1'));
  await screen.findByText('Sent to 1 of 1.');
  expect(JSON.parse(request.mock.calls[2][1].body).sendId).not.toBe(firstId);
  expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({
    sendId: expect.any(String),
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
it('keeps one identity through response loss and partial retry but not a new identical send', async () => {
  const recipients = ['a', 'b'].map((id) => ({ id, name: id, kind: 'agent' }));
  const success = () => Response.json({ results: recipients.map(({ id }) => ({ id, ok: true })) });
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ recipients }))
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce(
      Response.json({
        results: [
          { id: 'a', ok: true },
          { id: 'b', ok: false, error: 'Busy' },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ results: [{ id: 'b', ok: true }] }))
    .mockResolvedValueOnce(success());
  vi.stubGlobal('fetch', request);
  render(<OperatorBroadcast />);
  fireEvent.click(screen.getByRole('button', { name: 'Broadcast' }));
  await waitFor(() =>
    expect((screen.getByText('Everyone') as HTMLButtonElement).disabled).toBe(false),
  );
  function compose() {
    fireEvent.click(screen.getByText('Everyone'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByText('Send to 2'));
  }
  compose();
  await screen.findByText(/Delivery not confirmed/);
  fireEvent.click(screen.getByText('Send to 2'));
  await screen.findByText(/Busy/);
  fireEvent.click(screen.getByText('Send to 1'));
  await screen.findByText('Sent to 1 of 1.');
  compose();
  await screen.findByText('Sent to 2 of 2.');
  const [first, replay, retry, next] = request.mock.calls
    .slice(1)
    .map(([, init]) => JSON.parse(init.body));
  expect(first.sendId).toMatch(
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  expect(replay).toEqual(first);
  expect(retry).toEqual({ ...first, recipientIds: ['b'] });
  expect(next.sendId).not.toBe(first.sendId);
});
it('starts a new send even for a trailing space after an uncertain response', async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ recipients: [{ id: 'a', name: 'One', kind: 'agent' }] }))
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce(Response.json({ results: [{ id: 'a', ok: true }] }));
  vi.stubGlobal('fetch', request);
  render(<OperatorBroadcast />);
  fireEvent.click(screen.getByRole('button', { name: 'Broadcast' }));
  await waitFor(() =>
    expect((screen.getByText('Everyone') as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(screen.getByText('Everyone'));
  for (const value of ['hello', 'hello ']) {
    fireEvent.change(screen.getByRole('textbox'), { target: { value } });
    fireEvent.click(screen.getByText('Send to 1'));
    await screen.findByText(value === 'hello' ? /Delivery not confirmed/ : /Sent to 1 of 1/);
  }
  const [first, edited] = request.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body));
  expect(edited.message).toBe('hello ');
  expect(edited.sendId).not.toBe(first.sendId);
});

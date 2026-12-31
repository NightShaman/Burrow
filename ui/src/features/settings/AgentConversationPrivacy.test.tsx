import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { AgentConversationPrivacy } from './AgentConversationPrivacy';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
const apiMock = vi.mocked(api);
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it.each([true, false])('loads %s and saves the opposite choice', async (enabled) => {
  apiMock
    .mockResolvedValueOnce({ ok: true, enabled })
    .mockResolvedValueOnce({ ok: true, enabled: !enabled });
  render(<AgentConversationPrivacy />);
  const control = await screen.findByRole<HTMLInputElement>('checkbox', {
    name: 'Agent Conversation Privacy',
  });
  expect(control.checked).toBe(enabled);
  fireEvent.click(control);
  expect(apiMock).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Discard'));
  expect(control.checked).toBe(enabled);
  fireEvent.click(control);
  fireEvent.click(screen.getByText('Save changes'));
  expect(apiMock).toHaveBeenLastCalledWith('/api/settings/agent-conversation-privacy', {
    method: 'PUT',
    body: JSON.stringify({ enabled: !enabled }),
  });
  await waitFor(() => expect(control.checked).toBe(!enabled));
});
it('retains a failed privacy draft until discard', async () => {
  apiMock
    .mockResolvedValueOnce({ ok: true, enabled: false })
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ ok: true, enabled: false });
  render(<AgentConversationPrivacy />);
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByRole('alert');
  expect(screen.getByText('Unsaved changes')).toBeTruthy();
  fireEvent.click(screen.getByText('Discard'));
  expect((await screen.findByRole<HTMLInputElement>('checkbox')).checked).toBe(false);
});
it.each(['false', 1])('rejects nonboolean ok %s on load and save', async (ok) => {
  apiMock
    .mockResolvedValueOnce({ ok, enabled: true })
    .mockResolvedValueOnce({ ok: true, enabled: false })
    .mockResolvedValueOnce({ ok, enabled: true });
  render(<AgentConversationPrivacy />);
  fireEvent.click(await screen.findByText('Reload setting'));
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/Could not confirm conversation privacy/);
  expect(screen.getByText('Unsaved changes')).toBeTruthy();
});

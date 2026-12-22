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
  expect(apiMock).toHaveBeenLastCalledWith('/api/settings/agent-conversation-privacy', {
    method: 'PUT',
    body: JSON.stringify({ enabled: !enabled }),
  });
  await waitFor(() => expect(control.checked).toBe(!enabled));
});
it('does not claim privacy is on after an uncertain write and reloads the saved state', async () => {
  apiMock
    .mockResolvedValueOnce({ ok: true, enabled: false })
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ ok: true, enabled: false });
  render(<AgentConversationPrivacy />);
  fireEvent.click(await screen.findByRole('checkbox'));
  await screen.findByRole('alert');
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(screen.getByText('Reload setting'));
  expect((await screen.findByRole<HTMLInputElement>('checkbox')).checked).toBe(false);
});

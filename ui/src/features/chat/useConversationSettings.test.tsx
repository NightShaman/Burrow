import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { useConversationSettings } from './useConversationSettings';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));

it('scopes an in-flight room override independently from another room and Private', async () => {
  let finish!: (data: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  vi.mocked(api).mockImplementation(async (_path, options) =>
    options?.method === 'PATCH' ? pending : { ok: true, projectId: null, models: {} },
  );
  const { result, rerender } = renderHook(
    ({ room }: { room: string | null }) =>
      useConversationSettings(
        room ? { channelId: room } : { agentId: 'alpha', sessionId: 'notes' },
      ),
    { initialProps: { room: 'room one' } as { room: string | null } },
  );
  await waitFor(() => expect(result.current.data).toBeTruthy());
  const model = {
    modelConnectionId: 'provider',
    model: 'next',
    effort: 'high',
    thinkingMode: null,
  };
  let write!: Promise<unknown>;
  act(() => {
    write = result.current.write({ models: { alpha: model } });
  });
  rerender({ room: 'room two' });
  await waitFor(() => expect(result.current.data?.models).toEqual({}));
  expect(result.current.pending).toBe(0);
  await act(async () => {
    finish({ ok: true, projectId: null, models: { alpha: model } });
    await write;
  });
  expect(result.current.data?.models).toEqual({});
  expect(vi.mocked(api).mock.calls.find(([, init]) => init?.method === 'PATCH')).toEqual([
    '/api/conversation-settings?channelId=room+one',
    expect.objectContaining({ body: JSON.stringify({ models: { alpha: model } }) }),
  ]);
  rerender({ room: null });
  await waitFor(() => expect(result.current.data?.models).toEqual({}));
  expect(api).toHaveBeenCalledWith(
    '/api/conversation-settings?agentId=alpha&sessionId=notes',
    expect.anything(),
  );
});

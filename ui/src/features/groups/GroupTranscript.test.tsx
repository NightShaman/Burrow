import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import type { Agent } from '../../app/types';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { watchGroupChannel } from './groupChannelEvents';
import { GroupChannelsPage } from './GroupChannelsPage';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
vi.mock('./groupChannelEvents', () => ({ watchGroupChannel: vi.fn() }));

afterEach(cleanup);

it('keeps the other participant’s live row when one participant’s answer is saved', async () => {
  let refresh!: () => void;
  vi.mocked(watchGroupChannel).mockImplementation(async (_, __, onChange) => {
    refresh = onChange;
    return new Promise(() => {});
  });
  const alpha = {
    runId: 'alpha-run',
    agentId: 'alpha',
    status: 'running',
    answerText: 'Alpha streaming',
  };
  const beta = {
    runId: 'beta-run',
    agentId: 'beta',
    status: 'running',
    answerText: 'Beta streaming',
  };
  const channel = {
    id: 'shared-transcript',
    generation: 'room-generation',
    name: 'Shared transcript',
    participantAgentIds: ['alpha', 'beta'],
    runs: [alpha, beta],
    turns: [] as { id: string; runId: string; authorId: string; role: string; content: string }[],
  };

  vi.mocked(api).mockImplementation(async (path) =>
    path === '/api/settings/identities' ? {} : { channel },
  );
  const agents = channel.participantAgentIds.map<Agent>((id) => ({
    id,
    name: id,
    enabled: true,
    avatar: '',
    activity: 'Idle',
    context: null,
    provider: '',
    model: '',
    effort: '',
    temperature: 0,
    workspace: '',
    files: [],
    subagents: [],
  }));
  const view = render(<GroupChannelsPage channelId={channel.id} agents={agents} />, {
    wrapper: ConfirmProvider,
  });
  await screen.findByText('Alpha streaming');
  const viewport = within(view.container.querySelector<HTMLElement>('.group-messages')!);
  const betaRow = viewport.getByText('Beta streaming').closest('.message');
  expect(betaRow).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Stop alpha' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Stop beta' })).toBeTruthy();

  channel.runs = [{ ...alpha, status: 'completed', answerText: 'Alpha saved' }, beta];
  channel.turns = [
    {
      id: 'alpha-entry',
      runId: alpha.runId,
      authorId: alpha.agentId,
      role: 'assistant',
      content: 'Alpha saved',
    },
  ];
  await act(async () => refresh());

  await viewport.findByText('Alpha saved');
  expect(viewport.getAllByText('Alpha saved')).toHaveLength(1);
  expect(viewport.queryByText('Alpha streaming')).toBeNull();
  expect(viewport.getByText('Beta streaming').closest('.message')).toBe(betaRow);
  expect(screen.queryByRole('button', { name: 'Stop alpha' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop beta' })).toBeTruthy();
});

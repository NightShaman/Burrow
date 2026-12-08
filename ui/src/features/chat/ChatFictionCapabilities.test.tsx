import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatComposer } from './ChatComposer';
import { ChatTranscript } from './ChatTranscript';
import { api } from '../../app/api';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
afterEach(cleanup);

it.each(['/stop', '$project design'])(
  'treats %s as literal fiction without operational menus or requests',
  (draft) => {
    const onSend = vi.fn();
    render(
      <ChatComposer
        commandsEnabled={false}
        projectContextEnabled={false}
        draft={draft}
        setDraft={() => {}}
        attached={[]}
        onAttach={() => {}}
        onRemoveAttachment={() => {}}
        onSend={onSend}
        placeholder="Message…"
        selectedAgentId="not-an-agent"
        sessionId="fiction"
      />,
    );
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(api).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSend).toHaveBeenCalledOnce();
  },
);

it('renders literal slash dialogue and cast identities without operational agent records', () => {
  const character = { id: 'fictional-role', name: 'Narrator', avatar: 'N' };
  render(
    <ChatTranscript
      selected={character}
      parent={character}
      operator={{ name: 'My King', avatar: 'K' }}
      isNewSession={false}
      hideChatCommands={false}
      identityForTurn={(turn) =>
        turn.id === 'reply' ? { name: 'Other character', avatar: 'O' } : undefined
      }
      turns={[
        { id: 'input', type: 'message', role: 'user', content: '/dance' },
        { id: 'reply', type: 'message', role: 'assistant', content: 'The scene continues.' },
      ]}
      isLoading={false}
      error=""
      isSending={false}
      activeRunId=""
      liveProgress={[]}
      liveAnswer=""
    />,
  );
  expect(screen.getByText('/dance')).toBeTruthy();
  expect(screen.getByLabelText('Other character avatar')).toBeTruthy();
  expect(screen.queryByText('Minion stream')).toBeNull();
});

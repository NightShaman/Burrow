import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Agent } from '../../app/types';
import { GroupChatPanel } from './GroupChatPanel';
afterEach(cleanup);
const activity = { enabled: [], toggle: vi.fn(), unavailable: false };
const groupControls = () => ({
  isOpen: false,
  isCreating: false,
  isDeleting: false,
  deleteTarget: null,
  deleteError: '',
  requestDelete: vi.fn(),
  cancelDelete: vi.fn(),
  renameRoom: vi.fn(),
  syncRoomName: vi.fn(),
  deleteGroup: async () => {},
  open: vi.fn(),
  reload: vi.fn(),
  name: '',
  setName: vi.fn(),
  agentIds: [],
  error: '',
  close: vi.fn(),
  toggleAgent: vi.fn(),
  create: async () => {},
  rooms: [],
  roomsLoading: false,
  roomsError: '',
  openExisting: vi.fn(),
});
it('shows Menagerie avatar in group selection without changing checkbox behavior', () => {
  const avatar = 'data:image/webp;base64,cmVzaWRlbnQ=';
  const toggleAgent = vi.fn();
  const resident: Agent = {
    id: 'gerald',
    name: 'Gerald',
    avatar,
    enabled: true,
    activity: 'Idle',
    context: null,
    provider: '',
    model: '',
    effort: '',
    temperature: 1,
    subagents: [],
    modAgent: { ownerModId: 'burrow-menagerie', capabilities: {}, visibility: { agents: false } },
  };
  render(
    <GroupChatPanel
      activity={activity}
      agents={[resident, { ...resident, id: 'kerning', name: 'Kerning', avatar: 'K' }]}
      group={{ ...groupControls(), isOpen: true, agentIds: [], toggleAgent }}
    />,
  );
  const checkbox = screen.getByRole('checkbox', { name: 'Gerald' });
  expect(checkbox.closest('label')?.querySelector('img')?.getAttribute('src')).toBe(avatar);
  fireEvent.click(checkbox);
  expect(toggleAgent).toHaveBeenCalledWith('gerald');
  expect(document.querySelectorAll('.group-participant img')).toHaveLength(1);
  expect(screen.getByRole('checkbox', { name: 'Kerning' })).toBeTruthy();
});

it('edits the selected room by ID and keeps the proposed name for retry', async () => {
  const renameRoom = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(undefined);
  const rooms = ['first', 'second'].map((id) => ({
    id,
    name: 'Studio',
    participantAgentIds: ['a', 'b'],
  }));
  render(
    <GroupChatPanel
      activity={activity}
      agents={[]}
      group={{ ...groupControls(), rooms, renameRoom }}
    />,
  );
  const trigger = screen.getAllByRole('button', { name: 'Room options for Studio' })[1];
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Studio' }));
  const input = screen.getByRole('textbox', { name: 'New room name' });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: '   ' } });
  expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(input, { target: { value: 'Council' } });
  fireEvent.click(screen.getByText('Save'));
  expect((await screen.findByRole('alert')).textContent).toContain('offline');
  expect(renameRoom).toHaveBeenCalledWith('second', 'Council');
  expect(screen.getByDisplayValue('Council')).toBe(input);
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename Studio' }));
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(document.activeElement).toBe(trigger);
  expect(renameRoom).toHaveBeenCalledTimes(2);
});

it('keeps the per-room switch separate from navigation and exposes deletion through the keyboard menu', () => {
  const group = {
    ...groupControls(),
    rooms: [{ id: 'a', name: 'Council', participantAgentIds: [] }],
  };
  render(<GroupChatPanel activity={activity} agents={[]} group={group} />);
  fireEvent.click(screen.getByRole('switch', { name: 'Auto-open Council' }));
  expect(activity.toggle).toHaveBeenCalledWith('a', true);
  expect(group.openExisting).not.toHaveBeenCalled();
  const more = screen.getByRole('button', { name: 'Room options for Council' });
  fireEvent.click(more);
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Rename Council' }));
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete Council' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(document.activeElement).toBe(more);
  expect(screen.queryByRole('menu')).toBeNull();
  fireEvent.click(more);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete Council' }));
  expect(group.requestDelete).toHaveBeenCalledWith(group.rooms[0]);
});

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { conversationCacheStorageKey } from '../chat/chatConversationCache';
import { archiveSessionsCacheStorageKey } from '../tasks/archiveCache';
import { Brains } from './BrainsPage';
import { AgentAmnesia } from './AgentAmnesia';

const catalog = {
  ok: true,
  activeId: 'current',
  eras: [
    { id: 'current', name: 'Today', createdAt: '2026-05-08' },
    { id: 'older', name: 'Yesterday', createdAt: '2026-05-07' },
    { id: 'first', name: 'Start', createdAt: '2026-05-01' },
  ],
};
const archive = {
  ok: true,
  items: [
    { id: 'id1', title: 'First', content: 'Private text' },
    {
      id: 'id2',
      revision: 7,
      title: 'Second',
      content: 'Another entry',
      sourceRefs: ['session:abc'],
    },
  ],
  nextOffset: 23,
};
const owner = { agentId: 'owner/a', expectedActiveId: 'current' };
const button = (name: string) => screen.getByRole('button', { name });
const select = (name: string, value: string) =>
  fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });

async function openDialog(mode: 'archive' | 'manage' = 'manage') {
  const request = vi.fn().mockResolvedValueOnce(Response.json(catalog));
  vi.stubGlobal('fetch', request);
  const reload = vi.fn();
  render(
    <ConfirmProvider>
      <AgentAmnesia
        mode={mode}
        agentId={owner.agentId}
        agentName="Agent A"
        onClose={vi.fn()}
        onSuccess={reload}
      />
    </ConfirmProvider>,
  );
  await screen.findByText('Active era: Today');
  return { request, reload };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('Agent Amnesia', () => {
  it('opens only on demand for the Brains resource owner and discards reads on owner loss', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }))
      .mockResolvedValueOnce(Response.json(catalog))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    vi.stubGlobal('fetch', request);
    const a = { id: 'visible', resourceId: owner.agentId, name: 'Agent A' };
    const b = { id: 'b', name: 'Agent B' };
    const page = (agents: (typeof b)[]) => (
      <ConfirmProvider>
        <Brains agents={agents as never} />
      </ConfirmProvider>
    );
    const view = render(page([a, b]));
    await screen.findByText('No saved memories for this agent.');
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Agent Amnesia')).toBeNull();
    fireEvent.click(button('Memory archives'));
    await screen.findByText('Active era: Today');
    expect(request.mock.calls[1][0]).toBe('/api/memory/eras?agentId=owner%2Fa');
    expect(screen.queryByText('Switch to this era')).toBeNull();
    expect(screen.queryByLabelText('New era name')).toBeNull();
    expect(screen.queryByRole('option', { name: /Today/ })).toBeNull();
    expect(button('Inspect archive')).toHaveProperty('disabled', true);
    select('Dormant era', 'older');
    fireEvent.click(button('Inspect archive'));
    view.rerender(page([b]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(request.mock.calls[2][1].signal.aborted).toBe(true);
    expect(screen.getByLabelText('Agent owner')).toHaveProperty('value', 'b');
  });

  it('requires a nonblank name and confirmation, then activates the new era and invalidates local history', async () => {
    const { request, reload } = await openDialog();
    localStorage.setItem(conversationCacheStorageKey, 'chat');
    localStorage.setItem(archiveSessionsCacheStorageKey, 'history');
    localStorage.setItem('unrelated', 'preserved');
    const field = screen.getByLabelText('New era name');
    fireEvent.change(field, { target: { value: '  ' } });
    expect(button('Create and activate')).toHaveProperty('disabled', true);
    fireEvent.change(field, { target: { value: '  New season  ' } });
    fireEvent.click(button('Create and activate'));
    expect(screen.getByRole('alertdialog').textContent).toContain('“Today” will become dormant');
    fireEvent.click(button('Cancel'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(Response.json({ ok: true }));
    fireEvent.click(button('Create and activate'));
    fireEvent.click(button('Confirm and reload'));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(request.mock.calls[1][0]).toBe('/api/memory/eras');
    expect(request.mock.calls[1][1].method).toBe('POST');
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
      ...owner,
      action: 'create',
      name: 'New season',
    });
    expect(localStorage.getItem(conversationCacheStorageKey)).toBeNull();
    expect(localStorage.getItem(archiveSessionsCacheStorageKey)).toBeNull();
    expect(localStorage.getItem('unrelated')).toBe('preserved');
  });

  it('switches without reading the archive and reports conflicts without clearing history or reloading', async () => {
    const { request, reload } = await openDialog();
    localStorage.setItem(conversationCacheStorageKey, 'chat');
    request.mockResolvedValueOnce(
      Response.json({ ok: false, error: 'era_conflict' }, { status: 409 }),
    );
    select('Dormant era', 'first');
    fireEvent.click(button('Switch to this era'));
    fireEvent.click(button('Confirm and reload'));
    expect((await screen.findByRole('alert')).textContent).toContain('era_conflict');
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
      ...owner,
      action: 'switch',
      eraId: 'first',
    });
    expect(localStorage.getItem(conversationCacheStorageKey)).toBe('chat');
    expect(reload).not.toHaveBeenCalled();
    expect(button('Close')).toHaveProperty('disabled', false);
  });

  it('resumes a dormant era after confirmation and reloads only on success', async () => {
    const { request, reload } = await openDialog();
    request.mockResolvedValueOnce(Response.json({ ok: true }));
    select('Dormant era', 'older');
    fireEvent.click(button('Switch to this era'));
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(button('Confirm and reload'));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({
      ...owner,
      action: 'switch',
      eraId: 'older',
    });
  });

  it('loads each dormant page explicitly, clears stale results, and offers no restore outside Brains', async () => {
    const { request } = await openDialog('archive');
    select('Dormant era', 'older');
    for (const section of ['dreams', 'tiddle', 'working', 'handoffs', 'evidence', 'sessions']) {
      select('Archive section', section);
      expect(screen.getByRole('combobox', { name: 'Archive section' })).toHaveProperty(
        'value',
        section,
      );
    }
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(Response.json(archive)).mockResolvedValueOnce(
      Response.json({
        ...archive,
        items: [{ id: 'last', title: 'Last', content: 'More' }],
        nextOffset: null,
      }),
    );
    fireEvent.click(button('Inspect archive'));
    await screen.findByText('Private text');
    expect(screen.queryByText('Restore this Brain')).toBeNull();
    fireEvent.click(button('Next archive page'));
    await screen.findByText('Last');
    expect(screen.queryByText('Next archive page')).toBeNull();
    select('Archive section', 'brains');
    expect(screen.queryByText('Last')).toBeNull();
    expect(request.mock.calls.slice(1).map(([url]) => url)).toEqual(
      [0, 23].map(
        (offset) =>
          `/api/memory/eras/archive?agentId=owner%2Fa&eraId=older&section=sessions&offset=${offset}`,
      ),
    );
    request.mockResolvedValueOnce(Response.json(archive));
    fireEvent.click(button('Inspect archive'));
    await screen.findByText('Private text');
    select('Dormant era', 'first');
    expect(screen.queryByText('Private text')).toBeNull();
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('restores only the selected Brain by ID, leaving source references to the server', async () => {
    const { request, reload } = await openDialog('archive');
    request
      .mockResolvedValueOnce(Response.json(archive))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    select('Dormant era', 'older');
    fireEvent.click(button('Inspect archive'));
    await screen.findByText('Sources: session:abc');
    expect(request.mock.calls[1][0]).toContain('section=brains&offset=0');
    fireEvent.click(within(screen.getAllByRole('article')[1]).getByText('Restore this Brain'));
    expect(screen.getByRole('alertdialog').textContent).toContain('Copy only “Second”');
    fireEvent.click(button('Confirm and reload'));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledTimes(3);
    expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({
      ...owner,
      action: 'restore',
      eraId: 'older',
      memoryId: 'id2',
      expectedRevision: 7,
    });
  });
});

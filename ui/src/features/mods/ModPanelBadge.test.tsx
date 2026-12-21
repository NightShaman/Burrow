import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { loadModDiscovery, modsChangedEvent } from '../../app/modPanels';
import { useModDiscovery } from '../../app/useModDiscovery';
import { ModPanelBadge } from './ModPanelBadge';

const path = '/api/mods/example/count';
const mod = {
  id: 'example',
  status: 'loaded',
  ui: { controlUrl: '/api/mods/example/~ui/1/control.js' },
  contributions: { panelBadge: path },
};
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('admits only owned badge paths on active control tabs without losing ordinary tabs', async () => {
  for (const panelBadge of [
    path,
    'https://example.org',
    '/api/mods/other/count',
    '/api/mods/example/%2e%2e/other',
    '/api/mods/example/_core/a',
    path + '?x',
    {},
    null,
  ]) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ mods: [{ ...mod, contributions: { panelBadge } }] })),
    );
    const { modPanels } = await loadModDiscovery();
    expect(modPanels).toHaveLength(1);
    expect(modPanels[0].panelBadge).toBe(panelBadge === path ? path : undefined);
  }
});

function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

function Tabs({ open }: { open: () => void }) {
  const { modPanels } = useModDiscovery();
  return modPanels.map((panel) => (
    <button key={panel.modId} onClick={open}>
      {panel.name}
      {panel.panelBadge && <ModPanelBadge panel={panel} />}
    </button>
  ));
}

it('keeps the tab usable while pending or broken, renders only text, drops late data and stops on disable', async () => {
  vi.useFakeTimers();
  let active = true;
  const first = deferred(),
    late = deferred();
  const read = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(Response.json({ error: 'denied' }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ text: { bad: true } }))
    .mockReturnValueOnce(late.promise);
  const open = vi.fn();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) =>
      url === path ? read(init) : Response.json({ mods: [{ ...mod, active }] }),
    ),
  );
  await act(async () => {
    render(<Tabs open={open} />);
  });
  const tab = screen.getByRole('button', { name: 'example' });
  fireEvent.click(tab);
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ redirect: 'error', mode: 'same-origin' }),
  );
  await act(async () => first.resolve(Response.json({ text: '<b>1</b>', title: 'Info' })));
  expect(screen.getByTitle('Info').textContent).toBe('<b>1</b>');
  expect(tab.querySelector('b')).toBeNull();
  const poll = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
  await poll();
  fireEvent.click(tab);
  expect(open).toHaveBeenCalledTimes(2);
  expect(tab.textContent).toBe('example');
  await poll();
  expect(tab.textContent).toBe('example');
  await poll();
  expect(read).toHaveBeenCalledTimes(4);
  active = false;
  await act(async () => {
    window.dispatchEvent(new Event(modsChangedEvent));
  });
  expect(read.mock.calls[3][0].signal.aborted).toBe(true);
  expect(screen.queryByRole('button')).toBeNull();
  await act(async () => late.resolve(Response.json({ text: 'late' })));
  await poll();
  expect(read).toHaveBeenCalledTimes(4);
  expect(screen.queryByText('late')).toBeNull();
});

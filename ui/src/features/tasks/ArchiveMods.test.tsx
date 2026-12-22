import archiveCss from './archive.css?raw';
import { archiveRepository } from './archiveRepository';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Archive } from './ArchivePage';
const modArchives = [
  { modId: 'fixture', name: 'Fixture archive', archiveUrl: '/api/mods/fixture/ui/archive.js' },
];
vi.mock('./WorkflowEventsArchiveShelf', () => ({
  WorkflowEventsArchiveShelf: () => <div>Workflow shelf</div>,
}));
vi.mock('../mods/ModArchiveHost', () => ({
  ModArchiveHost: ({ date }: { date: string }) => (
    <div data-testid="mod-date">{date || 'all dates'}</div>
  ),
}));
const emptyPage = { items: [], nextCursor: null, hasMore: false };
vi.mock('./archiveRepository', () => ({
  archiveRepository: {
    listContinuityCards: async () => emptyPage,
    listCalendarAvailability: async (kind: 'sessions' | 'dreams', month: string) => ({
      ok: true as const,
      kind,
      month,
      dates: [],
    }),
    listDreams: async () => emptyPage,
    listSessions: async () => emptyPage,
  },
}));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
it('renders discovered Archive contributions, passes calendar date and removes disabled destinations', async () => {
  const view = render(
    <Archive repository={archiveRepository} agents={[]} modArchives={modArchives} />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Fixture archive' }));
  expect(screen.getByTestId('mod-date').textContent).toBe('all dates');
  expect(
    screen.getByText('Date availability is not provided by this mod; all dates remain selectable.'),
  ).toBeTruthy();
  for (const button of document.querySelectorAll('.archive-calendar-grid button')) {
    expect(button.getAttribute('aria-busy')).toBe('false');
  }
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  const day = screen
    .getAllByRole('button')
    .find((button) => /^Select \d{4}-\d{2}-01$/.test(button.getAttribute('aria-label') || ''))!;
  fireEvent.click(day);
  expect(screen.getByTestId('mod-date').textContent).toBe(
    day.getAttribute('aria-label')?.replace('Select ', ''),
  );
  fireEvent.click(screen.getByRole('button', { name: 'All dates' }));
  expect(screen.getByTestId('mod-date').textContent).toBe('all dates');
  view.rerender(<Archive repository={archiveRepository} agents={[]} modArchives={[]} />);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Fixture archive' })).toBeNull());
  expect(screen.queryByTestId('mod-date')).toBeNull();
});

it('hides global heading filters for mods and restores them for Workflow Events', async () => {
  const { container } = render(
    <Archive repository={archiveRepository} agents={[]} modArchives={modArchives} />,
  );
  const tools = container.querySelector('.archive-heading-tools') as HTMLDivElement;
  expect(tools.hidden).toBe(false);
  fireEvent.click(await screen.findByRole('button', { name: 'Fixture archive' }));
  expect(tools.hidden).toBe(true);
  expect(archiveCss).toMatch(
    /\.archive-heading-tools\[hidden\]\s*\{\s*display\s*:\s*none\s*;?\s*\}/,
  );
  fireEvent.click(screen.getByRole('button', { name: /Workflow Events/i }));
  expect(tools.hidden).toBe(false);
  expect(screen.getByPlaceholderText('Search workflow events')).toBeTruthy();
});

it('requires an active exact Archive type and never replays a disabled reference on re-enable', () => {
  const destination = { kind: 'mod' as const, modId: 'fixture', type: 'report', id: 'item' };
  const shelf = (references: string[]) => (
    <Archive
      repository={archiveRepository}
      agents={[]}
      modArchives={[{ ...modArchives[0], references }]}
      initialReference={destination}
    />
  );
  const view = render(shelf(['report']));
  expect(screen.getByTestId('mod-date')).toBeTruthy();
  view.rerender(shelf(['other']));
  expect(screen.queryByTestId('mod-date')).toBeNull();
  expect(screen.getByText(/Mod reference is unavailable/)).toBeTruthy();
  view.rerender(shelf(['report']));
  expect(screen.queryByTestId('mod-date')).toBeNull();
});

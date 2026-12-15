import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ForgeArchiveShelf } from './ForgeArchiveShelf';
const api = vi.hoisted(() => vi.fn());
vi.mock('../../app/api', () => ({ api }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.resetAllMocks();
});
const record = {
  id: 'run-1',
  jobId: 'job-1',
  connectionId: 'c1',
  modelId: 'image-maker',
  mode: 'image',
  kind: 'image',
  prompt: 'Long retained castle prompt',
  status: 'succeeded',
  createdAt: '2026-10-25T12:00:00Z',
  updatedAt: '2026-10-25T12:01:00Z',
  deletedAt: '2026-10-25T12:02:00Z',
  agentId: 'a1',
  calls: [{ operation: 'generate' }],
  outcome: { status: 'succeeded', artifactCount: 1 },
};
function shelf(props = {}) {
  return (
    <ForgeArchiveShelf
      agents={[]}
      selectedAgent=""
      selectedDate=""
      search=""
      onDates={vi.fn()}
      {...props}
    />
  );
}
it('shows retained prompt/calls/outcome without media links or delete controls', async () => {
  api.mockResolvedValue({ records: [record] });
  render(shelf());
  fireEvent.click(await screen.findByRole('button', { name: /image-maker/ }));
  expect(
    screen.getByText('Long retained castle prompt', { selector: '.forge-evidence-prompt' }),
  ).toBeTruthy();
  expect(screen.getByText(/"operation": "generate"/)).toBeTruthy();
  expect(screen.getByText(/"artifactCount": 1/)).toBeTruthy();
  expect(screen.getByText(/Job and media deleted from Forge/)).toBeTruthy();
  expect(document.querySelector('img,audio,video,a[download]')).toBeNull();
  expect(screen.queryByRole('button', { name: /^Delete creation$/ })).toBeNull();
});
it.each(['2026-10-31T23:59:59Z', '2026-11-01T00:00:01Z'])(
  'filters search, date and agent and updates calendar availability at %s',
  async (now) => {
    // Cover the CI month boundary without replacing async rendering/effect timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    api.mockResolvedValue({ records: [record] });
    const onDates = vi.fn();
    const view = render(shelf({ search: 'castle', onDates }));
    await screen.findByRole('button', { name: /image-maker/ });
    // The record can be visible before its passive calendar-availability effect runs.
    await waitFor(() => expect(onDates).toHaveBeenCalledWith([expect.stringMatching(/^2026-10-/)]));
    for (const filter of [
      { search: 'no match' },
      { selectedDate: '2020-01-01' },
      { selectedAgent: 'other' },
    ]) {
      view.rerender(shelf(filter));
      expect(screen.getByText('No Forge runs match.')).toBeTruthy();
    }
  },
);
it('recovers from failed evidence request', async () => {
  api.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ records: [record] });
  render(shelf());
  await screen.findByText('Could not load Forge evidence: offline');
  fireEvent.click(screen.getByRole('button', { name: 'Retry Forge evidence' }));
  await screen.findByRole('button', { name: /image-maker/ });
});

it('shows normalized inputs and ordered previews without losing missing source identities', async () => {
  const inputs = {
    implicitSelection: false,
    imageOptions: { outputFormat: 'gif', size: '512x768', frameCount: 7, frameDurationMs: 150 },
    references: [
      {
        kind: 'sheet',
        name: 'A',
        role: 'custom',
        customRole: 'Markings',
        sha256: 'abc',
        id: 'rev',
      },
      {
        kind: 'artifact',
        name: 'previous.png',
        jobId: 'previous',
        artifactId: 'first',
        sha256: 'xyz',
      },
      { kind: 'private' },
    ],
  };
  api.mockResolvedValue({ records: [{ ...record, inputs }] });
  render(shelf());
  fireEvent.click(await screen.findByRole('button', { name: /image-maker/ }));
  for (const text of ['Explicit', 'gif', '512x768', '7', '150', 'Private Mod reference'])
    expect(screen.getByText(text)).toBeTruthy();
  const imgs = screen.getAllByRole('img');
  expect(imgs.map((i) => i.getAttribute('src'))).toEqual([
    '/api/forge/jobs/job-1/references/0',
    '/api/forge/jobs/job-1/references/1',
  ]);
  fireEvent.error(imgs[0]);
  expect(screen.getByText(/Reference sheet · A · Markings/)).toBeTruthy();
  expect(screen.getByText('Preview unavailable')).toBeTruthy();
});
it('distinguishes mode defaults, video options and historical gaps', async () => {
  api.mockResolvedValue({
    records: [
      record,
      {
        ...record,
        id: 'video',
        modelId: 'movies',
        inputs: {
          implicitSelection: true,
          videoOptions: { workflow: 'image-to-video', durationSeconds: 5, resolution: '720p' },
          references: [],
        },
      },
    ],
  });
  render(shelf());
  fireEvent.click(await screen.findByRole('button', { name: /movies/ }));
  for (const text of ['Mode default', 'image-to-video', '720p', '5', 'No references recorded.'])
    expect(screen.getByText(text)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /image-maker/ }));
  expect(screen.getByText(/Options and references were not recorded/)).toBeTruthy();
});

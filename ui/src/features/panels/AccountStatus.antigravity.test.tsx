import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { antigravityGroups, antigravityWindowLabels } from '../../app/antigravityUsage';
import type { SavedProvider } from '../../app/types';
import { AccountRailSettings } from '../settings/AccountRailSettings';
import { AccountStatus, AccountStatusV2 } from './AccountStatus';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));

const providers: SavedProvider[] = ['First / +?', 'Second'].map((id, index) => ({
  id,
  provider: index ? 'Work' : 'Personal',
  apiType: 'antigravity',
  url: '',
  apiKey: '',
  models: [],
  oauthConfigured: true,
}));

const windowFor = (group: number, index: number, remainingPercent: number) => ({
  key: String(index),
  group: antigravityGroups[group],
  label: antigravityWindowLabels[index],
  remainingPercent,
  resetAt: null,
});
const response = (...windows: ReturnType<typeof windowFor>[]) => ({ ok: true, usage: { windows } });

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('keeps a slow account independent and replaces missing or zero windows on refresh', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let finishSlow!: (value: unknown) => void;
  vi.mocked(api).mockImplementation((path) =>
    path.endsWith('Second')
      ? new Promise((resolve) => {
          finishSlow = resolve;
        })
      : Promise.resolve(response(windowFor(0, 1, 83), windowFor(0, 0, 0), windowFor(1, 0, 23))),
  );
  const { container } = render(<AccountStatus providers={providers} />);
  await act(async () => {});
  const [gemini, claude, work] = within(container).getAllByRole('article');
  expect(within(gemini).getByText('0%')).toBeTruthy();
  expect(within(gemini).getByText('83%')).toBeTruthy();
  expect(within(gemini).getByText('Limit Exceeded')).toBeTruthy();
  expect(within(claude).getByText('23%')).toBeTruthy();
  expect(within(claude).getByText('—')).toBeTruthy();
  expect(within(work).getByText('Loading usage')).toBeTruthy();
  expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual([
    '/api/antigravity/oauth/usage?connectionId=First%20%2F%20%2B%3F',
    '/api/antigravity/oauth/usage?connectionId=Second',
  ]);
  expect(screen.queryByRole('button')).toBeNull();

  vi.mocked(api).mockResolvedValue(response(windowFor(0, 1, 42)));
  await act(async () => vi.advanceTimersByTime(30_000));
  expect(vi.mocked(api).mock.calls).toHaveLength(3);
  expect(within(gemini).getByText('42%')).toBeTruthy();
  expect(within(gemini).queryByText('0%')).toBeNull();
  expect(within(claude).getByText('No usage windows reported.')).toBeTruthy();

  await act(async () => finishSlow(response(windowFor(0, 0, 71))));
  expect(within(work).getByText('71%')).toBeTruthy();
  expect(within(gemini).queryByText('71%')).toBeNull();
});

it.each([AccountStatus, AccountStatusV2])(
  'persists group visibility and account order in %s',
  async (Rail) => {
    vi.mocked(api).mockResolvedValue(response(windowFor(0, 0, 11), windowFor(1, 0, 22)));
    const view = () => (
      <>
        <AccountRailSettings providers={providers} />
        <div data-testid="rail">
          <Rail providers={providers} />
        </div>
      </>
    );
    const first = render(view());
    await act(async () => {});
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show Gemini Models for Personal' }));
    const work = screen.getByRole('listitem', { name: /^Work,/ });
    work.focus();
    fireEvent.keyDown(work, { altKey: true, key: 'ArrowUp' });
    first.unmount();
    render(view());
    await act(async () => {});

    const rail = within(screen.getByTestId('rail'));
    expect(rail.getAllByText('Gemini Models')).toHaveLength(1);
    expect(rail.getAllByText('Claude and GPT models')).toHaveLength(2);
    expect(rail.getAllByText('11%')).toHaveLength(1);
    expect(rail.getAllByText('22%')).toHaveLength(2);
    expect(rail.getAllByText(/^(Work|Personal)$/)[0].textContent).toBe('Work');
    expect(
      (
        screen.getByRole('checkbox', {
          name: 'Show Gemini Models for Personal',
        }) as HTMLInputElement
      ).checked,
    ).toBe(false);
    expect(
      (screen.getByRole('checkbox', { name: 'Show Gemini Models for Work' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show Gemini Models for Personal' }));
    expect(rail.getAllByText('11%')).toHaveLength(2);
  },
);

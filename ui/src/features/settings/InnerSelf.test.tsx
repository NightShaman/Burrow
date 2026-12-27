import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { InnerSelf, ResetInnerSelf } from './InnerSelf';
vi.mock('../../app/api', () => ({ api: vi.fn() }));
const mock = vi.mocked(api);
const saved = {
  revision: 'rev',
  enabled: false,
  questions: ['Color?'],
  agents: ['A', 'B'].map((id) => ({
    id,
    name: id,
    enabled: true,
    answered: 1,
    generation: `${id}-1`,
    hasAnswers: true,
    answers: ['secret'],
  })),
};
function mount() {
  render(
    <ConfirmProvider>
      <InnerSelf />
    </ConfirmProvider>,
  );
}
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
it('only saves questionnaire fields, checks duplicates and refreshes the revision', async () => {
  mock
    .mockResolvedValueOnce(saved)
    .mockResolvedValueOnce({
      ...saved,
      enabled: true,
      revision: 'rev2',
      questions: ['Color?', 'Season?'],
    })
    .mockResolvedValueOnce(saved);
  mount();
  fireEvent.click(await screen.findByRole('checkbox'));
  fireEvent.click(screen.getByText('Add question'));
  const next = screen.getByLabelText('Question 2');
  fireEvent.change(next, { target: { value: ' Color? ' } });
  expect(screen.getByRole('alert').textContent).toContain('unique');
  fireEvent.change(next, { target: { value: ' Season? ' } });
  fireEvent.click(screen.getByText('Save Inner Self'));
  await screen.findByText('Saved.');
  expect(JSON.parse(String(mock.mock.calls[1][1]?.body))).toEqual({
    enabled: true,
    revision: 'rev',
    questions: ['Color?', 'Season?'],
  });
  fireEvent.change(screen.getByLabelText('Question 2'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByText('Save Inner Self'));
  await waitFor(() => expect(screen.queryByLabelText('Question 2')).toBeNull());
  expect(JSON.parse(String(mock.mock.calls[2][1]?.body))).toEqual({
    enabled: false,
    revision: 'rev2',
    questions: ['Color?'],
  });
});
it('resets only the selected generation after confirmation, never renders answers', async () => {
  mock.mockResolvedValue(saved);
  render(
    <ConfirmProvider>
      <ResetInnerSelf agentId="B" disabled={false} />
    </ConfirmProvider>,
  );
  fireEvent.click(screen.getByText('Reset Inner Self'));
  fireEvent.click(await screen.findByText('Cancel'));
  expect(mock).toHaveBeenCalledTimes(1);
  await waitFor(() =>
    expect(screen.getByText('Reset Inner Self')).toHaveProperty('disabled', false),
  );
  fireEvent.click(screen.getByText('Reset Inner Self'));
  fireEvent.click((await screen.findByRole('alertdialog')).querySelector('button.danger')!);
  await screen.findByText('Reset B’s Inner Self.');
  expect(document.body.textContent).not.toContain('secret');
  expect(mock.mock.calls[2][0]).toBe('/api/settings/inner-self/reset');
  expect(JSON.parse(String(mock.mock.calls[2][1]?.body))).toEqual({
    revision: 'rev',
    agentId: 'B',
    generation: 'B-1',
  });
});
it('surfaces failed reads without inventing defaults', async () => {
  mock.mockRejectedValueOnce(new Error('secret')).mockResolvedValueOnce(saved);
  mount();
  await screen.findByRole('alert');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(document.body.textContent).not.toContain('secret');
  fireEvent.click(screen.getByText('Reload saved settings'));
  await screen.findByRole('checkbox');
});

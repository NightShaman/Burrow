import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { UnsavedChangesProvider, useUnsavedNavigation } from '../../app/UnsavedChanges';
import type { SavedProvider } from '../../app/types';
import { CuratorSettings } from './CuratorSettings';

vi.mock('../../app/api', () => ({ api: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  document.body.removeAttribute('data-left');
});
const external = { kind: 'external', connectionId: 'saved', model: 'model-a', temperature: 0.1 };
const local = {
  kind: 'local',
  modelPath: 'models/saved.gguf',
  contextSize: 8192,
  gpuLayers: 3,
  temperature: 0.1,
};
const response = (selection: unknown) => ({
  ok: true,
  configured: true,
  available: true,
  selection,
});
const providers = [
  { id: 'saved', provider: 'Saved', models: ['model-a', 'model-b'] },
] as SavedProvider[];
function Leave() {
  const navigate = useUnsavedNavigation();
  return (
    <button onClick={() => navigate(() => document.body.setAttribute('data-left', 'yes'))}>
      Leave
    </button>
  );
}
async function mount(selection: unknown = external) {
  vi.mocked(api).mockResolvedValueOnce(response(selection));
  const view = render(
    <UnsavedChangesProvider>
      <CuratorSettings savedProviders={providers} />
      <Leave />
    </UnsavedChangesProvider>,
  );
  await waitFor(() =>
    expect((screen.getByRole('slider') as HTMLInputElement).disabled).toBe(false),
  );
  return view;
}
function put() {
  return vi
    .mocked(api)
    .mock.calls.filter(([, init]) => init?.method === 'PUT')
    .map(([, init]) => JSON.parse(init!.body as string));
}
function adjust(value = '0.3') {
  const slider = screen.getByRole('slider');
  fireEvent.pointerDown(slider);
  fireEvent.change(slider, { target: { value } });
  return slider;
}

it('keeps pointer, keyboard and blur edits local and saves temperature with the model', async () => {
  await mount(local);
  fireEvent.change(screen.getByLabelText('Model path'), { target: { value: 'draft.gguf' } });
  const slider = adjust();
  fireEvent.pointerUp(slider);
  fireEvent.keyUp(slider, { key: 'ArrowUp' });
  fireEvent.blur(slider);
  expect(put()).toEqual([]);
  const next = { ...local, modelPath: 'draft.gguf', temperature: 0.3 };
  vi.mocked(api).mockResolvedValueOnce(response(next));
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText('Tiddle settings saved.');
  expect(put()).toEqual([next]);
  fireEvent.pointerUp(adjust('0.4'));
  fireEvent.click(screen.getByText('Discard'));
  expect(slider).toHaveProperty('value', '0.3');
});
it('retains a failed draft for retry via the navigation guard', async () => {
  await mount();
  fireEvent.pointerUp(adjust());
  vi.mocked(api)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(response({ ...external, temperature: 0.3 }));
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText(/offline/);
  fireEvent.click(screen.getByText('Leave'));
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(document.body.getAttribute('data-left')).toBe('yes'));
  expect(put()).toEqual(Array(2).fill({ ...external, temperature: 0.3 }));
});
const invalidResponses = [
  ['missing selection', { ok: true, configured: true }],
  ['null selection', response(null)],
  ['missing configured flag', { ok: true, selection: external }],
  ['unconfigured selection', { ok: true, configured: false, selection: external }],
  ['unknown source', response({ kind: 'unknown' })],
  ['missing connection', response({ ...external, connectionId: undefined })],
  ['blank model', response({ ...external, model: ' ' })],
  ['missing local path', response({ ...local, modelPath: undefined })],
  ['invalid temperature', response({ ...external, temperature: '0.3' })],
  ['out-of-range temperature', response({ ...external, temperature: 0.8 })],
  ['invalid context size', response({ ...local, contextSize: 0 })],
  ['invalid GPU layers', response({ ...local, gpuLayers: '3' })],
] as const;

it.each(invalidResponses)(
  'fails closed on a %s read and retries the actual saved selection',
  async (_label, result) => {
    vi.mocked(api).mockResolvedValueOnce(result);
    render(<CuratorSettings savedProviders={providers} />);
    await screen.findByText('Could not load curator settings: Invalid curator settings response.');
    expect((screen.getByRole('slider') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('radio', { name: 'Local GGUF' }) as HTMLInputElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(put()).toEqual([]);
    vi.mocked(api).mockResolvedValueOnce(response(local));
    fireEvent.click(screen.getByText('Retry Tiddle Settings'));
    await waitFor(() =>
      expect((screen.getByRole('slider') as HTMLInputElement).disabled).toBe(false),
    );
    expect((screen.getByLabelText('Model path') as HTMLInputElement).value).toBe(local.modelPath);
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0.1');
  },
);

it.each([
  ...invalidResponses,
  ['unconfigured result', { ok: true, configured: false, selection: null }],
] as const)('keeps explicit Save dirty and guarded after a %s response', async (_label, result) => {
  await mount();
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'model-b' } });
  vi.mocked(api).mockResolvedValueOnce(result);
  fireEvent.click(screen.getByText('Leave'));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Save'));
  await screen.findByText('Could not save curator settings: Invalid curator settings response.');
  expect(screen.queryByText('Tiddle settings saved.')).toBeNull();
  expect(document.body.getAttribute('data-left')).toBeNull();
  expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('model-b');
  fireEvent.pointerUp(adjust());
  expect(put()).toHaveLength(1);
  fireEvent.click(screen.getByText('Leave'));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  vi.mocked(api).mockResolvedValueOnce(
    response({ ...external, model: 'model-b', temperature: 0.3 }),
  );
  fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Save'));
  await waitFor(() => expect(document.body.getAttribute('data-left')).toBe('yes'));
});

it.each([
  ...invalidResponses,
  ['unconfigured result', { ok: true, configured: false, selection: null }],
] as const)(
  'preserves a temperature draft and accepted selection after a %s save response',
  async (_label, result) => {
    await mount(local);
    fireEvent.change(screen.getByLabelText('Model path'), {
      target: { value: 'models/draft.gguf' },
    });
    vi.mocked(api).mockResolvedValueOnce(result);
    fireEvent.pointerUp(adjust());
    fireEvent.click(screen.getByText('Save changes'));
    await screen.findByText('Could not save curator settings: Invalid curator settings response.');
    expect(screen.queryByText('Tiddle settings saved.')).toBeNull();
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0.3');
    expect((screen.getByLabelText('Model path') as HTMLInputElement).value).toBe(
      'models/draft.gguf',
    );
    fireEvent.click(screen.getByText('Leave'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Stay'));
    fireEvent.click(screen.getByText('Leave'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByText('Discard'));
    expect((screen.getByLabelText('Model path') as HTMLInputElement).value).toBe(local.modelPath);
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0.1');
  },
);

it.each([
  { kind: 'external', connectionId: 'saved', model: 'model-a', version: 1, temperature: 0.5 },
  // The backend allows finite GPU values (including -1) and positive noninteger contexts.
  {
    kind: 'local',
    modelPath: 'models/saved.gguf',
    version: 1,
    backend: 'node-llama-cpp',
    contextSize: 8192.5,
    gpuLayers: -1,
    temperature: 0,
  },
])('accepts backend selection metadata and numeric boundaries for $kind', async (selection) => {
  await mount(selection);
  expect(screen.queryByRole('alert')).toBeNull();
  vi.mocked(api).mockResolvedValueOnce(response({ ...selection, temperature: 0.3 }));
  fireEvent.pointerUp(adjust());
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText('Tiddle settings saved.');
  expect(put()[0]).toMatchObject({ kind: selection.kind, temperature: 0.3 });
});

it.each([null, undefined])(
  'allows an unconfigured read without a selection (%s), but never autosaves a model implicitly',
  async (selection) => {
    vi.mocked(api).mockResolvedValueOnce({ ok: true, configured: false, selection });
    render(<CuratorSettings savedProviders={providers} />);
    await waitFor(() =>
      expect((screen.getByRole('slider') as HTMLInputElement).disabled).toBe(false),
    );
    fireEvent.pointerUp(adjust());
    expect(put()).toEqual([]);
    vi.mocked(api).mockResolvedValueOnce({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Could not save curator settings: Invalid curator settings response.');
    expect(screen.queryByText('Tiddle settings saved.')).toBeNull();
    expect((screen.getByRole('slider') as HTMLInputElement).value).toBe('0.3');
    expect(
      (screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  },
);

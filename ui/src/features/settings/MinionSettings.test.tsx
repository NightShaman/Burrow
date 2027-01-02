import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, type ModelConnection } from '../../app/api';
import { UnsavedChangesProvider } from '../../app/UnsavedChanges';
import { MinionSettings } from './MinionSettings';
vi.mock('../../app/api', () => ({ api: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});
const pair = { connectionId: 'native', model: 'model' };
const defaults = {
  maxDepth: 1,
  defaultHarness: 'burrow',
  burrowModel: null,
  codexEnabled: false,
  claudeEnabled: false,
  geminiEnabled: false,
  codexModel: null,
  claudeModel: null,
  geminiModel: null,
};
const antigravity: ModelConnection = {
  id: 'google-connection',
  provider: 'Antigravity account',
  baseUrl: '',
  apiType: 'antigravity',
  enabled: true,
  authConfigured: true,
  apiKeyConfigured: false,
  models: [
    { id: 'ag-primary', displayName: 'Primary model', selected: true, acceptedInput: ['text'] },
    { id: 'ag-latest', displayName: 'Antigravity Latest', selected: true, acceptedInput: ['text'] },
    { id: 'ag-hidden', selected: false },
  ],
};
const agPair = { connectionId: antigravity.id, model: 'ag-latest' };
function setup(overrideEnabled = false, extra = {}, catalog: ModelConnection[] = []) {
  let settings = {
    ok: true,
    ...defaults,
    maxDepth: 2,
    codexModel: pair,
    codexEnabled: true,
    overrideEnabled,
    effective: defaults,
    ...extra,
  };
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (String(path).includes('/minions')) throw new Error('Roster must not be read');
    if (String(path).includes('model-connections'))
      return {
        connections: [
          {
            id: 'native',
            provider: 'Native',
            apiType: 'openai-lb',
            enabled: true,
            codexEligible: true,
            models: [{ id: 'model' }],
          },
          ...catalog,
        ],
      } as never;
    if (init?.method === 'PUT') {
      settings = { ...settings, ...JSON.parse(String(init.body)) };
      return settings as never;
    }
    return settings as never;
  });
}
const defaultsSave = () =>
  screen
    .getByLabelText('Maximum minion depth')
    .closest('fieldset')!
    .querySelectorAll('button.primary')[1];
const depthSave = () =>
  screen
    .getByLabelText('Maximum minion depth')
    .closest('fieldset')!
    .querySelectorAll('button.primary')[0];
const puts = () => vi.mocked(api).mock.calls.filter(([, init]) => init?.method === 'PUT');
const body = (index = 0) => JSON.parse(String(puts()[index][1]?.body));
it('inherits effective defaults and restores saved agent values with toggle-only writes', async () => {
  setup();
  render(<MinionSettings agentId="a/b" />);
  await screen.findByText(/Inheriting global defaults/);
  expect(screen.getByLabelText('Maximum minion depth')).toHaveProperty('value', '1');
  expect(screen.getByLabelText('Codex Enabled')).toHaveProperty('checked', false);
  expect(screen.getByLabelText('Maximum minion depth').closest('fieldset')?.disabled).toBe(true);
  for (const next of [true, false, true]) {
    fireEvent.click(screen.getByLabelText('Override global minion settings'));
    fireEvent.click(screen.getAllByText('Save changes')[0]);
    await waitFor(() =>
      expect(screen.getByLabelText('Override global minion settings')).toHaveProperty(
        'checked',
        next,
      ),
    );
  }
  expect(puts().map((_, i) => body(i))).toEqual([
    { overrideEnabled: true },
    { overrideEnabled: false },
    { overrideEnabled: true },
  ]);
  expect(puts()[0][0]).toBe('/api/agents/a%2Fb/minion-settings');
  expect(screen.getByLabelText('Maximum minion depth')).toHaveProperty('value', '2');
  expect(screen.getByLabelText('Codex Enabled')).toHaveProperty('checked', true);
  expect(screen.getByLabelText('Codex model')).toHaveProperty('value', 'model');
});
it('renders simple global controls without roster/profile prerequisites and saves only changed fields', async () => {
  setup();
  render(<MinionSettings />);
  await screen.findByLabelText('Burrow provider');
  expect(screen.queryByText(/specialist|Default minion profile/i)).toBeNull();
  fireEvent.click(screen.getByLabelText('Codex Enabled'));
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(body()).toEqual({ codexEnabled: false });
  expect(screen.getByLabelText('Codex model')).toHaveProperty('value', 'model');
  expect(puts()[0][0]).toBe('/api/settings/minion-settings');
});
it('keeps general and Burrow controls in the main column and native controls in overflow', async () => {
  setup(true);
  const third = document.createElement('section');
  document.body.append(third);
  const view = render(<MinionSettings agentId="agent" overflowTarget={third} />);
  try {
    await screen.findByLabelText('Burrow provider');
    expect(view.container.contains(screen.getByLabelText('Maximum minion depth'))).toBe(true);
    expect(view.container.contains(screen.getByLabelText('Burrow provider'))).toBe(true);
    expect(third.contains(screen.getByLabelText('Codex Enabled'))).toBe(true);
    expect(third.contains(screen.getByLabelText('Claude model'))).toBe(true);
    fireEvent.change(screen.getByLabelText('Burrow provider'), { target: { value: 'native' } });
    fireEvent.click(defaultsSave());
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(body()).toEqual({ burrowModel: pair });
  } finally {
    view.unmount();
    third.remove();
  }
});
it('guards unsaved defaults before disabling overrides', async () => {
  setup(true);
  render(
    <UnsavedChangesProvider>
      <MinionSettings agentId="agent" />
    </UnsavedChangesProvider>,
  );
  await screen.findByLabelText('Burrow provider');
  fireEvent.change(screen.getByLabelText('Maximum minion depth'), { target: { value: '0' } });
  fireEvent.click(screen.getByLabelText('Override global minion settings'));
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByText('Stay'));
  expect(puts()).toHaveLength(0);
  expect(screen.getByLabelText('Maximum minion depth')).toHaveProperty('value', '0');
});
it('retains failed toggle state and permits retry', async () => {
  setup();
  render(<MinionSettings agentId="agent" />);
  await screen.findByLabelText('Burrow provider');
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByLabelText('Override global minion settings'));
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await screen.findByText(/offline/);
  expect(screen.getByLabelText('Override global minion settings')).toHaveProperty('checked', true);
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await waitFor(() =>
    expect(screen.getByLabelText('Override global minion settings')).toHaveProperty(
      'checked',
      true,
    ),
  );
  expect(body(1)).toEqual({ overrideEnabled: true });
});
it('rejects malformed responses and retries', async () => {
  setup();
  const original = vi.mocked(api).getMockImplementation()!;
  let malformed = true;
  vi.mocked(api).mockImplementation(async (path, init) =>
    path === '/api/settings/minion-settings' && malformed ? (null as never) : original(path, init),
  );
  render(<MinionSettings />);
  await screen.findByText(/Invalid minion settings response/);
  expect(screen.queryByText('Save changes')).toBeNull();
  malformed = false;
  fireEvent.click(screen.getByText('Retry minion settings'));
  await screen.findByLabelText('Burrow provider');
  expect(defaultsSave()).toHaveProperty('disabled', true);
});

it('uses a numeric depth control and never offers or writes a default harness', async () => {
  setup(true);
  render(<MinionSettings agentId="agent" />);
  const input = await screen.findByRole('spinbutton', { name: 'Maximum minion depth' });
  expect(input.getAttribute('min')).toBe('0');
  expect(input.getAttribute('max')).toBe(String(Number.MAX_SAFE_INTEGER));
  expect(input.getAttribute('step')).toBe('1');
  expect(screen.queryByLabelText('Default minion type')).toBeNull();
  for (const depth of [0, 1, 2, 3, 42, Number.MAX_SAFE_INTEGER]) {
    fireEvent.change(input, { target: { value: String(depth) } });
    fireEvent.blur(input);
    fireEvent.click(depthSave());
    await waitFor(() => expect(body(puts().length - 1)).toEqual({ maxDepth: depth }));
    await waitFor(() => expect(defaultsSave()).toHaveProperty('disabled', true));
  }
});

it('saves Gemini toggles without changing models and preserves native Latest IDs and null clears', async () => {
  setup(true);
  const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (path, init) => {
    if (String(path).includes('model-connections'))
      return {
        connections: [
          {
            id: 'google',
            provider: 'Google native',
            apiType: 'google-generative-language',
            enabled: true,
            geminiEligible: true,
            models: [{ id: 'gemini-latest', displayName: 'Gemini Latest' }],
          },
        ],
      } as never;
    return original(path, init);
  });
  render(<MinionSettings agentId="agent" />);
  await screen.findByLabelText('Gemini Enabled');
  fireEvent.click(screen.getByLabelText('Gemini Enabled'));
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body()).toEqual({ geminiEnabled: true }));
  await waitFor(() => expect(defaultsSave()).toHaveProperty('disabled', true));
  fireEvent.change(screen.getByLabelText('Gemini provider'), { target: { value: 'google' } });
  fireEvent.click(defaultsSave());
  await waitFor(() =>
    expect(body(1)).toEqual({ geminiModel: { connectionId: 'google', model: 'gemini-latest' } }),
  );
  await waitFor(() => expect(defaultsSave()).toHaveProperty('disabled', true));
  fireEvent.change(screen.getByLabelText('Gemini provider'), { target: { value: '' } });
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body(2)).toEqual({ geminiModel: null, geminiModelLocked: false }));
});

for (const harness of ['burrow', 'codex', 'claude', 'gemini'] as const) {
  const label = harness[0].toUpperCase() + harness.slice(1);
  it(`saves ${harness} lock independently and atomically clears it with the model`, async () => {
    setup(true, { [`${harness}Model`]: pair });
    const original = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path, init) => {
      const result = (await original(path, init)) as any;
      if (String(path).includes('model-connections'))
        return {
          connections: [
            {
              id: 'native',
              provider: 'Native',
              apiType:
                harness === 'gemini'
                  ? 'google-generative-language'
                  : harness === 'claude'
                    ? 'anthropic-lb'
                    : 'openai-lb',
              enabled: true,
              codexEligible: true,
              claudeEligible: true,
              geminiEligible: true,
              models: [{ id: 'model' }],
            },
          ],
        };
      if (!init?.method && String(path).endsWith('/minion-settings'))
        return { ...result, [`${harness}Model`]: pair };
      return result;
    });
    render(<MinionSettings agentId="agent" />);
    const toggle = await screen.findByLabelText(`Lock ${label} model`);
    expect(toggle).toHaveProperty('checked', false);
    fireEvent.click(toggle);
    fireEvent.click(defaultsSave());
    await waitFor(() => expect(body()).toEqual({ [`${harness}ModelLocked`]: true }));
    await waitFor(() => expect(defaultsSave()).toHaveProperty('disabled', true));
    fireEvent.change(screen.getByLabelText(`${label} provider`), { target: { value: '' } });
    fireEvent.click(defaultsSave());
    await waitFor(() =>
      expect(body(1)).toEqual({ [`${harness}Model`]: null, [`${harness}ModelLocked`]: false }),
    );
  });
}
it('shows inherited locks read-only and restores saved override lock values', async () => {
  setup();
  const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (path, init) => {
    const result = (await original(path, init)) as any;
    return String(path).endsWith('/minion-settings')
      ? {
          ...result,
          codexModelLocked: false,
          effective: { ...defaults, codexModel: pair, codexModelLocked: true },
        }
      : result;
  });
  render(<MinionSettings agentId="agent" />);
  const toggle = await screen.findByLabelText('Lock Codex model');
  expect(toggle).toHaveProperty('checked', true);
  expect(toggle.closest('fieldset')?.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('Override global minion settings'));
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await waitFor(() => expect(toggle).toHaveProperty('checked', false));
  expect(body()).toEqual({ overrideEnabled: true });
});
it('allows unlocking unavailable saved models but not relocking them', async () => {
  setup(true);
  const original = vi.mocked(api).getMockImplementation()!;
  vi.mocked(api).mockImplementation(async (path, init) => {
    const result = (await original(path, init)) as any;
    if (String(path).includes('model-connections')) return { connections: [] } as never;
    return !init?.method ? { ...result, codexModelLocked: true } : result;
  });
  render(<MinionSettings />);
  const toggle = await screen.findByLabelText('Lock Codex model');
  fireEvent.click(toggle);
  expect(toggle).toHaveProperty('disabled', true);
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body()).toEqual({ codexModelLocked: false }));
});
it('retains lock draft on rejected acknowledgement and retries only that field', async () => {
  setup(true);
  render(<MinionSettings />);
  fireEvent.click(await screen.findByLabelText('Lock Codex model'));
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(defaultsSave());
  await screen.findByRole('alert');
  expect(screen.getByLabelText('Lock Codex model')).toHaveProperty('checked', true);
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body(1)).toEqual({ codexModelLocked: true }));
});

for (const agentId of [undefined, 'agent']) {
  it(`rejects an omitted lock acknowledgement from an older ${agentId ? 'agent' : 'global'} backend and retains the draft for retry`, async () => {
    setup(true);
    const original = vi.mocked(api).getMockImplementation()!;
    let legacy = true;
    vi.mocked(api).mockImplementation(async (path, init) => {
      const result = await original(path, init);
      if (legacy && String(path).endsWith('/minion-settings')) {
        const { codexModelLocked: _ignored, ...withoutLock } = result as any;
        return withoutLock;
      }
      return result;
    });
    render(<MinionSettings agentId={agentId} />);
    const toggle = await screen.findByLabelText('Lock Codex model');
    expect(toggle).toHaveProperty('checked', false);
    fireEvent.click(toggle);
    fireEvent.click(defaultsSave());
    await screen.findByText(/Minion settings were not acknowledged/);
    expect(body()).toEqual({ codexModelLocked: true });
    expect(toggle).toHaveProperty('checked', true);
    expect(defaultsSave()).toHaveProperty('disabled', false);
    legacy = false;
    fireEvent.click(defaultsSave());
    await waitFor(() => expect(defaultsSave()).toHaveProperty('disabled', true));
    expect(body(1)).toEqual({ codexModelLocked: true });
    expect(screen.queryByRole('alert')).toBeNull();
  });
}

for (const agentId of [undefined, 'agent']) {
  it(`loads and saves depths above two for ${agentId ? 'agent overrides' : 'global defaults'}`, async () => {
    setup(true, { maxDepth: 12 });
    render(<MinionSettings agentId={agentId} />);
    const input = await screen.findByRole('spinbutton', { name: 'Maximum minion depth' });
    expect(input).toHaveProperty('value', '12');
    fireEvent.change(input, { target: { value: '24' } });
    fireEvent.blur(input);
    fireEvent.click(depthSave());
    await waitFor(() => expect(body()).toEqual({ maxDepth: 24 }));
    await waitFor(() => expect(defaultsSave()).toHaveProperty('disabled', true));
    expect(input).toHaveProperty('value', '24');
  });
}
it('shows inherited depths above two read-only', async () => {
  setup(false, { effective: { ...defaults, maxDepth: 16 } });
  render(<MinionSettings agentId="agent" />);
  const input = await screen.findByRole('spinbutton', { name: 'Maximum minion depth' });
  expect(input).toHaveProperty('value', '16');
  expect(input.closest('fieldset')?.disabled).toBe(true);
});
for (const value of ['', '-1', '1.5', '9007199254740992', '1e309']) {
  it(`blocks invalid draft depth ${JSON.stringify(value)} without writing it`, async () => {
    setup(true);
    render(<MinionSettings />);
    const input = await screen.findByRole('spinbutton', { name: 'Maximum minion depth' });
    fireEvent.change(input, { target: { value } });
    expect(defaultsSave()).toHaveProperty('disabled', true);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('nonnegative whole number');
    fireEvent.click(defaultsSave());
    expect(puts()).toHaveLength(0);
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.blur(input);
    fireEvent.click(depthSave());
    await waitFor(() => expect(body()).toEqual({ maxDepth: 5 }));
  });
}
for (const maxDepth of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '3', null]) {
  it(`rejects invalid response depth ${String(maxDepth)}`, async () => {
    setup(true, { maxDepth });
    render(<MinionSettings />);
    await screen.findByText(/Invalid minion settings response/);
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });
}
it('retains depth draft on malformed save acknowledgement for retry', async () => {
  setup(true);
  const original = vi.mocked(api).getMockImplementation()!;
  let malformed = true;
  vi.mocked(api).mockImplementation(async (path, init) => {
    const result = await original(path, init);
    return init?.method === 'PUT' && malformed
      ? ({ ...(result as object), maxDepth: -1 } as never)
      : result;
  });
  render(<MinionSettings />);
  const input = await screen.findByRole('spinbutton', { name: 'Maximum minion depth' });
  fireEvent.change(input, { target: { value: '8' } });
  fireEvent.blur(input);
  fireEvent.click(depthSave());
  await screen.findByText(/Invalid minion settings response/);
  expect(input).toHaveProperty('value', '8');
  expect(depthSave()).toHaveProperty('disabled', false);
  malformed = false;
  fireEvent.click(depthSave());
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(body(1)).toEqual({ maxDepth: 8 });
});

it('rejects malformed inherited effective depth', async () => {
  setup(false, { effective: { ...defaults, maxDepth: -1 } });
  render(<MinionSettings agentId="agent" />);
  await screen.findByText(/Invalid minion settings response/);
  expect(screen.queryByRole('spinbutton')).toBeNull();
});
it('does not bypass invalid depth through unsaved navigation save', async () => {
  setup(true);
  render(
    <UnsavedChangesProvider>
      <MinionSettings agentId="agent" />
    </UnsavedChangesProvider>,
  );
  const input = await screen.findByRole('spinbutton', { name: 'Maximum minion depth' });
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.click(screen.getByLabelText('Override global minion settings'));
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByText('Save'));
  expect(puts()).toHaveLength(0);
  expect(screen.getByRole('alertdialog')).toBeTruthy();
});

for (const agentId of [undefined, 'agent']) {
  it(`explicitly saves depth alone and preserves an unrelated deferred draft (${agentId ?? 'global'})`, async () => {
    setup(true);
    render(<MinionSettings agentId={agentId} />);
    const input = await screen.findByLabelText('Maximum minion depth');
    fireEvent.click(screen.getByLabelText('Codex Enabled'));
    fireEvent.change(input, { target: { value: '8' } });
    expect(puts()).toHaveLength(0);
    fireEvent.blur(input);
    fireEvent.click(depthSave());
    await screen.findByText('Minion depth saved.');
    expect(body()).toEqual({ maxDepth: 8 });
    expect(puts()[0][0]).toBe(
      agentId ? '/api/agents/agent/minion-settings' : '/api/settings/minion-settings',
    );
    expect(screen.getByLabelText('Codex Enabled')).toHaveProperty('checked', false);
    expect(defaultsSave()).toHaveProperty('disabled', false);
    fireEvent.blur(input);
    expect(puts()).toHaveLength(1);
    fireEvent.click(defaultsSave());
    await waitFor(() => expect(body(1)).toEqual({ codexEnabled: false }));
    expect(input).toHaveProperty('value', '8');
  });
}
it('keeps invalid depth isolated from deferred settings and retains it after saving them', async () => {
  setup(true);
  render(<MinionSettings />);
  const input = await screen.findByLabelText('Maximum minion depth');
  fireEvent.change(input, { target: { value: '1.5' } });
  fireEvent.blur(input);
  expect(puts()).toHaveLength(0);
  fireEvent.click(screen.getByLabelText('Codex Enabled'));
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body()).toEqual({ codexEnabled: false }));
  expect(input).toHaveProperty('value', '1.5');
  expect(input.getAttribute('aria-invalid')).toBe('true');
});
it('retains a failed depth save for shared navigation Save without saving unrelated fields early', async () => {
  setup(true);
  render(
    <UnsavedChangesProvider>
      <MinionSettings agentId="agent" />
    </UnsavedChangesProvider>,
  );
  const input = await screen.findByLabelText('Maximum minion depth');
  fireEvent.change(input, { target: { value: '8' } });
  vi.mocked(api).mockRejectedValueOnce(new Error('depth offline'));
  fireEvent.blur(input);
  fireEvent.click(depthSave());
  await screen.findByText(/depth offline/);
  expect(input).toHaveProperty('value', '8');
  fireEvent.click(screen.getByLabelText('Override global minion settings'));
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(within(dialog).getByText('Save'));
  await waitFor(() => expect(puts()).toHaveLength(2));
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await waitFor(() => expect(puts()).toHaveLength(3));
  expect(body(1)).toEqual({ maxDepth: 8 });
  expect(body(2)).toEqual({ overrideEnabled: false });
});
it('prevents duplicate depth writes while saving and retains newer edits across acknowledgement', async () => {
  setup(true);
  render(<MinionSettings />);
  const input = await screen.findByLabelText('Maximum minion depth');
  const original = vi.mocked(api).getMockImplementation()!;
  let resolve!: (value: never) => void;
  vi.mocked(api).mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  fireEvent.change(input, { target: { value: '8' } });
  fireEvent.blur(input);
  fireEvent.click(depthSave());
  fireEvent.blur(input);
  expect(puts()).toHaveLength(1);
  expect(screen.getByText('Saving minion depth…')).toBeTruthy();
  fireEvent.change(input, { target: { value: '9' } });
  resolve(
    (await original('/api/settings/minion-settings', {
      method: 'PUT',
      body: JSON.stringify({ maxDepth: 8 }),
    })) as never,
  );
  await waitFor(() => expect(input.closest('fieldset')?.disabled).toBe(false));
  expect(input).toHaveProperty('value', '9');
  expect(screen.queryByText('Minion depth saved.')).toBeNull();
  fireEvent.blur(input);
  fireEvent.click(depthSave());
  await screen.findByText('Minion depth saved.');
  expect(body(1)).toEqual({ maxDepth: 9 });
});

it('saves the global Antigravity toggle without a model or sign-in prerequisite', async () => {
  setup();
  render(<MinionSettings />);
  const toggle = await screen.findByLabelText('Antigravity Enabled');
  expect(toggle).toHaveProperty('checked', false);
  expect(screen.getByLabelText('Antigravity provider')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
  expect(vi.mocked(api).mock.calls.some(([path]) => path.includes('antigravity-oauth'))).toBe(
    false,
  );
  fireEvent.click(toggle);
  expect(screen.getByLabelText('Antigravity provider')).toHaveProperty('value', '');
  expect(screen.getByLabelText('Antigravity model')).toHaveProperty('disabled', true);
  expect(screen.getByLabelText('Lock Antigravity model')).toHaveProperty('disabled', true);
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body()).toEqual({ antigravityEnabled: true }));
  await waitFor(() => expect(defaultsSave()).toHaveProperty('disabled', true));
  expect(toggle).toHaveProperty('checked', true);
});

it('shows effective Antigravity enablement for inheriting agents without loading OAuth', async () => {
  setup(
    false,
    {
      effective: {
        ...defaults,
        antigravityEnabled: true,
        antigravityModel: agPair,
        antigravityModelLocked: true,
      },
    },
    [antigravity],
  );
  render(<MinionSettings agentId="scout" />);
  const toggle = await screen.findByLabelText('Antigravity Enabled');
  expect(toggle).toHaveProperty('checked', true);
  expect(toggle.matches(':disabled')).toBe(true);
  const provider = screen.getByLabelText('Antigravity provider');
  expect(provider).toHaveProperty('value', agPair.connectionId);
  expect(provider.matches(':disabled')).toBe(true);
  expect(screen.getByLabelText('Antigravity model')).toHaveProperty('value', agPair.model);
  expect(screen.getByLabelText('Lock Antigravity model')).toHaveProperty('checked', true);
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull();
  expect(vi.mocked(api).mock.calls.some(([path]) => path.includes('antigravity-oauth'))).toBe(
    false,
  );
});

it('uses eligible saved Antigravity models, saves native IDs and locks, and clears both atomically', async () => {
  setup(true, { antigravityEnabled: true }, [
    antigravity,
    { ...antigravity, id: 'signed-out', authConfigured: false },
    { ...antigravity, id: 'disabled', enabled: false },
  ]);
  render(<MinionSettings agentId="agent" />);
  const provider = await screen.findByLabelText<HTMLSelectElement>('Antigravity provider');
  expect(Array.from(provider.options, (option) => option.value)).toEqual(['', antigravity.id]);
  expect(screen.queryByLabelText('Default minion type')).toBeNull();
  fireEvent.change(provider, { target: { value: antigravity.id } });
  const model = screen.getByLabelText<HTMLSelectElement>('Antigravity model');
  expect(Array.from(model.options, (option) => option.value)).toEqual([
    '',
    'ag-primary',
    'ag-latest',
  ]);
  fireEvent.change(model, { target: { value: agPair.model } });
  expect(model.selectedOptions[0].textContent).toBe('Antigravity Latest');
  const save = defaultsSave();
  fireEvent.click(save);
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(body()).toEqual({ antigravityModel: agPair });
  expect(puts()[0][0]).toBe('/api/agents/agent/minion-settings');

  fireEvent.click(screen.getByLabelText('Lock Antigravity model'));
  fireEvent.click(save);
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(body(1)).toEqual({ antigravityModelLocked: true });

  fireEvent.change(provider, { target: { value: '' } });
  fireEvent.click(save);
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(body(2)).toEqual({ antigravityModel: null, antigravityModelLocked: false });
});

it('keeps incomplete Antigravity edits visible until resolved while disabled', async () => {
  setup(
    true,
    { antigravityEnabled: true, antigravityModel: agPair, antigravityModelLocked: true },
    [antigravity],
  );
  render(<MinionSettings />);
  const model = await screen.findByLabelText('Antigravity model');
  const save = defaultsSave();
  fireEvent.change(model, { target: { value: '' } });
  expect(save).toHaveProperty('disabled', true);

  fireEvent.click(screen.getByLabelText('Antigravity Enabled'));
  expect(model).toHaveProperty('value', '');
  expect(save).toHaveProperty('disabled', true);
  fireEvent.change(model, { target: { value: agPair.model } });
  fireEvent.click(screen.getByLabelText('Lock Antigravity model'));
  fireEvent.click(save);
  await waitFor(() => expect(save).toHaveProperty('disabled', true));
  expect(body()).toEqual({ antigravityEnabled: false });
  expect(puts()[0][0]).toBe('/api/settings/minion-settings');

  fireEvent.click(screen.getByLabelText('Antigravity Enabled'));
  expect(screen.getByLabelText('Antigravity model')).toHaveProperty('value', agPair.model);
  expect(screen.getByLabelText('Lock Antigravity model')).toHaveProperty('checked', true);
});

it.each([{ antigravityModel: { connectionId: 'account' } }, { antigravityModelLocked: 'yes' }])(
  'rejects malformed Antigravity settings %j when supplied',
  async (malformed) => {
    setup(true, { effective: { ...defaults, ...malformed } });
    render(<MinionSettings agentId="agent" />);
    await screen.findByText(/Invalid minion settings response/);
    expect(screen.queryByLabelText('Antigravity Enabled')).toBeNull();
  },
);
const effortPair = { connectionId: 'thinking', model: 'first' };
const effortCatalog: ModelConnection[] = [
  {
    ...antigravity,
    id: 'thinking',
    apiType: 'anthropic-messages',
    models: [
      { id: 'first', reasoningEfforts: ['auto', 'high', 'off', 'high', 'low'] },
      { id: 'second' },
    ],
  },
];
for (const agentId of [undefined, 'agent']) {
  it(`saves and clears Burrow effort (${agentId ?? 'global'})`, async () => {
    setup(true, { burrowModel: { ...effortPair, reasoningEffort: 'high' } }, effortCatalog);
    render(<MinionSettings agentId={agentId} />);
    const effort = await screen.findByLabelText<HTMLSelectElement>('Burrow effort');
    expect(effort.value).toBe('high');
    expect(Array.from(effort.options, (o) => o.value)).toEqual(['', 'off', 'high', 'low']);
    for (const [i, value] of ['low', 'off', ''].entries()) {
      fireEvent.change(effort, { target: { value } });
      fireEvent.click(defaultsSave());
      await waitFor(() => expect(puts()).toHaveLength(i + 1));
      expect(body(i)).toEqual({
        burrowModel: { ...effortPair, ...(value ? { reasoningEffort: value } : {}) },
      });
      expect(puts()[i][0]).toBe(
        agentId ? '/api/agents/agent/minion-settings' : '/api/settings/minion-settings',
      );
      await waitFor(() => expect(effort.matches(':disabled')).toBe(false));
      expect(effort.value).toBe(value);
    }
  });
}
it('resets effort on model switch and disables it for null inheritance', async () => {
  setup(true, { burrowModel: { ...effortPair, reasoningEffort: 'high' } }, effortCatalog);
  render(<MinionSettings />);
  const effort = await screen.findByLabelText<HTMLSelectElement>('Burrow effort');
  fireEvent.change(screen.getByLabelText('Burrow model'), { target: { value: 'second' } });
  expect(effort.value).toBe('');
  expect(Array.from(effort.options, (o) => o.value)).toEqual(['', 'off']);
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body()).toEqual({ burrowModel: { ...effortPair, model: 'second' } }));
  await waitFor(() => expect(effort.matches(':disabled')).toBe(false));
  fireEvent.change(screen.getByLabelText('Burrow provider'), { target: { value: '' } });
  expect(effort.disabled).toBe(true);
  fireEvent.click(defaultsSave());
  await waitFor(() => expect(body(1)).toEqual({ burrowModel: null, burrowModelLocked: false }));
});
it('shows effective effort read-only and restores the agent override', async () => {
  setup(
    false,
    {
      burrowModel: { ...effortPair, reasoningEffort: 'low' },
      effective: { ...defaults, burrowModel: { ...effortPair, reasoningEffort: 'high' } },
    },
    effortCatalog,
  );
  render(<MinionSettings agentId="agent" />);
  const effort = await screen.findByLabelText<HTMLSelectElement>('Burrow effort');
  expect(effort.value).toBe('high');
  expect(effort.matches(':disabled')).toBe(true);
  fireEvent.click(screen.getByLabelText('Override global minion settings'));
  fireEvent.click(screen.getAllByText('Save changes')[0]);
  await waitFor(() => expect(effort.value).toBe('low'));
  expect(body()).toEqual({ overrideEnabled: true });
});

import { useState, type ComponentProps } from 'react';
import { cleanup, within, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { usePersistedTheme } from '../../app/usePersistedLayout';
import { Settings } from './SettingsPage';

vi.mock('../../app/api', async (original) => ({
  ...(await original<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
vi.mock('../../app/apiTargets', async (original) => ({
  ...(await original<typeof import('../../app/apiTargets')>()),
  loadModSettingsContributions: async () => [],
}));
vi.mock('./SystemStatsRail', () => ({ SystemStatsRail: () => null }));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.resetAllMocks();
});

it('offers Halloween separately from Midnight and persists the selected palette without API writes', async () => {
  localStorage.setItem('hc.theme', JSON.stringify({ version: 1, value: 'midnight' }));
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === '/api/settings/identities') return { operator: { name: 'Test', avatar: '' } };
    if (path === '/api/settings/browser-tab') return { suffix: '' };
    if (path === '/api/settings/timezone') return { timezone: 'America/Chicago' };
    return { wizardStep: 'ready' };
  });
  function Parent() {
    const [theme, setTheme] = usePersistedTheme();
    const [previewTheme, setPreviewTheme] = useState<typeof theme>();
    return (
      <div data-testid="palette" data-theme={previewTheme ?? theme}>
        <Settings
          {...({
            tab: 'general',
            setTab: vi.fn(),
            agents: [],
            selected: { id: '', name: '' },
            savedProviders: [],
            onOperatorProfileChanged: vi.fn(),
            agentRailPreferences: { view: 'regular', order: [] },
            theme,
            previewTheme: setPreviewTheme,
            setTheme,
          } as unknown as ComponentProps<typeof Settings>)}
        />
      </div>
    );
  }
  render(<Parent />);
  await screen.findByDisplayValue('Test');
  fireEvent.click(screen.getByRole('button', { name: 'Personalization' }));
  const effects = screen.getByRole('checkbox', { name: 'Forge effects' }) as HTMLInputElement;
  expect(effects.checked).toBe(true);
  const saveSection = (node: HTMLElement) =>
    fireEvent.click(
      within(node.closest<HTMLElement>('.setting-section')!).getByText('Save changes'),
    );
  fireEvent.click(effects);
  expect(JSON.parse(localStorage.getItem('hc.forgeEffects') ?? '{}').value).not.toBe(false);
  saveSection(effects);
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('hc.forgeEffects') ?? '{}').value).toBe(false),
  );
  const midnight = screen.getByRole('button', { name: /^Midnight/ });
  const violetGrove = screen.getByRole('button', { name: /^Violet Grove/ });
  expect(violetGrove.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(violetGrove);
  expect(screen.getByTestId('palette').dataset.theme).toBe('violet-grove');
  expect(JSON.parse(localStorage.getItem('hc.theme')!).value).toBe('midnight');
  fireEvent.click(
    within(violetGrove.closest<HTMLElement>('.setting-section')!).getByText('Discard'),
  );
  expect(midnight.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(violetGrove);
  saveSection(violetGrove);
  expect(violetGrove.getAttribute('aria-pressed')).toBe('true');
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('hc.theme') ?? '{}').value).toBe('violet-grove'),
  );
  const halloween = screen.getByRole('button', { name: /^Halloween/ });
  expect(midnight.getAttribute('aria-pressed')).toBe('false');
  expect(halloween.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(halloween);
  saveSection(halloween);
  expect(halloween.getAttribute('aria-pressed')).toBe('true');
  expect(midnight.getAttribute('aria-pressed')).toBe('false');
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('hc.theme') ?? '{}')).toEqual({
      version: 1,
      value: 'halloween',
    }),
  );
  fireEvent.click(midnight);
  saveSection(midnight);
  expect(midnight.getAttribute('aria-pressed')).toBe('true');
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem('hc.theme') ?? '{}')).toEqual({
      version: 1,
      value: 'midnight',
    }),
  );
  expect(
    vi.mocked(api).mock.calls.every(([, options]) => !options?.method || options.method === 'GET'),
  ).toBe(true);
});

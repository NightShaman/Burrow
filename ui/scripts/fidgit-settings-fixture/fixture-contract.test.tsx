// Complements Chromium geometry: validate synthetic API shapes against real forms.
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Root } from 'react-dom/client';
let mountedRoot: Root | undefined;
afterEach(async () => {
  await act(async () => {
    mountedRoot?.unmount();
  });
  vi.unstubAllGlobals();
});

it('loads every built-in subsection against isolated realistic fixture data', async () => {
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL() {
        return 'blob:synthetic-reference';
      }
      static revokeObjectURL() {}
    },
  );
  document.body.innerHTML = '<div id="root"></div>';
  await act(async () => {
    mountedRoot = (await import('./fixture')).fixtureRoot;
  });
  const click = async (label: string, selector: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>(selector)].find(
      (e) => e.textContent?.trim() === label,
    );
    expect(button, `Missing ${label}`).toBeTruthy();
    await act(async () => {
      fireEvent.click(button!);
    });
  };
  const openGroup = async (name: string) => {
    const toggle = within(document.querySelector<HTMLElement>('.bookNav')!).getByRole('button', {
      name,
    });
    if (toggle.getAttribute('aria-expanded') !== 'true')
      await act(async () => {
        fireEvent.click(toggle);
      });
  };
  await waitFor(() => expect(document.querySelector('.settings-blank-slate')).toBeTruthy());
  await click('Agents', '.bookNav button');
  const setAgentCount = (window as unknown as { fixtureSetAgentCount: (count: number) => void })
    .fixtureSetAgentCount;
  for (const count of [1, 8, 9, 17]) {
    await act(async () => setAgentCount(count));
    const toolbar = document.querySelector('.bookList')!;
    expect(toolbar.querySelector('select'), `${count} agents must stay buttons`).toBeNull();
    expect(toolbar.querySelectorAll('[aria-label="Configured agents"] button[title]')).toHaveLength(
      count,
    );
    expect(within(toolbar as HTMLElement).getByRole('button', { name: 'Add agent' })).toBeTruthy();
    expect(within(toolbar as HTMLElement).getByRole('button', { name: 'Global' })).toBeTruthy();
  }
  await click('Global', '.bookList button');
  const globalSections = within(
    document.querySelector<HTMLElement>('[aria-label="Global settings"]')!,
  );
  expect(globalSections.getByRole('button', { name: 'Documents' })).toBeTruthy();
  expect(globalSections.queryByRole('button', { name: 'Inner Self' })).toBeNull();
  await click('Hatchet', '.bookList button');
  expect(() => setAgentCount(0)).toThrow('Synthetic agent count');
  expect(() => setAgentCount(18)).toThrow('Synthetic agent count');
  const matrix: Record<string, string[]> = {
    General: [
      'Operator profile',
      'Appearance',
      'Trace retention',
      'Continuity',
      'Export & import',
      'Rail panels',
    ],
    Agents: [
      'Details',
      'Documents',
      'MCP grants',
      'Cron jobs',
      'Workflow events',
      'Dreams',
      'Skills',
    ],
    Skills: ['Installed skills', 'Import from repository', 'New text skill'],
    Connections: [
      'Authentication',
      'OpenTelemetry',
      'Models',
      'Load balancing',
      'MCP servers',
      'API tokens',
    ],
    Mods: ['Installed mods', 'Mod sources', 'Automatic source checks'],
  };
  for (const [category, sections] of Object.entries(matrix)) {
    await openGroup(category);
    if (category === 'Connections')
      expect(
        [...document.querySelectorAll('.bookNav button:not(.sectionToggle)')].some(
          (e) => e.textContent?.trim() === 'Browser origin',
        ),
      ).toBe(false);
    for (const section of sections) {
      await click(
        section,
        category === 'Agents'
          ? '.bookBody:not([hidden]) .scopeNav button'
          : '.bookNav button:not(.sectionToggle)',
      );
      expect(
        [...document.querySelectorAll('.settings-request-error')]
          .map((e) => e.textContent)
          .filter(Boolean),
        `${category}/${section}`,
      ).toEqual([]);
      const body = document.querySelector('.bookBody:not([hidden])')!;
      expect(
        body.querySelectorAll(':scope > .bookEditor > .bookScroll > .bookForm'),
        `${category}/${section}`,
      ).toHaveLength(1);
      const hasList =
        category === 'Agents' ||
        [
          'Installed skills',
          'Models',
          'Load balancing',
          'MCP servers',
          'API tokens',
          'OpenTelemetry',
          'Installed mods',
          'Mod sources',
        ].includes(section);
      expect(body.querySelectorAll(':scope > .bookList')).toHaveLength(hasList ? 1 : 0);
      if (hasList) expect(body.firstElementChild?.classList.contains('bookList')).toBe(true);
      else expect(body.firstElementChild?.classList.contains('bookEditor')).toBe(true);
      if (section === 'Export & import')
        expect(document.querySelectorAll('.export-option')).toHaveLength(8);
      if (section === 'Installed skills')
        expect(
          document.querySelectorAll('.memory-connection-list .memory-connection'),
        ).toHaveLength(8);
      if (section === 'Cron jobs' || section === 'Workflow events')
        expect(document.querySelectorAll('.schedule-card')).toHaveLength(12);
      if (section === 'OpenTelemetry')
        expect(document.querySelectorAll('.telemetry-inventory-item')).toHaveLength(3);
      if (section === 'Models') {
        await act(async () => {
          fireEvent.click(
            document.querySelector('.models-provider-inventory .provider-card-select')!,
          );
        });
        expect(document.querySelectorAll('.model-option')).toHaveLength(10);
        expect(
          document.querySelectorAll('.models-provider-inventory .provider-card-select'),
        ).toHaveLength(3);
        const editor = within(document.querySelector('.model-capability-editor') as HTMLElement);
        for (const name of ['Context window', 'Input', 'Output']) {
          const group = editor.getByRole('group', { name });
          expect(group.querySelector('legend')).toBeNull();
          expect(group.querySelector('.model-capability-title')?.textContent).toBe(name);
        }
        expect(editor.getByLabelText('Output token limit')).toBeTruthy();
      }
      if (section === 'Load balancing')
        expect(document.querySelectorAll('.provider-card-select')).toHaveLength(6);
      if (section === 'API tokens')
        expect(document.querySelectorAll('.api-token-row')).toHaveLength(8);
      if (section === 'Installed mods')
        expect(
          document.querySelectorAll('.memory-connection-list .memory-connection'),
        ).toHaveLength(6);
      if (section === 'Mod sources') {
        expect(
          document.querySelectorAll('.memory-connection-list .memory-connection'),
        ).toHaveLength(4);
        const source = within(document.body).getByRole('button', { name: 'Edit Fixture Mod' });
        expect(source.textContent).not.toContain('https://');
        await act(async () => {
          fireEvent.click(source);
        });
        expect(source.getAttribute('aria-pressed')).toBe('true');
        expect(
          (within(document.body).getByLabelText('Git repository URL') as HTMLInputElement).value,
        ).toBe('https://example.invalid/synthetic-team/mod-source-1.git');
        await waitFor(() =>
          expect(document.querySelector('[aria-label="Browse stored credentials"]')).toBeTruthy(),
        );
        await act(async () => {
          fireEvent.click(document.querySelector('[aria-label="Browse stored credentials"]')!);
        });
        expect(document.querySelectorAll('#mod-source-credentials [role=option]')).toHaveLength(3);
        await act(async () => {
          fireEvent.click(document.querySelector('[aria-label="Browse stored credentials"]')!);
        });
      }
      if (section === 'Import from repository') {
        for (const [label, value] of [
          ['Repository', 'https://repository.invalid/synthetic.git'],
          ['Skill path', 'skills/review'],
        ]) {
          const input = [...document.querySelectorAll('label.field')]
            .find((e) => e.textContent?.trim() === label)
            ?.querySelector('input');
          expect(input).toBeTruthy();
          await act(async () => {
            fireEvent.change(input!, { target: { value } });
          });
        }
        await click('Preview skill', 'button.settings-action');
        await waitFor(() =>
          expect(
            document.querySelector('.skill-repository-preview button.settings-action')?.textContent,
          ).toBe('Install skill'),
        );
        await click('Installed skills', '.bookNav button:not(.sectionToggle)');
        await waitFor(() =>
          expect(document.querySelector('[data-unsaved-changes-modal]')).toBeNull(),
        );
        await click('Discard', '.settings-draft-actions button');
        await click('Import from repository', '.bookNav button:not(.sectionToggle)');
      }
      if (section === 'Continuity') {
        await act(async () => {
          fireEvent.click(document.querySelector('input[name="curator-mode"]:not(:checked)')!);
        });
        expect(
          document.querySelector('input[placeholder="models/LFM2.5-2.6B-Q4_K_M.gguf"]'),
        ).toBeTruthy();
        expect(document.querySelector('.curator-card input[type=range]')).toBeTruthy();
        await act(async () => {
          fireEvent.click(document.querySelector('input[name="curator-mode"]:not(:checked)')!);
        });
        expect(document.querySelector('.curator-model-row input[type=range]')).toBeTruthy();
      }
      if (section === 'Authentication') {
        const mode = document.querySelector('.bookForm select')!;
        for (const value of ['trusted-proxy', 'oidc']) {
          await act(async () => {
            fireEvent.change(mode, { target: { value } });
          });
          expect(document.querySelector('.auth-mode-fields textarea')).toBeTruthy();
        }
        await act(async () => {
          fireEvent.change(mode, { target: { value: 'none' } });
        });
      }
    }
  }
  await openGroup('General');
  await click('Operator profile', '.bookNav button:not(.sectionToggle)');
  await waitFor(() =>
    expect(
      document.querySelector<HTMLInputElement>('input[aria-label="Reference photo file"]')?.value,
    ).toBe('synthetic-operator-reference.png'),
  );
  await waitFor(() => expect(document.querySelector('.agent-reference-preview img')).toBeTruthy());
  const referenceUpload = document.querySelector<HTMLInputElement>(
    'input[aria-label="Upload reference photo"]',
  )!;
  await act(async () => {
    fireEvent.change(referenceUpload, {
      target: {
        files: [
          new File(['synthetic-photo'], 'operator-reference-updated.png', { type: 'image/png' }),
        ],
      },
    });
  });
  await openGroup('Connections');
  await click('Authentication', '.bookNav button');
  await openGroup('General');
  await click('Operator profile', '.bookNav button');
  expect(referenceUpload.isConnected).toBe(true);
  await click('Save changes', '.settings-draft-actions button');
  await waitFor(() => expect(document.body.textContent).toContain('Reference photo saved.'));
  await click('Trace retention', '.bookNav button:not(.sectionToggle)');
  await click('Operator profile', '.bookNav button:not(.sectionToggle)');
  await waitFor(() =>
    expect(
      document.querySelector<HTMLInputElement>('input[aria-label="Reference photo file"]')?.value,
    ).toBe('operator-reference-updated.png'),
  );
  await click('Remove reference photo', 'button');
  await click('Save changes', '.settings-draft-actions button');
  await waitFor(() => expect(document.body.textContent).toContain('Reference photo removed.'));
  expect(document.querySelector('.agent-reference-preview img')).toBeNull();

  expect(
    within(document.querySelector<HTMLElement>('.bookNav')!).queryByRole('button', {
      name: 'Personalization',
    }),
  ).toBeNull();
  expect(
    document.querySelector('[aria-label="Operator profile"] input[value="Goblin King"]'),
  ).toBeTruthy();
  await click('Appearance', '.bookNav button');
  expect(document.querySelector('[aria-label="Appearance"] .theme-picker')).toBeTruthy();
  expect(document.querySelectorAll('input[placeholder="Dev, Test, or Prod"]')).toHaveLength(1);
  expect(
    document.querySelector('[aria-label="Appearance"] input[placeholder="Dev, Test, or Prod"]'),
  ).toBeTruthy();
  const suffix = document.querySelector<HTMLInputElement>(
    'input[placeholder="Dev, Test, or Prod"]',
  )!;
  await waitFor(() => expect(suffix.value).toBe('Dev'));
  await act(async () => {
    fireEvent.change(suffix, { target: { value: 'Fixture contract' } });
  });
  expect(
    suffix.closest('.setting-section')?.querySelector('.settings-help strong')?.textContent,
  ).toBe('Burrow — Fixture contract');
  await act(async () => {
    fireEvent.blur(suffix);
  });
  expect(document.body.textContent).not.toContain('Browser tab suffix saved.');
  await click('Save changes', '.settings-draft-actions button');
  await waitFor(() => expect(document.body.textContent).toContain('Browser tab suffix saved.'));
  await click('Trace retention', '.bookNav button:not(.sectionToggle)');
  expect(document.querySelector('input[placeholder="Dev, Test, or Prod"]')).toBeNull();
  await click('Appearance', '.bookNav button:not(.sectionToggle)');
  await waitFor(() =>
    expect(
      document.querySelector<HTMLInputElement>('input[placeholder="Dev, Test, or Prod"]')?.value,
    ).toBe('Fixture contract'),
  );
  await act(async () => {
    fireEvent.change(document.querySelector('input[placeholder="Dev, Test, or Prod"]')!, {
      target: { value: 'Unsaved personalization' },
    });
  });
  await click('Trace retention', '.bookNav button:not(.sectionToggle)');
  await waitFor(() => expect(document.querySelector('[data-unsaved-changes-modal]')).toBeNull());
  await click('Appearance', '.bookNav button:not(.sectionToggle)');
  expect(
    document.querySelector<HTMLInputElement>('input[placeholder="Dev, Test, or Prod"]')?.value,
  ).toBe('Unsaved personalization');
  await click('Trace retention', '.bookNav button:not(.sectionToggle)');
  await waitFor(() => expect(document.querySelector('[data-unsaved-changes-modal]')).toBeNull());
  await click('Discard', '.settings-draft-actions button');
  await click('Appearance', '.bookNav button:not(.sectionToggle)');
  await waitFor(() =>
    expect(
      document.querySelector<HTMLInputElement>('input[placeholder="Dev, Test, or Prod"]')?.value,
    ).toBe('Fixture contract'),
  );
  await openGroup('Connections');
  await click('Models', '.bookNav button:not(.sectionToggle)');
  await click('Add provider', '.models-workspace-header button');
  const setField = async (label: string, value: string) => {
    const input = [...document.querySelectorAll('label.field')]
      .find((e) => e.textContent?.trim().startsWith(label))
      ?.querySelector('input');
    expect(input).toBeTruthy();
    await act(async () => {
      fireEvent.change(input!, { target: { value } });
    });
  };
  await setField('Provider', 'Synthetic contract discovery');
  await setField('URL', 'https://contract.invalid/v1');
  await click('Connect', '.models-connection-editor .model-actions button');
  expect(document.querySelectorAll('.model-option')).toHaveLength(10);
  expect(document.querySelectorAll('.model-option-select small')).toHaveLength(10);
  expect(document.querySelectorAll('.model-option-summary')).toHaveLength(0);
  expect(document.querySelectorAll('.model-option-check:checked')).toHaveLength(0);
  await act(async () => {
    fireEvent.click(document.querySelector('.model-option:nth-child(2) .model-option-select')!);
  });
  expect(document.querySelectorAll('.model-option-check:checked')).toHaveLength(0);
  await act(async () => {
    fireEvent.click(document.querySelector('.model-option:nth-child(2) .model-option-check')!);
  });
  await click('Save changes', '.settings-draft-actions button');
  await click(
    'Synthetic contract discovery',
    '.models-provider-inventory .provider-card-select strong',
  );
  expect(document.querySelectorAll('.model-option')).toHaveLength(10);
  expect(document.querySelectorAll('.model-option-check:checked')).toHaveLength(1);
  const controls = window as unknown as {
    fixtureQueueDiscovery: (outcomes: string[]) => void;
    fixtureReleaseDiscovery: (outcome: string) => void;
    fixtureFailNextModelSave: () => void;
  };
  await click('Synthetic OpenAI', '.models-provider-inventory .provider-card-select strong');
  // Connection fields now stay open through save, discovery and recovery.
  const connection = within(document.querySelector<HTMLElement>('.models-connection-editor')!);
  const urlField = () => connection.getByRole('textbox', { name: 'URL' }) as HTMLInputElement;
  const connect = () => connection.getByRole('button', { name: 'Connect' }) as HTMLButtonElement;
  expect(urlField().disabled).toBe(false);
  expect(document.querySelector('[aria-controls="models-connection-fields"]')).toBeNull();
  await act(async () => {
    fireEvent.click(document.querySelector('.model-option-check')!);
  });
  controls.fixtureFailNextModelSave();
  await click('Save changes', '.settings-draft-actions button');
  await waitFor(() => expect(document.body.textContent).toContain('Synthetic save unavailable'));
  expect(urlField().disabled).toBe(false);
  controls.fixtureQueueDiscovery(['fail']);
  await click('Connect', '.models-connection-editor .model-actions button');
  await waitFor(() =>
    expect(document.body.textContent).toContain('Synthetic upstream unavailable'),
  );
  expect(urlField().disabled).toBe(false);
  expect(connect().disabled).toBe(false);
  expect(connection.getByRole('alert').textContent).toContain('Synthetic upstream unavailable');
  await setField('URL', 'https://recovery-contract.invalid/v1');
  const selectedBefore = document.querySelectorAll('.model-option-check:checked').length;
  controls.fixtureQueueDiscovery(['pending']);
  await click('Connect', '.models-connection-editor .model-actions button');
  expect(urlField().disabled).toBe(false);
  expect(connection.getByRole('button', { name: 'Connecting…' }).hasAttribute('disabled')).toBe(
    true,
  );
  await act(async () => {
    controls.fixtureReleaseDiscovery('fail');
  });
  await waitFor(() =>
    expect(document.body.textContent).toContain('Synthetic upstream unavailable'),
  );
  expect(urlField().disabled).toBe(false);
  expect(
    document.querySelector('input[value="https://recovery-contract.invalid/v1"]'),
  ).toBeTruthy();
  expect(document.querySelectorAll('.model-option-check:checked')).toHaveLength(selectedBefore);
  controls.fixtureQueueDiscovery(['success-current']);
  await click('Connect', '.models-connection-editor .model-actions button');
  await waitFor(() => expect(connection.queryByRole('alert')).toBeNull());
  expect(connect().disabled).toBe(false);
  expect(urlField().value).toBe('https://recovery-contract.invalid/v1');
  expect(
    (window as unknown as { fixtureEvidence: { errors: string[] } }).fixtureEvidence.errors,
  ).toEqual([]);
  expect(
    (
      window as unknown as { fixtureEvidence: { requests: { path: string }[] } }
    ).fixtureEvidence.requests.filter(
      (r) =>
        r.path === '/api/settings/browser-origin' || r.path.startsWith('/api/settings/inner-self'),
    ),
  ).toEqual([]);
}, 30000);

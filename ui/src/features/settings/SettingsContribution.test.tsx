import { UnsavedChangesProvider, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { fireEvent, render as baseRender, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DeclarativeSection } from './DeclarativeSection';
import { validateSettingsContribution } from './SettingsContribution';

describe('settings contribution list-detail items', () => {
  const assignments = {
    sections: [
      {
        id: 'assignments',
        label: 'Agent assignments',
        description: 'Choose where each agent executes future turns.',
        layout: 'form-inventory',
        items: [
          {
            id: 'smatchet',
            label: 'Smatchet',
            description: 'Controller-owned assignment.',
            meta: 'Local controller · /workspace',
            detail: 'Assignments apply to future turns only.',
            fields: [
              {
                id: 'assignment-kind:smatchet',
                label: 'Runs on',
                control: 'select',
                value: 'local',
                options: [{ value: 'local', label: 'Local controller' }],
              },
            ],
            actions: [
              { id: 'save-assignment:smatchet', label: 'Save assignment', tone: 'primary' },
            ],
          },
        ],
      },
    ],
  };

  it('preserves Agent Assignments items and nested fields/actions through validation', () => {
    const result = validateSettingsContribution(assignments);
    expect(result?.sections[0].items).toEqual([assignments.sections[0].items[0]]);
  });

  it('keeps the assignment form in primary and the saved agent list in overflow', () => {
    const contribution = validateSettingsContribution(assignments);
    expect(contribution).not.toBeNull();
    const overflow = document.createElement('div');
    render(
      <DeclarativeSection
        contribution={contribution!}
        section={contribution!.sections[0]}
        module={{}}
        overflowTarget={overflow}
      />,
    );

    expect(within(overflow).getByRole('button', { name: /Smatchet/, pressed: true })).toBeTruthy();
    expect(within(document.body).getByLabelText('Runs on').tagName).toBe('SELECT');
    expect(within(document.body).getByRole('button', { name: 'Save changes' })).toBeTruthy();
    expect(within(overflow).queryByRole('combobox')).toBeNull();
    expect(within(overflow).queryByRole('button', { name: 'Save changes' })).toBeNull();
  });

  it('passes displayed item defaults when saving after selecting an item', async () => {
    const contribution = validateSettingsContribution({
      sections: [
        {
          id: 'assignments',
          label: 'Agent assignments',
          layout: 'form-inventory',
          items: [
            {
              id: 'local',
              label: 'Local',
              fields: [{ id: 'gateway:local', label: 'Gateway', value: 'local' }],
              actions: [{ id: 'save:local', label: 'Save' }],
            },
            {
              id: 'Hatchet',
              label: 'Hatchet',
              fields: [{ id: 'gateway:Hatchet', label: 'Gateway', value: 'Hatchet' }],
              actions: [{ id: 'save:Hatchet', label: 'Save' }],
            },
          ],
        },
      ],
    });
    const handleSettingsAction = vi.fn().mockResolvedValue(undefined);
    const overflow = document.createElement('div');
    render(
      <DeclarativeSection
        contribution={contribution!}
        section={contribution!.sections[0]}
        module={{ handleSettingsAction }}
        overflowTarget={overflow}
      />,
    );

    fireEvent.click(within(overflow).getByRole('button', { name: /Hatchet/ }));
    expect(within(overflow).getByRole('button', { name: /Hatchet/, pressed: true })).toBeTruthy();
    expect(within(overflow).getByRole('button', { name: 'Local', pressed: false })).toBeTruthy();
    expect(screen.getByLabelText('Gateway')).toHaveProperty('value', 'Hatchet');
    fireEvent.change(screen.getByLabelText('Gateway'), { target: { value: 'Edited' } });
    fireEvent.click(
      within(screen.getByLabelText('Gateway').closest('section')!).getByRole('button', {
        name: 'Save changes',
      }),
    );
    await waitFor(() =>
      expect(handleSettingsAction).toHaveBeenCalledWith('save:Hatchet', {
        'gateway:local': 'local',
        'gateway:Hatchet': 'Edited',
      }),
    );
  });
});

describe('settings contribution item IDs', () => {
  const contribution = (items: unknown[]) => ({
    sections: [{ id: 'pairing', label: 'Pairing', layout: 'list-detail', items }],
  });

  it('preserves case-sensitive opaque item IDs and their actions', () => {
    const result = validateSettingsContribution(
      contribution([
        {
          id: 'Hatchet',
          label: 'Hatchet',
          actions: [
            { id: 'approve-pairing:Hatchet', label: 'Approve', tone: 'primary' },
            { id: 'reject-pairing:Hatchet', label: 'Reject', tone: 'danger' },
          ],
        },
      ]),
    );
    expect(result?.sections[0].items?.[0].id).toBe('Hatchet');
    expect(result?.sections[0].items?.[0].actions?.map((action) => action.id)).toEqual([
      'approve-pairing:Hatchet',
      'reject-pairing:Hatchet',
    ]);
  });

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
    ['control character', 'Hatchet\u0000gateway'],
    ['too long', 'H'.repeat(129)],
  ])('rejects unsafe %s item IDs rather than silently dropping the item', (_label, id) => {
    expect(validateSettingsContribution(contribution([{ id, label: 'Unsafe' }]))).toBeNull();
  });
});

it('keeps the gateway form in primary and only saved cards with revoke in overflow', async () => {
  const contribution = validateSettingsContribution({
    sections: [
      {
        id: 'gateways',
        label: 'Gateways',
        layout: 'form-inventory',
        fields: [{ id: 'new-id', label: 'Gateway ID' }],
        actions: [{ id: 'enroll', label: 'Enroll or rotate gateway' }],
        items: ['Hatchet', 'Curator'].map((id) => ({
          id,
          label: id,
          metadata: [{ label: 'Version', value: '1.0' }],
          actions: [{ id: `revoke:${id}`, label: 'Revoke', tone: 'danger' }],
        })),
      },
    ],
  });
  const overflow = document.createElement('div');
  const handleSettingsAction = vi.fn().mockResolvedValue(undefined);
  const view = render(
    <DeclarativeSection
      contribution={contribution!}
      section={contribution!.sections[0]}
      module={{ handleSettingsAction }}
      overflowTarget={overflow}
    />,
  );
  expect(within(view.container).getByLabelText('Gateway ID')).toBeTruthy();
  expect(within(view.container).getByText('Save changes')).toBeTruthy();
  expect(within(view.container).queryByText('Hatchet')).toBeNull();
  expect(within(overflow).getByText('Hatchet')).toBeTruthy();
  expect(within(overflow).getByText('Curator')).toBeTruthy();
  expect(within(overflow).queryByRole('textbox')).toBeNull();
  expect(
    within(overflow)
      .getAllByRole('button')
      .map((button) => button.textContent),
  ).toEqual(['Revoke', 'Revoke']);
  fireEvent.click(within(overflow).getAllByText('Revoke')[0]);
  await waitFor(() =>
    expect(handleSettingsAction).toHaveBeenCalledWith('revoke:Hatchet', expect.anything()),
  );
  expect(within(view.container).getByLabelText('Gateway ID')).toBeTruthy();
});

it('retains the form and inline inventory without an overflow target, including empty inventories', () => {
  const contribution = validateSettingsContribution({
    sections: [
      {
        id: 'gateways',
        label: 'Gateways',
        layout: 'form-inventory',
        fields: [{ id: 'gateway', label: 'Gateway ID' }],
        items: [],
      },
    ],
  });
  const view = render(
    <DeclarativeSection
      contribution={contribution!}
      section={contribution!.sections[0]}
      module={{}}
      overflowTarget={null}
    />,
  );
  expect(within(view.container).getByLabelText('Gateway ID')).toBeTruthy();
  expect(within(view.container).getByText('No saved items yet.')).toBeTruthy();
});

it('selects credential forms without conflating selection and revoke, and clears secrets on cancel', async () => {
  const contribution = validateSettingsContribution({
    sections: [
      {
        id: 'gateways',
        label: 'Gateways',
        layout: 'form-inventory',
        fields: [{ id: 'new-id', label: 'Gateway ID' }],
        items: [
          {
            id: 'Hatchet',
            label: 'Hatchet',
            fields: [{ id: 'secret:Hatchet', label: 'New secret', control: 'password' }],
            actions: [
              { id: 'rotate:Hatchet', label: 'Save new secret' },
              { id: 'revoke:Hatchet', label: 'Revoke', tone: 'danger', confirm: 'Revoke Hatchet?' },
            ],
          },
        ],
      },
    ],
  });
  const overflow = document.createElement('div');
  const view = render(
    <DeclarativeSection
      contribution={contribution!}
      section={contribution!.sections[0]}
      module={{}}
      overflowTarget={overflow}
    />,
  );
  fireEvent.click(within(overflow).getByRole('button', { name: 'Revoke' }));
  expect(within(view.container).getByLabelText('Gateway ID')).toBeTruthy();
  fireEvent.click(within(document.body).getByRole('button', { name: 'Cancel' }));
  await waitFor(() =>
    expect(
      (within(overflow).getByRole('button', { name: 'Hatchet' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  fireEvent.click(within(overflow).getByRole('button', { name: 'Hatchet' }));
  expect(within(overflow).getByRole('button', { name: 'Hatchet', pressed: true })).toBeTruthy();
  fireEvent.change(within(view.container).getByLabelText('New secret'), {
    target: { value: 'fixture-secret' },
  });
  fireEvent.click(within(view.container).getByRole('button', { name: 'Cancel' }));
  expect(within(view.container).getByLabelText('Gateway ID')).toBeTruthy();
  fireEvent.click(within(overflow).getByRole('button', { name: 'Hatchet' }));
  expect((within(view.container).getByLabelText('New secret') as HTMLInputElement).value).toBe('');
});

function render(ui: Parameters<typeof baseRender>[0]) {
  return baseRender(ui, { wrapper: ConfirmProvider });
}

it('uses shared confirmation for overflow actions and cancels without invoking the mod', async () => {
  const contribution = validateSettingsContribution({
    sections: [
      {
        id: 'gateways',
        label: 'Gateways',
        layout: 'form-inventory',
        fields: [{ id: 'new-id', label: 'Gateway ID' }],
        items: [
          {
            id: 'safe',
            label: 'Fixture gateway',
            actions: [
              {
                id: 'revoke:safe',
                label: 'Revoke',
                tone: 'danger',
                confirm: 'Revoke the fixture gateway?',
              },
            ],
          },
        ],
      },
    ],
  })!;
  const overflow = document.createElement('div');
  document.body.append(overflow);
  const handler = vi.fn().mockResolvedValue(undefined);
  const view = render(
    <DeclarativeSection
      contribution={contribution}
      section={contribution.sections[0]}
      module={{ handleSettingsAction: handler }}
      overflowTarget={overflow}
    />,
  );
  fireEvent.click(within(overflow).getByRole('button', { name: 'Revoke' }));
  const dialog = screen.getByRole('alertdialog', { name: 'Revoke' });
  expect(dialog.className).toBe('confirm-dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(handler).not.toHaveBeenCalled();
  fireEvent.click(within(overflow).getByRole('button', { name: 'Revoke' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Revoke' }));
  await waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
  view.unmount();
  overflow.remove();
});

it('guarded Save updates the dirty inventory item instead of adding or updating another item', async () => {
  const contribution = validateSettingsContribution({
    sections: [
      {
        id: 'accounts',
        label: 'Accounts',
        layout: 'form-inventory',
        fields: [{ id: 'new-name', label: 'New name' }],
        actions: [{ id: 'add', label: 'Add', tone: 'primary' }],
        items: ['first', 'second'].map((id) => ({
          id,
          label: id,
          fields: [{ id: `name-${id}`, label: 'Name', value: id }],
          actions: [{ id: `update-${id}`, label: 'Update', tone: 'primary' }],
        })),
      },
    ],
  })!;
  const handler = vi
    .fn()
    .mockRejectedValueOnce(new Error('Save refused'))
    .mockResolvedValueOnce(undefined);
  const leave = vi.fn();
  function Leave() {
    const navigate = useUnsavedNavigation();
    return <button onClick={() => navigate(leave)}>Leave Settings</button>;
  }
  baseRender(
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <DeclarativeSection
          contribution={contribution}
          section={contribution.sections[0]}
          module={{ handleSettingsAction: handler }}
          overflowTarget={null}
        />
        <Leave />
      </UnsavedChangesProvider>
    </ConfirmProvider>,
  );
  fireEvent.click(screen.getByText('Saved accounts'));
  fireEvent.click(screen.getByRole('button', { name: 'second' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
    target: { value: 'Second draft' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Leave Settings' }));
  const guardedSave = () =>
    fireEvent.click(
      within(screen.getByRole('alertdialog', { name: 'Unsaved changes' })).getByRole('button', {
        name: 'Save',
      }),
    );
  guardedSave();
  await screen.findByText('Save refused');
  expect(leave).not.toHaveBeenCalled();
  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveProperty('value', 'Second draft');
  fireEvent.click(screen.getByRole('button', { name: 'Leave Settings' }));
  guardedSave();
  await waitFor(() => expect(leave).toHaveBeenCalledOnce());
  expect(handler.mock.calls.map(([id]) => id)).toEqual(['update-second', 'update-second']);
  expect(handler.mock.calls[1][1]).toMatchObject({ 'name-second': 'Second draft' });
});

it('saves grouped inventory forms independently across refresh and guards unsaved agent switches', async () => {
  const makeContribution = (workspace = '/one', targetDefault = false, added = false) =>
    validateSettingsContribution({
      sections: [
        {
          id: 'hosts',
          label: 'Hosts',
          layout: 'form-inventory',
          items: [
            { id: 'one', label: 'One', fields: [{ id: 'one-root', label: 'Workspace' }] },
            {
              id: 'two',
              label: 'Two',
              formGroups: [
                {
                  id: 'first',
                  label: 'Saved host',
                  ...(targetDefault ? { meta: 'Default' } : {}),
                  fields: [{ id: 'two-root', label: 'Workspace', value: workspace }],
                  actions: [
                    { id: 'save-two', label: 'Save workspace', tone: 'primary' },
                    { id: 'default-two', label: 'Make default', fieldEffect: 'preserve' },
                  ],
                },
                ...(added ? [{ id: 'new', label: 'New host' }] : []),
                {
                  id: 'add',
                  label: 'Add host',
                  fields: [{ id: 'new-root', label: 'New workspace' }],
                  actions: [
                    { id: 'add-two', label: 'Add host', tone: 'primary', fieldEffect: 'reset' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })!;
  let contribution = makeContribution();
  const overflow = document.createElement('div');
  const draw = () => (
    <UnsavedChangesProvider>
      <DeclarativeSection
        contribution={contribution}
        section={contribution.sections[0]}
        module={{ handleSettingsAction: handler }}
        overflowTarget={overflow}
      />
    </UnsavedChangesProvider>
  );
  const handler = vi.fn(async (id, values) => {
    if (id === 'default-two') contribution = makeContribution('/one', true);
    if (id === 'save-two') contribution = makeContribution(values['two-root'], true);
    if (id === 'add-two') contribution = makeContribution('/new-root', true, true);
    view.rerender(draw());
  });
  const view = render(draw());
  const select = (name: string) => fireEvent.click(within(overflow).getByRole('button', { name }));
  select('Two');
  fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: '/new-root' } });
  fireEvent.click(screen.getByRole('button', { name: 'Make default' }));
  await screen.findByText('Default');
  expect(screen.getByLabelText('Workspace')).toHaveProperty('value', '/new-root');
  select('One');
  const guard = screen.getByRole('alertdialog', { name: 'Unsaved changes' });
  fireEvent.click(within(guard).getByRole('button', { name: 'Stay' }));
  fireEvent.click(
    within(screen.getByLabelText('Workspace').closest('fieldset')!).getByText('Save changes'),
  );
  await waitFor(() =>
    expect(handler).toHaveBeenCalledWith(
      'save-two',
      expect.objectContaining({ 'two-root': '/new-root' }),
    ),
  );
  fireEvent.change(screen.getByLabelText('New workspace'), { target: { value: 'D:/Work' } });
  fireEvent.click(
    within(screen.getByLabelText('New workspace').closest('fieldset')!).getByText('Save changes'),
  );
  await screen.findByText('New host');
  expect(screen.getByLabelText('New workspace')).toHaveProperty('value', '');
  expect(screen.getByLabelText('Workspace')).toHaveProperty('value', '/new-root');
  expect(within(overflow).getByRole('button', { name: 'Two', pressed: true })).toBeTruthy();
  expect(within(overflow).queryByRole('button', { name: 'Save changes' })).toBeNull();
  select('One');
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(within(overflow).getByRole('button', { name: 'One', pressed: true })).toBeTruthy();
});

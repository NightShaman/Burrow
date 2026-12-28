import { ConfirmProvider } from '../../app/ConfirmDialog';
import { cleanup, fireEvent, render as baseRender, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DeclarativeSection } from './ModSettingsHost';
import { validateSettingsContribution } from './SettingsContribution';
afterEach(cleanup);
const make = (value: string) =>
  validateSettingsContribution({
    sections: [
      {
        id: 'settings',
        label: 'Settings',
        layout: 'list-detail',
        items: [
          {
            id: 'one',
            label: 'One',
            fields: [{ id: 'name', label: 'Name', value }],
            actions: [{ id: 'save', label: 'Save' }],
          },
        ],
      },
    ],
  })!;
it('refreshes defaults, preserves dirty edits and renders detail without a portal', () => {
  const first = make('old');
  const view = render(
    <DeclarativeSection
      contribution={first}
      section={first.sections[0]}
      module={{}}
      overflowTarget={null}
    />,
  );
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('old');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'draft' } });
  const next = make('fresh');
  view.rerender(
    <DeclarativeSection
      contribution={next}
      section={next.sections[0]}
      module={{}}
      overflowTarget={null}
    />,
  );
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('draft');
});
it('does not claim success without a handler', async () => {
  const c = make('old');
  render(
    <DeclarativeSection
      contribution={c}
      section={c.sections[0]}
      module={{}}
      overflowTarget={null}
    />,
  );
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'new' } });
  fireEvent.click(screen.getByText('Save changes'));
  expect((await screen.findByRole('alert')).textContent).toContain('handler');
  expect(screen.queryByText('Saved.')).toBeNull();
});
it('submits successful actions', async () => {
  const c = make('old'),
    handler = vi.fn();
  render(
    <DeclarativeSection
      contribution={c}
      section={c.sections[0]}
      module={{ handleSettingsAction: handler }}
      overflowTarget={null}
    />,
  );
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'new' } });
  fireEvent.click(screen.getByText('Save changes'));
  await screen.findByText('Saved.');
  expect(handler).toHaveBeenCalledWith('save', { name: 'new' });
});

it('refreshes untouched defaults', () => {
  const first = make('old');
  const view = render(
    <DeclarativeSection
      contribution={first}
      section={first.sections[0]}
      module={{}}
      overflowTarget={null}
    />,
  );
  const next = make('fresh');
  view.rerender(
    <DeclarativeSection
      contribution={next}
      section={next.sections[0]}
      module={{}}
      overflowTarget={null}
    />,
  );
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('fresh');
});

function render(ui: Parameters<typeof baseRender>[0]) {
  return baseRender(ui, { wrapper: ConfirmProvider });
}

it('keeps a failed local action dirty and discards to its last confirmed value', async () => {
  const contribution = make('old');
  const handler = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('refused'));
  render(
    <DeclarativeSection
      contribution={contribution}
      section={contribution.sections[0]}
      module={{ handleSettingsAction: handler }}
      overflowTarget={null}
    />,
  );
  const input = screen.getByLabelText('Name');
  const save = screen.getByText('Save changes');
  expect(save).toHaveProperty('disabled', true);
  fireEvent.change(input, { target: { value: 'accepted' } });
  fireEvent.blur(input);
  expect(handler).not.toHaveBeenCalled();
  fireEvent.click(save);
  await screen.findByText('Saved.');
  fireEvent.change(input, { target: { value: 'pending' } });
  fireEvent.click(save);
  await screen.findByText('refused');
  expect(input).toHaveProperty('value', 'pending');
  expect(screen.getByText('Unsaved changes')).toBeTruthy();
  fireEvent.click(screen.getByText('Discard'));
  expect(input).toHaveProperty('value', 'accepted');
  expect(handler).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(save).toHaveProperty('disabled', true);
});

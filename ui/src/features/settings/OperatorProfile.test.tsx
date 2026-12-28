import { within, cleanup, fireEvent, render, screen, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../app/api';
import { UnsavedChangesProvider, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { OperatorProfile } from './OperatorProfile';

vi.mock('./AgentReferencePhoto', () => ({ AgentReferencePhoto: () => null }));
vi.mock('../../app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../app/api')>()),
  api: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
  vi.unstubAllGlobals();
});
const profile = { name: 'Reference operator', avatar: '' };
const deferred = () => {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

async function openProfile(onSaved = vi.fn(), loaded = profile) {
  render(<OperatorProfile onSaved={onSaved} />);
  await screen.findByDisplayValue(loaded.name);
  return onSaved;
}

function expectLastProfileWrite(expected: { name: string; avatar: string }) {
  expect(api).toHaveBeenLastCalledWith(
    '/api/settings/identities',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ kind: 'operator', id: 'default', ...expected }),
    }),
  );
}

function installImageOptimization(avatar = 'data:image/webp;base64,bmV3') {
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', { ...URL, createObjectURL: vi.fn(() => 'blob:avatar'), revokeObjectURL });
  class LoadedImage {
    naturalWidth = 64;
    naturalHeight = 64;
    onload: null | (() => void) = null;
    onerror: null | (() => void) = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal('Image', LoadedImage);
  const drawImage = vi.fn();
  const originalCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions,
  ) => {
    const element = originalCreateElement(tagName, options);
    if (tagName === 'canvas') {
      Object.defineProperty(element, 'getContext', { value: () => ({ drawImage }) });
      Object.defineProperty(element, 'toDataURL', { value: () => avatar });
    }
    return element;
  }) as typeof document.createElement);
  return { avatar, revokeObjectURL };
}

describe('Operator profile explicit save lifecycle audit', () => {
  it('treats a malformed profile response as a failed load without corrupting the saved baseline', async () => {
    vi.mocked(api).mockResolvedValue({ wizardStep: 'ready' });
    render(<OperatorProfile onSaved={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Invalid operator profile response',
    );
    expect((screen.getByLabelText('Displayed name') as HTMLInputElement).disabled).toBe(true);
  });

  it('keeps an unsuccessful load distinct from an editable profile and retries', async () => {
    vi.mocked(api)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ operator: profile });
    render(<OperatorProfile onSaved={vi.fn()} />);
    expect((screen.getByLabelText('Displayed name') as HTMLInputElement).disabled).toBe(true);
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load');
    fireEvent.click(screen.getByRole('button', { name: 'Retry operator profile' }));
    await screen.findByDisplayValue(profile.name);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('saves a trimmed name explicitly after blur', async () => {
    const accepted = { name: 'Changed operator', avatar: profile.avatar };
    vi.mocked(api)
      .mockResolvedValueOnce({ operator: profile })
      .mockResolvedValueOnce({ ok: true, operator: accepted });
    const onSaved = await openProfile();
    const input = screen.getByLabelText('Displayed name');
    fireEvent.change(input, { target: { value: '  Changed operator  ' } });
    fireEvent.blur(input);
    expect(api).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Save changes'));
    await screen.findByText('Operator profile saved.');
    expectLastProfileWrite(accepted);
    expect((input as HTMLInputElement).value).toBe(accepted.name);
    expect(onSaved).toHaveBeenCalledWith(accepted);
  });

  it('rejects blank names on blur without discarding the draft or issuing a PUT', async () => {
    vi.mocked(api).mockResolvedValue({ operator: profile });
    await openProfile();
    const input = screen.getByLabelText('Displayed name');
    fireEvent.change(input, { target: { value: '  ' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByText('Save changes'));
    expect(screen.getByRole('alert').textContent).toContain('cannot be empty');
    expect((input as HTMLInputElement).value).toBe('  ');
    expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  });

  it('preserves a failed name draft, reports failure, and retries it explicitly', async () => {
    vi.mocked(api)
      .mockResolvedValueOnce({ operator: profile })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: true, operator: { ...profile, name: 'Changed operator' } });
    const onSaved = await openProfile();
    const input = screen.getByLabelText('Displayed name');
    fireEvent.change(input, { target: { value: 'Changed operator' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByText('Save changes'));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not save');
    expect((input as HTMLInputElement).value).toBe('Changed operator');
    expect(onSaved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Operator profile saved.');
    expect(onSaved).toHaveBeenCalledWith({ name: 'Changed operator', avatar: '' });
  });

  it.each(['choose', 'paste'])(
    'previews a %s avatar but blocks saving an unfinished name',
    async (action) => {
      const image = installImageOptimization();
      const accepted = { name: profile.name, avatar: image.avatar };
      vi.mocked(api)
        .mockResolvedValueOnce({ operator: profile })
        .mockResolvedValueOnce({ ok: true, operator: accepted });
      const onSaved = await openProfile();
      const input = screen.getByLabelText('Displayed name');
      fireEvent.change(input, { target: { value: '  ' } });
      const file = new File(['avatar'], 'operator.png', { type: 'image/png' });
      if (action === 'choose') {
        fireEvent.change(document.querySelector('input[type="file"]')!, {
          target: { files: [file] },
        });
      } else {
        fireEvent.paste(screen.getByLabelText('Avatar image'), {
          clipboardData: { items: [{ type: file.type, getAsFile: () => file }] },
        });
      }
      await screen.findByDisplayValue('operator.png');
      expect(api).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Save changes')).toHaveProperty('disabled', true);
      expect(document.querySelector('.agent-avatar-preview img')).toHaveProperty(
        'src',
        image.avatar,
      );
      fireEvent.change(input, { target: { value: profile.name } });
      fireEvent.click(screen.getByText('Save changes'));
      await screen.findByText('Operator profile saved.');
      expectLastProfileWrite(accepted);
      expect(onSaved).toHaveBeenCalledWith(accepted);
      expect(image.revokeObjectURL).toHaveBeenCalledWith('blob:avatar');
    },
  );

  it('locks fields and prevents repeated mutation while saving', async () => {
    const pending = deferred();
    vi.mocked(api)
      .mockResolvedValueOnce({ operator: profile })
      .mockReturnValueOnce(pending.promise);
    const onSaved = await openProfile();
    const input = screen.getByLabelText('Displayed name');
    fireEvent.change(input, { target: { value: 'Changed operator' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByText('Save changes'));
    await screen.findByText('Saving operator profile…');
    expect((input as HTMLInputElement).disabled).toBe(true);
    fireEvent.blur(input);
    fireEvent.click(screen.getByText('Save changes'));
    expect(vi.mocked(api)).toHaveBeenCalledTimes(2);
    await act(async () =>
      pending.resolve({ ok: true, operator: { ...profile, name: 'Changed operator' } }),
    );
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('does not publish a late save result after unmount', async () => {
    const pending = deferred();
    vi.mocked(api)
      .mockResolvedValueOnce({ operator: profile })
      .mockReturnValueOnce(pending.promise);
    const onSaved = vi.fn();
    const view = render(<OperatorProfile onSaved={onSaved} />);
    const input = await screen.findByDisplayValue(profile.name);
    fireEvent.change(input, { target: { value: 'Changed operator' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByText('Save changes'));
    view.unmount();
    await act(async () =>
      pending.resolve({ ok: true, operator: { ...profile, name: 'Changed operator' } }),
    );
    expect(onSaved).not.toHaveBeenCalled();
  });
});

function LeaveProfile() {
  const navigate = useUnsavedNavigation();
  return (
    <button onClick={() => navigate(() => document.body.setAttribute('data-profile-left', 'yes'))}>
      Leave profile
    </button>
  );
}
function mountGuardedProfile(onSaved = vi.fn()) {
  document.body.removeAttribute('data-profile-left');
  render(
    <UnsavedChangesProvider>
      <OperatorProfile onSaved={onSaved} />
      <LeaveProfile />
    </UnsavedChangesProvider>,
  );
  return onSaved;
}

describe('Operator profile acknowledged saves and failures', () => {
  it.each([
    undefined,
    null,
    '',
    [],
    {},
    { ok: true },
    { ok: false, operator: profile },
    { operator: profile },
    { ok: true, operator: { name: 12, avatar: '' } },
    { ok: true, operator: { name: 'Changed', avatar: null } },
  ])(
    'rejects malformed save acknowledgement %j without publishing or clearing the draft',
    async (response) => {
      vi.mocked(api)
        .mockResolvedValueOnce({ operator: profile })
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce({ ok: true, operator: { ...profile, name: 'Changed' } });
      const onSaved = mountGuardedProfile();
      const input = await screen.findByDisplayValue(profile.name);
      fireEvent.change(input, { target: { value: 'Changed' } });
      fireEvent.blur(input);
      fireEvent.click(screen.getByText('Save changes'));
      expect((await screen.findByRole('alert')).textContent).toContain(
        'Invalid operator profile save response',
      );
      expect(input).toHaveProperty('value', 'Changed');
      expect(onSaved).not.toHaveBeenCalled();
      const unload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Leave profile' }));
      expect(screen.getByRole('alertdialog')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Stay' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
      await screen.findByText('Operator profile saved.');
      expect(onSaved).toHaveBeenCalledExactlyOnceWith({ ...profile, name: 'Changed' });
      expectLastProfileWrite({ ...profile, name: 'Changed' });
    },
  );

  it('uses server-accepted snapshot values for display, callback and discard baseline', async () => {
    const accepted = { name: 'Server accepted', avatar: 'data:image/png;base64,YQ==' };
    vi.mocked(api)
      .mockResolvedValueOnce({ operator: profile })
      .mockResolvedValueOnce({ ok: true, operator: { id: 'default', ...accepted }, agents: [] });
    const onSaved = mountGuardedProfile();
    const input = await screen.findByDisplayValue(profile.name);
    fireEvent.change(input, { target: { value: 'Client request' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByText('Save changes'));
    await screen.findByText('Operator profile saved.');
    expect(input).toHaveProperty('value', accepted.name);
    expect(document.querySelector('.agent-avatar-preview img')).toHaveProperty(
      'src',
      accepted.avatar,
    );
    expect(onSaved).toHaveBeenCalledExactlyOnceWith(accepted);
    fireEvent.change(input, { target: { value: 'Another draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Leave profile' }));
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Discard' }),
    );
    expect(input).toHaveProperty('value', accepted.name);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('retains both drafts after failed guard Save and discards the avatar preview and name together', async () => {
    const loaded = { ...profile, avatar: 'data:image/png;base64,YQ==' };
    vi.mocked(api)
      .mockResolvedValueOnce({ operator: loaded })
      .mockRejectedValueOnce(new Error('offline'));
    const onSaved = mountGuardedProfile();
    const input = await screen.findByDisplayValue(profile.name);
    fireEvent.change(input, { target: { value: 'Draft' } });
    fireEvent.click(screen.getByText('Remove image'));
    expect(api).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Leave profile'));
    fireEvent.click(screen.getByText('Save'));
    await screen.findByText(/offline/);
    expectLastProfileWrite({ name: 'Draft', avatar: '' });
    expect(onSaved).not.toHaveBeenCalled();
    expect(input).toHaveProperty('value', 'Draft');
    expect(screen.queryByText('Remove image')).toBeNull();
    fireEvent.click(screen.getByText('Discard'));
    expect(input).toHaveProperty('value', loaded.name);
    expect(screen.getByText('Remove image')).toBeTruthy();
  });
});

import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmProvider } from '../../app/ConfirmDialog';
import { ForgeGallery } from './ForgeGallery';
const api = vi.hoisted(() => vi.fn());
vi.mock('../../app/api', () => ({ api, fetchApi: vi.fn() }));
afterEach(() => {
  cleanup();
  api.mockReset();
});
const image = {
  jobId: 'job',
  artifactId: 'art',
  folderId: null as string | null,
  artifact: {
    id: 'art',
    kind: 'image',
    name: 'Portrait',
    mimeType: 'image/png',
    sizeBytes: 10,
    previewUrl: '/preview',
    downloadUrl: '/download',
  },
};
const renderGallery = () =>
  render(
    <ConfirmProvider>
      <ForgeGallery renderArtifact={(artifact) => <img alt={artifact.name} />} />
    </ConfirmProvider>,
  );
it('persists folders/subfolders and moves; remount reads saved placement', async () => {
  const data = {
    folders: [] as { id: string; name: string; parentId: string | null }[],
    images: [structuredClone(image)],
  };
  api.mockImplementation(async (path, init) => {
    if (!init?.method) return structuredClone(data);
    const body = JSON.parse(init.body);
    if (init.method === 'POST') {
      const folder = { id: `folder-${data.folders.length}`, ...body };
      data.folders.push(folder);
      return { folder };
    }
    expect(path).toBe('/api/forge/gallery/images');
    data.images[0].folderId = body.moves[0].folderId;
    return { changes: [{ ...body.moves[0], previousFolderId: null }] };
  });
  const view = renderGallery();
  await screen.findByAltText('Portrait');
  fireEvent.click(screen.getByText('＋ New folder'));
  fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'Smatchet' } });
  fireEvent.click(screen.getByText('Create folder'));
  await screen.findByText('Smatchet');
  fireEvent.click(screen.getByLabelText('Move Portrait'));
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: 'folder-0' } });
  fireEvent.click(screen.getByRole('button', { name: 'Move image' }));
  await waitFor(() => expect(screen.queryByAltText('Portrait')).toBeNull());
  fireEvent.click(screen.getByText('Smatchet'));
  await screen.findByAltText('Portrait');
  fireEvent.click(screen.getByText('＋ New folder'));
  fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'Outfits' } });
  fireEvent.click(screen.getByText('Create folder'));
  await screen.findByText('Outfits');
  expect(data.folders[1].parentId).toBe('folder-0');
  view.unmount();
  renderGallery();
  await screen.findByText('Smatchet');
  expect(screen.queryByAltText('Portrait')).toBeNull();
  fireEvent.click(screen.getByText('Smatchet'));
  await screen.findByAltText('Portrait');
});
it('shows load error and retries rather than presenting a successful empty gallery', async () => {
  api
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ folders: [], images: [image] });
  renderGallery();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByText('Retry'));
  await screen.findByAltText('Portrait');
});
it('retains image and dialog on move failure; retries explicitly', async () => {
  api.mockImplementation(async (_path, init) => {
    if (init?.method) throw Error('offline');
    return { folders: [], images: [image] };
  });
  renderGallery();
  await screen.findByAltText('Portrait');
  fireEvent.click(screen.getByLabelText('Move Portrait'));
  fireEvent.click(screen.getByRole('button', { name: 'Move image' }));
  await screen.findByText(/Could not move the image\. Please try again\./, {
    selector: '.forge-gallery-dialog p',
  });
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(screen.getByAltText('Portrait')).toBeTruthy();
});
it('keeps failed folder creation open and allows retry', async () => {
  api.mockImplementation(async (_path, init) => {
    if (init?.method) throw Error('offline');
    return { folders: [], images: [] };
  });
  renderGallery();
  await waitFor(() => expect(screen.queryByText('Loading media…')).toBeNull());
  fireEvent.click(screen.getByText('＋ New folder'));
  fireEvent.change(screen.getByLabelText('Folder name'), { target: { value: 'Test' } });
  fireEvent.click(screen.getByText('Create folder'));
  await screen.findByText(/Could not create the folder\. Please try again\./, {
    selector: '.forge-gallery-dialog p',
  });
  expect(screen.getByDisplayValue('Test')).toBeTruthy();
});

it('uses the shared Forge themed fields for folder names and move destinations', async () => {
  api.mockResolvedValue({ folders: [], images: [image] });
  renderGallery();
  await screen.findByAltText('Portrait');
  fireEvent.click(screen.getByText('＋ New folder'));
  const name = screen.getByLabelText('Folder name');
  expect(name.getAttribute('type')).toBe('text');
  expect(name.closest('label')?.classList.contains('forge-field')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByLabelText('Move Portrait'));
  expect(
    screen.getByLabelText('Destination').closest('label')?.classList.contains('forge-field'),
  ).toBe(true);
});

it('confirms artifact-only deletion, retains failures and removes on successful retry', async () => {
  let fail = true;
  api.mockImplementation(async (_path, init) => {
    if (init?.method === 'DELETE') {
      if (fail) throw Error('offline');
      return { ok: true };
    }
    return { folders: [], images: [image] };
  });
  renderGallery();
  await screen.findByAltText('Portrait');
  fireEvent.click(screen.getByLabelText('Delete Portrait'));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(api.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
  fireEvent.click(screen.getByLabelText('Delete Portrait'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await screen.findByRole('alert');
  expect(screen.getByAltText('Portrait')).toBeTruthy();
  fail = false;
  fireEvent.click(screen.getByLabelText('Delete Portrait'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByAltText('Portrait')).toBeNull());
  expect(api).toHaveBeenCalledWith(
    '/api/forge/gallery/images/job/art',
    expect.objectContaining({ method: 'DELETE' }),
  );
});
it('passes video media through the shared renderer and allows moving and deleting it', async () => {
  api.mockResolvedValue({
    folders: [],
    images: [
      {
        ...image,
        artifact: { ...image.artifact, kind: 'video', mimeType: 'video/mp4', name: 'Outfit.mp4' },
      },
    ],
  });
  render(
    <ConfirmProvider>
      <ForgeGallery
        renderArtifact={(artifact) =>
          artifact.kind === 'video' ? <video aria-label={artifact.name} controls /> : null
        }
      />
    </ConfirmProvider>,
  );
  await screen.findByLabelText('Outfit.mp4');
  expect(screen.getByLabelText('Move Outfit.mp4')).toBeTruthy();
  expect(screen.getByLabelText('Delete Outfit.mp4')).toBeTruthy();
});

const batchImages = [
  image,
  { ...image, artifactId: 'second', artifact: { ...image.artifact, name: 'Landscape' } },
];
const batchFolders = [{ id: 'folder', name: 'Saved', parentId: null }];

it('selects with checkboxes, cancels without writes and clears selection on navigation', async () => {
  api.mockResolvedValue({ folders: batchFolders, images: batchImages });
  renderGallery();
  await screen.findByAltText('Portrait');
  expect(screen.getByRole('button', { name: 'Move selected' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select Portrait' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select Landscape' }));
  expect(screen.getByText('2 selected')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Move selected' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(api.mock.calls.filter(([, init]) => init?.method)).toHaveLength(0);
  expect(screen.getByText('2 selected')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^Saved/ }));
  expect(screen.getByText('0 selected')).toBeTruthy();
});

it('keeps the entire batch on failure, retries atomically and undoes conditionally', async () => {
  const moves = batchImages.map(({ jobId, artifactId }) => ({
    jobId,
    artifactId,
    folderId: 'folder',
    expectedFolderId: null,
  }));
  api
    .mockResolvedValueOnce({ folders: batchFolders, images: batchImages })
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce({ changes: moves.map((m) => ({ ...m, previousFolderId: null })) })
    .mockResolvedValueOnce({ changes: [] });
  renderGallery();
  fireEvent.click(await screen.findByAltText('Portrait'), { ctrlKey: true });
  fireEvent.click(screen.getByAltText('Landscape'), { shiftKey: true });
  fireEvent.click(screen.getByRole('button', { name: 'Move selected' }));
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: 'folder' } });
  const form = screen.getByRole('dialog').querySelector('form')!;
  fireEvent.submit(form);
  await screen.findByText(/Could not move the selection/);
  expect(screen.getByText('2 selected')).toBeTruthy();
  fireEvent.submit(form);
  const undo = await screen.findByText('Undo');
  expect(screen.queryByAltText('Portrait')).toBeNull();
  expect(screen.queryByAltText('Landscape')).toBeNull();
  fireEvent.click(undo);
  await screen.findByAltText('Portrait');
  expect(screen.getByAltText('Landscape')).toBeTruthy();
  const writes = api.mock.calls.filter(([, init]) => init?.method === 'PUT');
  expect(writes.map(([path]) => path)).toEqual(Array(3).fill('/api/forge/gallery/images'));
  expect(writes.map(([, init]) => JSON.parse(init.body).moves)).toEqual([
    moves,
    moves,
    moves.map((m) => ({ ...m, folderId: null, expectedFolderId: 'folder' })),
  ]);
});

it('locks batch controls while pending and supports moving back to the gallery root', async () => {
  let resolve!: (value: unknown) => void;
  api.mockImplementation(async (_path, init) => {
    if (!init?.method)
      return {
        folders: batchFolders,
        images: batchImages.map((item) => ({ ...item, folderId: 'folder' })),
      };
    return new Promise((done) => {
      resolve = done;
    });
  });
  renderGallery();
  await screen.findByText('Saved');
  fireEvent.click(screen.getByRole('button', { name: /^Saved/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select Portrait' }));
  fireEvent.click(screen.getByRole('button', { name: 'Move selected' }));
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: '' } });
  fireEvent.submit(screen.getByRole('dialog').querySelector('form')!);
  expect(screen.getByRole('button', { name: 'Moving…' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByLabelText('Destination').hasAttribute('disabled')).toBe(true);
  resolve({ changes: [] });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api).toHaveBeenCalledWith(
    '/api/forge/gallery/images',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({
        moves: [{ jobId: 'job', artifactId: 'art', folderId: null, expectedFolderId: 'folder' }],
      }),
    }),
  );
});

it('shows catalog diagnostics and never labels an outage as an empty gallery', async () => {
  api.mockRejectedValueOnce(
    Object.assign(new Error('Gallery database is offline.'), {
      code: 'gallery_unavailable',
      status: 503,
    }),
  );
  renderGallery();
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Gallery database is offline.');
  expect(alert.textContent).toContain('gallery_unavailable; HTTP 503');
  expect(screen.queryByText('No images yet.')).toBeNull();
});

const managedFolders = [
  { id: 'parent', name: 'Projects', parentId: null },
  { id: 'folder', name: 'Launch', parentId: 'parent' },
  { id: 'child', name: 'Drafts', parentId: 'folder' },
  { id: 'deep', name: 'Revisions', parentId: 'child' },
  { id: 'other', name: 'Archive', parentId: null },
];

it('renames a nested folder using the server result and keeps failed edits available for retry', async () => {
  let finish!: (result: unknown) => void;
  let calls = 0;
  api.mockImplementation(async (_path, init) => {
    if (!init?.method) return { folders: managedFolders, images: [] };
    if (++calls === 1) throw Error('offline');
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  renderGallery();
  fireEvent.click(await screen.findByRole('button', { name: /^Projects/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Rename Launch' }));
  const name = screen.getByLabelText('Folder name');
  const submit = screen.getByRole('button', { name: 'Rename folder' });
  expect((name as HTMLInputElement).value).toBe('Launch');
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.change(name, { target: { value: '  Spring Launch  ' } });
  fireEvent.click(submit);
  await screen.findByText(/Could not rename the folder/);
  expect((name as HTMLInputElement).value).toBe('  Spring Launch  ');
  fireEvent.click(submit);
  expect(name.hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(api).toHaveBeenLastCalledWith(
    '/api/forge/gallery/folders/folder',
    expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ name: 'Spring Launch' }) }),
  );
  finish({ ok: true, folder: { ...managedFolders[1], name: 'Spring launch' } });
  fireEvent.click(await screen.findByRole('button', { name: /^Spring launch/ }));
  expect(screen.getByRole('button', { name: /^Drafts/ })).toBeTruthy();
});

it('excludes invalid folder destinations and moves a whole subtree to root', async () => {
  api.mockImplementation(async (_path, init) =>
    init?.method
      ? { ok: true, folder: { ...managedFolders[1], parentId: null } }
      : { folders: managedFolders, images: [{ ...image, folderId: 'folder' }] },
  );
  renderGallery();
  fireEvent.click(await screen.findByRole('button', { name: /^Projects/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Move folder Launch' }));
  expect(screen.getByRole('button', { name: 'Move folder' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
    'Choose a destination',
    'Gallery (no folder)',
    'Archive',
  ]);
  fireEvent.change(screen.getByLabelText('Destination'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Move folder' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api).toHaveBeenLastCalledWith(
    '/api/forge/gallery/folders/folder',
    expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ parent: null }) }),
  );
  expect(screen.queryByText('Launch')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Gallery' }));
  fireEvent.click(screen.getByRole('button', { name: 'Move folder Launch' }));
  expect(screen.queryByRole('option', { name: 'Gallery (no folder)' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: /^Launch/ }));
  expect(screen.getByAltText('Portrait')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^Drafts/ }));
  expect(screen.getByRole('button', { name: /^Revisions/ })).toBeTruthy();
});

it('confirms folder deletion, preserves failed deletes, and promotes direct contents one level', async () => {
  let fail = true;
  api.mockImplementation(async (_path, init) => {
    if (!init?.method)
      return {
        folders: managedFolders,
        images: [
          { ...image, folderId: 'folder' },
          { ...batchImages[1], folderId: 'child' },
        ],
      };
    if (fail) throw Error('offline');
    return { ok: true, id: 'folder', parentId: 'parent' };
  });
  renderGallery();
  fireEvent.click(await screen.findByRole('button', { name: /^Projects/ }));
  const deleteFolder = screen.getByRole('button', { name: 'Delete folder Launch' });
  fireEvent.click(deleteFolder);
  expect(screen.getByRole('alertdialog').textContent).toContain(
    'media and direct subfolders will move up one level',
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  });
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(deleteFolder);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await screen.findByText(/Could not delete the folder/);
  expect(screen.getByText('Launch')).toBeTruthy();
  expect(screen.queryByAltText('Portrait')).toBeNull();
  fail = false;
  fireEvent.click(deleteFolder);
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await screen.findByAltText('Portrait');
  expect(api).toHaveBeenLastCalledWith(
    '/api/forge/gallery/folders/folder',
    expect.objectContaining({ method: 'DELETE' }),
  );
  expect(api.mock.lastCall?.[1].body).toBeUndefined();
  expect(screen.queryByText('Launch')).toBeNull();
  expect(screen.queryByAltText('Landscape')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /^Drafts/ }));
  expect(screen.getByAltText('Landscape')).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Revisions/ })).toBeTruthy();
});

it('reorders siblings by keyboard and keeps the persisted insertion order', async () => {
  const folders = [...batchFolders, { id: 'other', name: 'Other', parentId: null }];
  api.mockResolvedValueOnce({ folders, images: [] }).mockResolvedValueOnce({ folder: folders[1] });
  renderGallery();
  const other = await screen.findByRole('button', { name: /^Other/ });
  fireEvent.keyDown(other, { key: 'ArrowLeft', altKey: true });
  await waitFor(() => expect(document.querySelector('.forge-gallery-folder-open')).toBe(other));
  expect(api).toHaveBeenCalledWith(
    '/api/forge/gallery/folders/other',
    expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ parent: null, beforeId: 'folder' }),
    }),
  );
});

it('drops the current selection together and never accepts an outside drag', async () => {
  api
    .mockResolvedValueOnce({ folders: batchFolders, images: batchImages })
    .mockResolvedValueOnce({ changes: [] });
  renderGallery();
  const saved = await screen.findByText('Saved');
  const img = screen.getByAltText('Portrait');
  const dataTransfer = { clearData: vi.fn(), setData: vi.fn(), setDragImage: vi.fn() };
  fireEvent.drop(saved, { dataTransfer });
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(img, { key: 'a', ctrlKey: true });
  fireEvent.dragStart(img, { dataTransfer });
  fireEvent.dragOver(saved, { dataTransfer });
  fireEvent.drop(saved, { dataTransfer });
  await waitFor(() => expect(screen.queryByAltText('Landscape')).toBeNull());
  expect(JSON.parse(api.mock.calls[1][1].body).moves).toHaveLength(2);
});

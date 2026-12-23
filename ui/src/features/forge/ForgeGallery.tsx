import { apiErrorMessage } from '../../app/apiError';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useConfirm } from '../../app/ConfirmDialog';
import { AccessibleModal } from '../../app/AccessibleModal';
import { MediaViewer } from '../../app/ImagePreview';
import './forgeGallery.css';
import { useOwnedApi } from '../../app/useOwnedApi';

type Artifact = {
  id: string;
  kind: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  previewUrl: string;
  downloadUrl: string;
};
type Picture = { id: string; name: string; artifact: Artifact; jobId: string; artifactId: string };
type Folder = { id: string; name: string; parentId: string | null };
type Catalog = {
  folders: Folder[];
  images: { jobId: string; artifactId: string; folderId: string | null; artifact: Artifact }[];
};
const folderEndpoint = (id: string) => `/api/forge/gallery/folders/${encodeURIComponent(id)}`;

export type GalleryPreview = {
  open: () => void;
  preload: boolean;
  show?: (src: string | null | undefined) => void;
};

export function ForgeGallery({
  renderArtifact,
  renderViewerFooter,
}: {
  renderArtifact: (artifact: Artifact, jobId: string, preview: GalleryPreview) => ReactNode;
  renderViewerFooter?: (artifact: Artifact, jobId: string, close: () => void) => ReactNode;
}) {
  const owned = useOwnedApi();
  const confirm = useConfirm();
  const [catalog, setCatalog] = useState<Catalog>({ folders: [], images: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError('');
    owned
      .api<Catalog>('/api/forge/gallery')
      .then((data) => {
        if (active) setCatalog(data);
      })
      .catch((cause) => {
        if (active) setLoadError(apiErrorMessage(cause, 'Could not load the gallery.'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [owned, attempt]);
  const { folders } = catalog;
  const [current, setCurrent] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<Folder | null>(null);
  const [movingFolder, setMovingFolder] = useState<Folder | null>(null);
  const confirmingFolderDeletion = useRef(false);
  const [name, setName] = useState('');
  const [moving, setMoving] = useState<Picture[] | null>(null);
  const [batchMove, setBatchMove] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const navigate = (folderId: string | null) => {
    if (busy) return;
    setCurrent(folderId);
    setSelected([]);
  };
  const [destination, setDestination] = useState('');
  const ancestors: Folder[] = [];
  let cursor = current;
  while (cursor) {
    const folder = folders.find((item) => item.id === cursor);
    if (!folder) break;
    ancestors.unshift(folder);
    cursor = folder.parentId;
  }
  const visible: Picture[] = catalog.images
    .filter((image) => (image.folderId ?? null) === current)
    .map((image) => ({
      ...image,
      id: `${image.jobId}:${image.artifactId}`,
      name: image.artifact.name,
    }));
  const media = visible.filter(
    ({ artifact }) =>
      (artifact.kind === 'image' || artifact.kind === 'video') && artifact.previewUrl,
  );
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [viewerSrc, setViewerSrc] = useState<string | null>();
  const index = media.findIndex((item) => item.id === viewerId);
  const viewing = media[index];
  const closeViewer = () => {
    setViewerId(null);
    setViewerSrc(undefined);
  };
  const children = folders.filter((folder) => folder.parentId === current);
  const lineage = (folder: Folder) => {
    const chain = [folder];
    let parentId = folder.parentId;
    while (parentId) {
      const parent = folders.find((item) => item.id === parentId);
      if (!parent || chain.includes(parent)) break;
      chain.unshift(parent);
      parentId = parent.parentId;
    }
    return chain;
  };
  const destinations = movingFolder
    ? folders.filter(
        (folder) =>
          folder.id !== movingFolder.parentId &&
          !lineage(folder).some((ancestor) => ancestor.id === movingFolder.id),
      )
    : folders;
  const folderDestination = destination || null;
  const validFolderDestination =
    movingFolder !== null &&
    folderDestination !== movingFolder.parentId &&
    (folderDestination === null || destinations.some((folder) => folder.id === folderDestination));
  const folderNameTitle = renaming ? 'Rename folder' : 'New folder';
  const moveTitle = movingFolder ? 'Move folder' : batchMove ? 'Move selected' : 'Move image';
  const closeFolderName = () => {
    setCreating(false);
    setRenaming(null);
    setError('');
  };
  const closeMove = () => {
    setMoving(null);
    setMovingFolder(null);
    setError('');
  };
  const updateFolder = async (
    folder: Folder,
    changes: { name: string } | { parent: string | null },
  ) => {
    const result = await owned.api<{ ok: true; folder: Folder }>(folderEndpoint(folder.id), {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
    setCatalog((data) => ({
      ...data,
      folders: data.folders.map((item) => (item.id === folder.id ? result.folder : item)),
    }));
  };
  const deleteFolder = async (folder: Folder) => {
    if (busy || confirmingFolderDeletion.current) return;
    confirmingFolderDeletion.current = true;
    try {
      if (
        !(await confirm({
          title: 'Delete folder?',
          message: `Delete “${folder.name}”? Its media and direct subfolders will move up one level to the parent folder or Gallery root.`,
          confirmLabel: 'Delete',
          tone: 'danger',
        }))
      )
        return;
      setBusy(true);
      setError('');
      const { id, parentId } = await owned.api<{ ok: true; id: string; parentId: string | null }>(
        folderEndpoint(folder.id),
        { method: 'DELETE' },
      );
      setCatalog((data) => ({
        ...data,
        folders: data.folders
          .filter((item) => item.id !== id)
          .map((item) => (item.parentId === id ? { ...item, parentId } : item)),
        images: data.images.map((item) =>
          item.folderId === id ? { ...item, folderId: parentId } : item,
        ),
      }));
    } catch (cause) {
      setError(apiErrorMessage(cause, 'Could not delete the folder. Please try again.'));
    } finally {
      confirmingFolderDeletion.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="forge-gallery" aria-label="Media gallery">
      {viewing && (
        <MediaViewer
          video={viewing.artifact.kind === 'video'}
          alt={viewing.name}
          src={viewerSrc}
          onClose={closeViewer}
          navigation={{
            index,
            count: media.length,
            onSelect: (next) => {
              setViewerSrc(undefined);
              setViewerId(media[next].id);
            },
          }}
        >
          {renderViewerFooter?.(viewing.artifact, viewing.jobId, closeViewer)}
        </MediaViewer>
      )}
      <header className="forge-gallery-toolbar">
        <nav aria-label="Gallery folders">
          <button
            disabled={busy}
            onClick={() => navigate(null)}
            aria-current={current === null ? 'page' : undefined}
          >
            Gallery
          </button>
          {ancestors.map((folder) => (
            <span key={folder.id}>
              <span aria-hidden="true"> / </span>
              <button
                disabled={busy}
                onClick={() => navigate(folder.id)}
                aria-current={folder.id === current ? 'page' : undefined}
              >
                {folder.name}
              </button>
            </span>
          ))}
        </nav>
        <button
          disabled={loading || busy || !!loadError}
          onClick={() => {
            setName('');
            setError('');
            setCreating(true);
          }}
        >
          ＋ New folder
        </button>
      </header>
      <div className="forge-gallery-selection" aria-label="Gallery selection">
        <span role="status">{selected.length} selected</span>
        <button
          disabled={loading || busy || !selected.length}
          onClick={() => {
            setMoving(visible.filter((picture) => selected.includes(picture.id)));
            setBatchMove(true);
            setDestination(current ?? '');
            setError('');
          }}
        >
          Move selected
        </button>
        <button disabled={busy || !selected.length} onClick={() => setSelected([])}>
          Clear selection
        </button>
      </div>
      {loadError && (
        <p role="alert">
          {loadError}{' '}
          <button disabled={busy} onClick={() => setAttempt((value) => value + 1)}>
            Retry
          </button>
        </p>
      )}
      {error && !creating && !renaming && !moving && !movingFolder && (
        <p role="alert">
          {error}{' '}
          <button
            disabled={busy}
            onClick={() => {
              setError('');
              setAttempt((value) => value + 1);
            }}
          >
            Retry
          </button>
        </p>
      )}
      <div
        className="forge-gallery-scroll"
        role="region"
        aria-label="Gallery contents"
        tabIndex={0}
      >
        {loading ? (
          <p role="status">Loading media…</p>
        ) : (
          <>
            {children.length > 0 && (
              <div className="forge-gallery-folders">
                {children.map((folder) => (
                  <article className="forge-gallery-folder" key={folder.id}>
                    <button
                      className="forge-gallery-folder-open"
                      disabled={busy}
                      onClick={() => navigate(folder.id)}
                    >
                      <span aria-hidden="true">▱</span>
                      <strong>{folder.name}</strong>
                      <small>
                        {catalog.images.filter((image) => image.folderId === folder.id).length}{' '}
                        items · {folders.filter((item) => item.parentId === folder.id).length}{' '}
                        folders
                      </small>
                    </button>
                    <footer>
                      <button
                        disabled={busy}
                        aria-label={`Rename ${folder.name}`}
                        onClick={() => {
                          setError('');
                          setName(folder.name);
                          setRenaming(folder);
                        }}
                      >
                        Rename
                      </button>
                      <button
                        disabled={busy}
                        aria-label={`Move folder ${folder.name}`}
                        onClick={() => {
                          setError('');
                          setDestination(folder.parentId ?? '');
                          setMovingFolder(folder);
                        }}
                      >
                        Move
                      </button>
                      <button
                        disabled={busy}
                        aria-label={`Delete folder ${folder.name}`}
                        onClick={() => void deleteFolder(folder)}
                      >
                        Delete
                      </button>
                    </footer>
                  </article>
                ))}
              </div>
            )}
            <div className="forge-gallery-pictures">
              {visible.map((picture) => (
                <article
                  className={`forge-gallery-picture${selected.includes(picture.id) ? ' is-selected' : ''}`}
                  key={picture.id}
                >
                  <label className="forge-gallery-select">
                    <input
                      type="checkbox"
                      aria-label={`Select ${picture.name}`}
                      checked={selected.includes(picture.id)}
                      disabled={busy}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelected((ids) =>
                          checked ? [...ids, picture.id] : ids.filter((id) => id !== picture.id),
                        );
                      }}
                    />
                    Select
                  </label>
                  <div className="forge-gallery-media">
                    {renderArtifact(picture.artifact, picture.jobId, {
                      open: () => setViewerId(picture.id),
                      preload:
                        !!viewing && (media[index - 1] === picture || media[index + 1] === picture),
                      show: viewing === picture ? setViewerSrc : undefined,
                    })}
                  </div>
                  <footer>
                    <span title={picture.name}>{picture.name}</span>
                    <button
                      disabled={busy}
                      aria-label={`Move ${picture.name}`}
                      onClick={() => {
                        setMoving([picture]);
                        setBatchMove(false);
                        setError('');
                        setDestination(current ?? '');
                      }}
                    >
                      Move
                    </button>
                    <button
                      disabled={busy}
                      aria-label={`Delete ${picture.name}`}
                      onClick={async () => {
                        if (
                          busy ||
                          !(await confirm({
                            title: 'Delete media?',
                            message: `Permanently delete “${picture.name}”? Its original Forge links will stop working. Archive history and copies already sent in chat stay intact.`,
                            confirmLabel: 'Delete',
                            tone: 'danger',
                          }))
                        )
                          return;
                        setBusy(true);
                        setError('');
                        try {
                          await owned.api(
                            `/api/forge/gallery/images/${encodeURIComponent(picture.jobId)}/${encodeURIComponent(picture.artifactId)}`,
                            { method: 'DELETE' },
                          );
                          setSelected((ids) => ids.filter((id) => id !== picture.id));
                          setCatalog((data) => ({
                            ...data,
                            images: data.images.filter(
                              (image) => `${image.jobId}:${image.artifactId}` !== picture.id,
                            ),
                          }));
                        } catch (cause) {
                          setError(
                            apiErrorMessage(cause, 'Could not delete the media. Please try again.'),
                          );
                        } finally {
                          setBusy(false);
                        }
                      }}
                    >
                      Delete
                    </button>
                  </footer>
                </article>
              ))}
            </div>
            {!loadError && !error && !visible.length && (
              <p className="forge-gallery-empty">
                {current
                  ? 'No media in this folder yet.'
                  : children.length
                    ? 'All media are in folders.'
                    : 'No generated images or videos yet.'}
              </p>
            )}
          </>
        )}
      </div>
      {(creating || renaming) && (
        <div className="forge-gallery-backdrop">
          <AccessibleModal
            className="forge-gallery-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={folderNameTitle}
            onClose={() => {
              if (!busy) closeFolderName();
            }}
          >
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                if (!name.trim() || name.trim() === renaming?.name || busy) return;
                setBusy(true);
                setError('');
                try {
                  if (renaming) {
                    await updateFolder(renaming, { name: name.trim() });
                  } else {
                    const result = await owned.api<{ folder: Folder }>(
                      '/api/forge/gallery/folders',
                      {
                        method: 'POST',
                        body: JSON.stringify({ name: name.trim(), parentId: current }),
                      },
                    );
                    setCatalog((data) => ({ ...data, folders: [...data.folders, result.folder] }));
                  }
                  closeFolderName();
                } catch (cause) {
                  setError(
                    apiErrorMessage(
                      cause,
                      renaming
                        ? 'Could not rename the folder. Please try again.'
                        : 'Could not create the folder. Please try again.',
                    ),
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              <h2>{folderNameTitle}</h2>
              {error && <p role="alert">{error}</p>}
              <label className="forge-field">
                Folder name
                <input
                  type="text"
                  disabled={busy}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={200}
                />
              </label>
              <div>
                <button type="button" disabled={busy} onClick={closeFolderName}>
                  Cancel
                </button>
                <button disabled={busy || !name.trim() || name.trim() === renaming?.name}>
                  {renaming ? (busy ? 'Renaming…' : 'Rename folder') : 'Create folder'}
                </button>
              </div>
            </form>
          </AccessibleModal>
        </div>
      )}
      {(moving || movingFolder) && (
        <div className="forge-gallery-backdrop">
          <AccessibleModal
            className="forge-gallery-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={moveTitle}
            onClose={() => {
              if (!busy) closeMove();
            }}
          >
            <form
              onSubmit={async (event) => {
                event.preventDefault();
                if (busy || (!moving && !movingFolder) || (movingFolder && !validFolderDestination))
                  return;
                setBusy(true);
                setError('');
                if (movingFolder) {
                  try {
                    await updateFolder(movingFolder, { parent: folderDestination });
                    closeMove();
                  } catch (cause) {
                    setError(
                      apiErrorMessage(cause, 'Could not move the folder. Please try again.'),
                    );
                  } finally {
                    setBusy(false);
                  }
                  return;
                }
                if (!moving) return;
                const results = await Promise.allSettled(
                  moving.map((picture) =>
                    owned.api(
                      `/api/forge/gallery/images/${encodeURIComponent(picture.jobId)}/${encodeURIComponent(picture.artifactId)}`,
                      { method: 'PUT', body: JSON.stringify({ folderId: destination || null }) },
                    ),
                  ),
                );
                const succeeded = new Set(
                  moving
                    .filter((_, index) => results[index].status === 'fulfilled')
                    .map((picture) => picture.id),
                );
                const failed = moving.filter((picture) => !succeeded.has(picture.id));
                setCatalog((data) => ({
                  ...data,
                  images: data.images.map((image) =>
                    succeeded.has(`${image.jobId}:${image.artifactId}`)
                      ? { ...image, folderId: destination || null }
                      : image,
                  ),
                }));
                setSelected((ids) => ids.filter((id) => !succeeded.has(id)));
                if (failed.length) {
                  setMoving(failed);
                  setError(
                    [
                      batchMove
                        ? `${succeeded.size} moved; ${failed.length} could not be moved. Retry will move only the remaining items.`
                        : 'Could not move the image. Please try again.',
                      ...Array.from(
                        new Set(
                          results.flatMap((result) =>
                            result.status === 'rejected'
                              ? [apiErrorMessage(result.reason, '').trim()]
                              : [],
                          ),
                        ),
                      ),
                    ].join(' '),
                  );
                } else {
                  setMoving(null);
                }
                setBusy(false);
              }}
            >
              <h2>
                {movingFolder
                  ? `Move “${movingFolder.name}”`
                  : batchMove
                    ? `Move ${moving?.length} selected items`
                    : moveTitle}
              </h2>
              {error && <p role="alert">{error}</p>}
              <label className="forge-field">
                Destination
                <select
                  disabled={busy}
                  value={destination}
                  onChange={(event) => setDestination(event.target.value)}
                >
                  {movingFolder && (
                    <option value={movingFolder.parentId ?? ''} disabled>
                      Choose a destination
                    </option>
                  )}
                  {(!movingFolder || movingFolder.parentId !== null) && (
                    <option value="">Gallery (no folder)</option>
                  )}
                  {destinations.map((folder) => (
                    <option key={folder.id} value={folder.id}>
                      {lineage(folder)
                        .map((item) => item.name)
                        .join(' / ')}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <button type="button" disabled={busy} onClick={closeMove}>
                  Cancel
                </button>
                <button disabled={busy || (movingFolder !== null && !validFolderDestination)}>
                  {busy ? 'Moving…' : moveTitle}
                </button>
              </div>
            </form>
          </AccessibleModal>
        </div>
      )}
    </section>
  );
}

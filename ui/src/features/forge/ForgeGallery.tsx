import { useGalleryDrag } from './useGalleryDrag';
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
type Move = {
  jobId: string;
  artifactId: string;
  folderId: string | null;
  expectedFolderId: string | null;
};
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
        if (active) {
          setCatalog(data);
          setSelected([]);
          setUndo([]);
          anchor.current = null;
          setCurrent((id) => (data.folders.some((f) => f.id === id) ? id : null));
        }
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
    anchor.current = null;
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
    changes: { name: string } | { parent: string | null; beforeId?: string | null },
  ) => {
    const result = await owned.api<{ ok: true; folder: Folder }>(folderEndpoint(folder.id), {
      method: 'PATCH',
      body: JSON.stringify(changes),
    });
    setCatalog((data) => {
      if ('name' in changes)
        return {
          ...data,
          folders: data.folders.map((item) => (item.id === folder.id ? result.folder : item)),
        };
      const rest = data.folders.filter((item) => item.id !== folder.id);
      const at = rest.findIndex((item) => item.id === changes.beforeId);
      rest.splice(at < 0 ? rest.length : at, 0, result.folder);
      return { ...data, folders: rest };
    });
  };
  const anchor = useRef<string | null>(null);
  const selection = new Set(selected);
  const select = (id: string, range: boolean, add: boolean) => {
    const start = visible.findIndex((p) => p.id === anchor.current),
      end = visible.findIndex((p) => p.id === id);
    if (range && start >= 0) {
      const span = visible.slice(Math.min(start, end), Math.max(start, end) + 1).map((p) => p.id);
      setSelected(add ? [...new Set([...selected, ...span])] : span);
      return;
    }
    anchor.current = id;
    setSelected(selection.has(id) ? selected.filter((key) => key !== id) : [...selected, id]);
  };
  const [undo, setUndo] = useState<Move[]>([]);
  async function place(moves: Move[], reverse = false) {
    setBusy(true);
    setError('');
    try {
      const { changes } = await owned.api<{
        changes: (Move & { previousFolderId: string | null })[];
      }>('/api/forge/gallery/images', { method: 'PUT', body: JSON.stringify({ moves }) });
      const placements = new Map(moves.map((m) => [`${m.jobId}:${m.artifactId}`, m.folderId]));
      setCatalog((data) => ({
        ...data,
        images: data.images.map((image) => {
          const folderId = placements.get(`${image.jobId}:${image.artifactId}`);
          return folderId === undefined ? image : { ...image, folderId };
        }),
      }));
      setSelected((ids) => ids.filter((id) => !placements.has(id)));
      anchor.current = null;
      setUndo(
        reverse
          ? []
          : changes.map(({ jobId, artifactId, folderId, previousFolderId }) => ({
              jobId,
              artifactId,
              folderId: previousFolderId,
              expectedFolderId: folderId,
            })),
      );
      closeMove();
    } catch (cause) {
      setError(
        `${reverse ? 'Could not undo the move.' : moves.length === 1 ? 'Could not move the image. Please try again.' : 'Could not move the selection.'} ${apiErrorMessage(cause, '')}`,
      );
    } finally {
      setBusy(false);
    }
  }
  const movePictures = (pictures: Picture[], folderId: string | null) =>
    place(
      pictures.map(({ jobId, artifactId }) => ({
        jobId,
        artifactId,
        folderId,
        expectedFolderId: current,
      })),
    );
  async function relocate(folder: Folder, parent: string | null, beforeId: string | null) {
    setBusy(true);
    setError('');
    try {
      await updateFolder(folder, { parent, beforeId });
    } catch (cause) {
      setError(apiErrorMessage(cause, 'Could not move folder.'));
    } finally {
      setBusy(false);
    }
  }
  const drag = useGalleryDrag(busy, (source, target, side) => {
    if ('pictures' in source) {
      if (target !== current) {
        const ids = new Set(source.pictures);
        void movePictures(
          visible.filter((p) => ids.has(p.id)),
          target,
        );
      }
      return;
    }
    const folder = children.find((f) => f.id === source.folder);
    if (!folder) return;
    if (side === 'inside') {
      if (target !== current) void relocate(folder, target, null);
      return;
    }
    const index = children.findIndex((f) => f.id === target);
    const before = children[index + (side === 'after' ? 1 : 0)]?.id ?? null;
    if (before !== folder.id) void relocate(folder, current, before);
  });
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
      if (undo.some((m) => m.folderId === id || m.expectedFolderId === id)) setUndo([]);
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
    <section
      className="forge-gallery"
      aria-label="Media gallery"
      onKeyDown={(event) => {
        if (
          busy ||
          viewing ||
          creating ||
          renaming ||
          moving ||
          movingFolder ||
          !event.currentTarget.contains(event.target as Node)
        )
          return;
        if (event.key === 'Escape') {
          drag.stop();
          anchor.current = null;
          setSelected([]);
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
          event.preventDefault();
          setSelected(visible.map((p) => p.id));
        }
      }}
    >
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
            {...drag.target(null)}
            title="Gallery root · Drop here to unfile"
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
                {...drag.target(folder.id)}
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
        {undo.length > 0 && (
          <>
            <small role="status">Moved {undo.length}</small>
            <button disabled={busy} onClick={() => void place(undo, true)}>
              Undo
            </button>
          </>
        )}
        <button
          disabled={loading || busy || !selected.length}
          onClick={() => {
            setMoving(visible.filter((picture) => selection.has(picture.id)));
            setBatchMove(true);
            setDestination(current ?? '');
            setError('');
          }}
        >
          Move selected
        </button>
        <button
          disabled={busy || !selected.length}
          onClick={() => {
            anchor.current = null;
            setSelected([]);
          }}
        >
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
        {...drag.scroll}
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
                  <article
                    className="forge-gallery-folder"
                    key={folder.id}
                    {...drag.draggable({ folder: folder.id })}
                    {...drag.target(folder.id, true)}
                  >
                    <button
                      title="Drop at an edge to reorder or in the center to nest · Alt + Left or Right to reorder"
                      onKeyDown={(event) => {
                        if (
                          busy ||
                          !event.altKey ||
                          !['ArrowLeft', 'ArrowRight'].includes(event.key)
                        )
                          return;
                        event.preventDefault();
                        const i = children.indexOf(folder);
                        const left = event.key === 'ArrowLeft';
                        if (left ? i > 0 : i < children.length - 1)
                          void relocate(
                            folder,
                            current,
                            children[left ? i - 1 : i + 2]?.id ?? null,
                          );
                      }}
                      className="forge-gallery-folder-open"
                      aria-disabled={busy}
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
                  className={`forge-gallery-picture${selection.has(picture.id) ? ' is-selected' : ''}`}
                  key={picture.id}
                  {...drag.draggable({
                    pictures: selection.has(picture.id) ? selected : [picture.id],
                  })}
                  onClickCapture={(event) => {
                    if (
                      busy ||
                      !(event.ctrlKey || event.metaKey || event.shiftKey) ||
                      (event.target as Element).closest('footer,label')
                    )
                      return;
                    event.preventDefault();
                    event.stopPropagation();
                    select(picture.id, event.shiftKey, event.ctrlKey || event.metaKey);
                  }}
                >
                  <label className="forge-gallery-select">
                    <input
                      type="checkbox"
                      aria-label={`Select ${picture.name}`}
                      checked={selection.has(picture.id)}
                      disabled={busy}
                      onChange={(event) =>
                        select(picture.id, (event.nativeEvent as MouseEvent).shiftKey, true)
                      }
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
                          if (
                            undo.some(
                              (m) =>
                                m.jobId === picture.jobId && m.artifactId === picture.artifactId,
                            )
                          )
                            setUndo([]);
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
                if (movingFolder) {
                  setBusy(true);
                  setError('');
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
                await movePictures(moving, folderDestination);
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

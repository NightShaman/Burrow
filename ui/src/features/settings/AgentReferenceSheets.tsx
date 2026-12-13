import { useEffect, useRef, useState } from 'react';
import { api, fetchApi } from '../../app/api';
import { AgentReferencePhoto } from './AgentReferencePhoto';
import './agentReferenceSheets.css';

const roles = { look: 'Look', colors: 'Colors', tattoos: 'Tattoos' };
type Role = keyof typeof roles;
type Image = { id: string; fileName: string; contentUrl: string; mimeType: string };
type Sheet = Image & { role: Role };
type Library = {
  ok: true;
  agentId: string;
  sheets: Sheet[];
  defaultSheetIds: string[];
  legacyPortrait: Image | null;
};
const imageTypes = ['image/png', 'image/jpeg', 'image/webp'];

function Preview({ image }: { image?: Image | null }) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!image) return;
    const controller = new AbortController();
    let objectUrl = '';
    void fetchApi(image.contentUrl, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Preview unavailable');
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [image?.contentUrl]);
  return url && !failed ? (
    <img src={url} alt={image?.fileName ?? ''} onError={() => setFailed(true)} />
  ) : (
    <span>{failed ? 'Preview unavailable' : '—'}</span>
  );
}

export function AgentReferenceSheets({
  agentId,
  name,
  disabled,
  onBusyChange,
}: {
  agentId: string;
  name: string;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const base = `/api/agents/${encodeURIComponent(agentId)}/reference-sheets`;
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const pasteTarget = useRef<HTMLTextAreaElement>(null);
  const pasteAttempt = useRef(0);
  useEffect(() => {
    if (pasteOpen) pasteTarget.current?.focus();
  }, [pasteOpen]);
  const lock = useRef(false);
  const [unsupported, setUnsupported] = useState(false);
  const [library, setLibrary] = useState<Library>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [uploadRole, setUploadRole] = useState<Role>('look');
  const [removeId, setRemoveId] = useState('');
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [legacyBusy, setLegacyBusy] = useState(false);
  const selected = library?.sheets.find((sheet) => sheet.id === selectedId) ?? library?.sheets[0];
  const defaults = library?.defaultSheetIds ?? [];
  const defaultSheets = defaults.flatMap(
    (id) => library?.sheets.find((sheet) => sheet.id === id) ?? [],
  );
  const cover = defaultSheets[0] ?? library?.legacyPortrait;
  const locked = disabled || busy || legacyBusy;
  async function load(signal?: AbortSignal) {
    setError('');
    try {
      const result = await api<Library>(base, { signal });
      if (!signal?.aborted) accept(result);
    } catch (cause) {
      if (signal?.aborted) return;
      if ((cause as { status?: number })?.status === 404) setUnsupported(true);
      else fail(cause);
    }
  }
  function fail(cause: unknown) {
    setError(cause instanceof Error ? cause.message : 'Could not update reference sheets.');
  }
  function accept(result: Library) {
    if (
      result?.ok !== true ||
      result.agentId !== agentId ||
      !Array.isArray(result.sheets) ||
      !Array.isArray(result.defaultSheetIds)
    )
      throw new Error('Invalid reference sheet response.');
    setLibrary(result);
  }
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [base]);
  async function mutate(suffix: string, method: string, body?: object | (() => Promise<object>)) {
    if (locked || lock.current) return;
    lock.current = true;
    setBusy(true);
    onBusyChange(true);
    setError('');
    try {
      const data = typeof body === 'function' ? await body() : body;
      const result = await api<Library>(base + suffix, {
        method,
        ...(data
          ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
          : {}),
      });
      accept(result);
      if (method === 'POST')
        setSelectedId(
          result.sheets.find((sheet) => !library?.sheets.some((old) => old.id === sheet.id))?.id ??
            '',
        );
      setRemoveId('');
    } catch (cause) {
      fail(cause);
    } finally {
      lock.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }
  function upload(file?: File) {
    if (!file) return;
    if (!imageTypes.includes(file.type) || !file.size || file.size > 20 * 1024 * 1024) {
      setError('Choose a PNG, JPEG or WebP image up to 20 MiB.');
      return;
    }
    void mutate('', 'POST', async () => ({
      fileName: file.name,
      role: uploadRole,
      content: await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reader.onabort = () => reject(new Error('Could not read the image.'));
        reader.readAsDataURL(file);
      }),
    }));
  }
  async function paste() {
    const attempt = ++pasteAttempt.current;
    const current = () => attempt === pasteAttempt.current && dialog.current?.open && !lock.current;
    setError('');
    try {
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const type = imageTypes.find((candidate) => item.types.includes(candidate));
          if (!type) continue;
          const blob = await item.getType(type);
          if (current()) {
            setPasteOpen(false);
            upload(new File([blob], `pasted-reference.${type.split('/')[1]}`, { type }));
          }
          return;
        }
        if (current()) setError('No supported image found on the clipboard.');
      }
    } catch {
      if (current()) setError('Clipboard access was denied. Paste an image below instead.');
    }
    if (current()) setPasteOpen(true);
  }
  function saveDefaults(ids: string[]) {
    void mutate('/defaults', 'PUT', { defaultSheetIds: ids });
  }
  function move(offset: number) {
    if (!selected) return;
    const index = defaults.indexOf(selected.id);
    const ids = [...defaults];
    [ids[index], ids[index + offset]] = [ids[index + offset], ids[index]];
    saveDefaults(ids);
  }
  const selectedIndex = selected ? defaults.indexOf(selected.id) : -1;
  if (unsupported)
    return (
      <AgentReferencePhoto
        agentId={agentId}
        name={name}
        disabled={disabled}
        onBusyChange={onBusyChange}
      />
    );
  return (
    <div data-agent-immediate>
      <div className="operator-profile agent-profile reference-sheets-summary">
        <div className="agent-avatar-preview agent-reference-preview">
          <Preview key={cover?.contentUrl} image={cover} />
        </div>
        <div className="operator-profile-details">
          <strong>Reference sheets</strong>
          <div>
            {defaultSheets.length
              ? `Default references · ${defaultSheets.map((sheet) => roles[sheet.role]).join(' + ')}`
              : library?.legacyPortrait
                ? 'Default reference · Saved portrait'
                : library
                  ? 'No default references'
                  : error
                    ? 'Library unavailable'
                    : 'Loading…'}
          </div>
        </div>
        <button
          className="secondary"
          type="button"
          disabled={locked}
          onClick={() => dialog.current?.showModal()}
        >
          Manage sheets
        </button>
      </div>
      <dialog
        ref={dialog}
        className="reference-sheets-dialog"
        aria-label={`${name} reference sheets`}
        onCancel={(event) => {
          if (locked) event.preventDefault();
        }}
        onClose={() => {
          pasteAttempt.current += 1;
          setPasteOpen(false);
          setRemoveId('');
          setLegacyOpen(false);
        }}
      >
        <header>
          <h2>Reference sheets</h2>
          <button
            className="secondary"
            type="button"
            disabled={locked}
            onClick={() => dialog.current?.close()}
          >
            Close
          </button>
        </header>
        {error && (
          <p role="alert" className="settings-request-error">
            {error}
          </p>
        )}
        {!library && error && (
          <button type="button" className="secondary" onClick={() => void load()}>
            Retry loading
          </button>
        )}
        {library && (
          <>
            <div className="reference-sheets-toolbar">
              <label>
                New sheet role{' '}
                <select
                  value={uploadRole}
                  disabled={locked}
                  onChange={(event) => setUploadRole(event.target.value as Role)}
                >
                  {Object.entries(roles).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <button
                className="secondary"
                type="button"
                disabled={locked}
                onClick={() => fileInput.current?.click()}
              >
                Add sheet
              </button>
              <button
                className="secondary"
                type="button"
                disabled={locked}
                onClick={() => void paste()}
              >
                Paste
              </button>
              <input
                ref={fileInput}
                type="file"
                aria-label="Add reference sheet image"
                hidden
                accept={imageTypes.join(',')}
                disabled={locked}
                onChange={(event) => {
                  upload(event.target.files?.[0]);
                  event.currentTarget.value = '';
                }}
              />
            </div>
            {pasteOpen && (
              <label className="field">
                Paste reference sheet (Ctrl+V or ⌘V)
                <textarea
                  ref={pasteTarget}
                  rows={2}
                  readOnly
                  disabled={locked}
                  onPaste={(event) => {
                    event.preventDefault();
                    if (locked) return;
                    const file = Array.from(event.clipboardData.items)
                      .find((item) => imageTypes.includes(item.type))
                      ?.getAsFile();
                    if (!file) {
                      setError('No supported image found on the clipboard.');
                      return;
                    }
                    pasteAttempt.current += 1;
                    setPasteOpen(false);
                    upload(file);
                  }}
                />
              </label>
            )}
            <div className="reference-sheets-grid">
              <ul aria-label="Saved sheets">
                {library.sheets.map((sheet) => (
                  <li key={sheet.id}>
                    <button
                      className="secondary"
                      type="button"
                      aria-pressed={selected?.id === sheet.id}
                      onClick={() => {
                        setSelectedId(sheet.id);
                        setRemoveId('');
                      }}
                    >
                      <span>{sheet.fileName}</span>
                      <small>
                        {roles[sheet.role]}
                        {defaults.includes(sheet.id)
                          ? ` · Default ${defaults.indexOf(sheet.id) + 1}`
                          : ''}
                      </small>
                    </button>
                  </li>
                ))}
              </ul>
              {selected ? (
                <div className="reference-sheets-detail">
                  <div className="reference-sheet-image">
                    <Preview key={selected.contentUrl} image={selected} />
                  </div>
                  <div className="reference-sheets-toolbar">
                    <label>
                      Role{' '}
                      <select
                        value={selected.role}
                        disabled={locked}
                        onChange={(event) =>
                          void mutate(`/${encodeURIComponent(selected.id)}`, 'PATCH', {
                            role: event.target.value,
                          })
                        }
                      >
                        {Object.entries(roles).map(([id, label]) => (
                          <option key={id} value={id}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={selectedIndex >= 0}
                        disabled={locked}
                        onChange={(event) =>
                          saveDefaults(
                            event.target.checked
                              ? [...defaults, selected.id]
                              : defaults.filter((id) => id !== selected.id),
                          )
                        }
                      />{' '}
                      Use by default
                    </label>
                    {selectedIndex >= 0 && (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          disabled={locked || selectedIndex === 0}
                          onClick={() => move(-1)}
                        >
                          Move earlier
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={locked || selectedIndex === defaults.length - 1}
                          onClick={() => move(1)}
                        >
                          Move later
                        </button>
                      </>
                    )}
                    {removeId === selected.id ? (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          disabled={locked}
                          onClick={() =>
                            void mutate(`/${encodeURIComponent(selected.id)}`, 'DELETE')
                          }
                        >
                          Confirm removal
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={locked}
                          onClick={() => setRemoveId('')}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="secondary"
                        disabled={locked}
                        onClick={() => setRemoveId(selected.id)}
                      >
                        Remove sheet
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <p>No sheets yet. Add an image for Look, Colors, or Tattoos.</p>
              )}
            </div>
            {library.legacyPortrait && (
              <>
                <button
                  type="button"
                  className="secondary"
                  disabled={locked}
                  aria-expanded={legacyOpen}
                  onClick={() => setLegacyOpen(!legacyOpen)}
                >
                  Manage saved portrait
                </button>
                {legacyOpen && (
                  <AgentReferencePhoto
                    agentId={agentId}
                    name={name}
                    disabled={disabled || busy}
                    onBusyChange={(value) => {
                      setLegacyBusy(value);
                      onBusyChange(value);
                      if (!value) void load();
                    }}
                  />
                )}
              </>
            )}
          </>
        )}
        {busy && <p role="status">Saving reference sheets…</p>}
      </dialog>
    </div>
  );
}

import { useEffect, useRef, useState } from 'react';
import { api, fetchApi } from '../../app/api';
import { AgentReferencePhoto } from './AgentReferencePhoto';
import './agentReferenceSheets.css';

const roles = { look: 'Look', colors: 'Colors', tattoos: 'Tattoos' };
type Role = keyof typeof roles;
type Image = { id: string; fileName: string; contentUrl: string; mimeType: string };
type Sheet = Image & { role: Role | 'custom'; name?: string; customRole?: string | null };
const sheetName = (sheet: Sheet) => sheet.name || sheet.fileName;
const roleLabel = (sheet: Sheet) =>
  sheet.role === 'custom' ? sheet.customRole || '' : roles[sheet.role];
type Library = {
  ok: true;
  agentId: string;
  sheets: Sheet[];
  defaultSheetIds: string[];
  legacyPortrait: Image | null;
  portraitSheetId?: string | null;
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
  const [editing, setEditing] = useState(false);
  const [sheetLabel, setSheetLabel] = useState('');
  const [sheetRole, setSheetRole] = useState('');
  const [removeId, setRemoveId] = useState('');
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [legacyBusy, setLegacyBusy] = useState(false);
  const selected = library?.sheets.find((sheet) => sheet.id === selectedId) ?? library?.sheets[0];
  const defaults = library?.defaultSheetIds ?? [];
  const defaultSheets = defaults.flatMap(
    (id) => library?.sheets.find((sheet) => sheet.id === id) ?? [],
  );
  const supportsMetadata = library?.portraitSheetId !== undefined;
  const portrait = library?.sheets.find((sheet) => sheet.id === library.portraitSheetId);
  const cover = supportsMetadata
    ? (portrait ?? library?.legacyPortrait)
    : (defaultSheets[0] ?? library?.legacyPortrait);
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
      if (method === 'PATCH') setEditing(false);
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
      ...(supportsMetadata
        ? {
            role: 'custom',
            customRole: null,
            name: /^pasted-reference\./.test(file.name)
              ? 'Pasted image'
              : (file.name || 'Pasted image').slice(0, 120),
          }
        : { role: uploadRole }),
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
              ? `Default references · ${defaultSheets.map((sheet) => roleLabel(sheet) || sheetName(sheet)).join(' + ')}`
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
          setEditing(false);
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
              {!supportsMetadata && (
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
              )}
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
                        setEditing(false);
                        setRemoveId('');
                      }}
                    >
                      <span>{sheetName(sheet)}</span>
                      <small>
                        {[
                          roleLabel(sheet),
                          defaults.includes(sheet.id) && 'Default',
                          portrait?.id === sheet.id && 'Settings portrait',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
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
                    {supportsMetadata &&
                      (editing ? (
                        <div className="field">
                          <label>
                            Sheet name
                            <input
                              value={sheetLabel}
                              maxLength={120}
                              onChange={(event) => setSheetLabel(event.target.value)}
                            />
                          </label>
                          <label>
                            Role (optional)
                            <input
                              value={sheetRole}
                              maxLength={80}
                              onChange={(event) => setSheetRole(event.target.value)}
                            />
                          </label>
                          <button
                            type="button"
                            className="secondary"
                            disabled={locked || !sheetLabel.trim()}
                            onClick={async () => {
                              const roleChanged = sheetRole.trim() !== roleLabel(selected);
                              await mutate(`/${encodeURIComponent(selected.id)}`, 'PATCH', {
                                name: sheetLabel.trim(),
                                ...(roleChanged
                                  ? { role: 'custom', customRole: sheetRole.trim() || null }
                                  : {}),
                              });
                            }}
                          >
                            Save details
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={locked}
                            onClick={() => setEditing(false)}
                          >
                            Cancel edit
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="secondary"
                          disabled={locked}
                          onClick={() => {
                            setSheetLabel(sheetName(selected));
                            setSheetRole(roleLabel(selected));
                            setEditing(true);
                          }}
                        >
                          Edit details
                        </button>
                      ))}
                    {supportsMetadata && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={locked}
                        onClick={() =>
                          void mutate('/portrait', 'PUT', {
                            portraitSheetId: portrait?.id === selected.id ? null : selected.id,
                          })
                        }
                      >
                        {portrait?.id === selected.id
                          ? 'Clear Settings portrait'
                          : 'Use as Settings portrait'}
                      </button>
                    )}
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
                    {!supportsMetadata && selectedIndex >= 0 && (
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
                <p>No sheets yet. Add or paste an image.</p>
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
                  Manage legacy reference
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

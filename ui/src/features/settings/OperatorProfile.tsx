import { optimizeAvatar } from '../../app/avatar';
export { optimizeAvatar } from '../../app/avatar';
import { AgentReferencePhoto } from './AgentReferencePhoto';
import { useGeneralActions } from './GeneralDraft';
import { useEffect, useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { api } from '../../app/api';

type Profile = { name: string; avatar: string };
type Status = 'loading' | 'idle' | 'processing' | 'saving' | 'error';

function SettingSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="setting-section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function OperatorProfile({ onSaved }: { onSaved: (profile: Profile) => void }) {
  const [name, setName] = useState('');
  const [avatar, setAvatar] = useState('');
  const [baseline, setBaseline] = useState<Profile>({ name: '', avatar: '' });
  const [avatarFileName, setAvatarFileName] = useState('');
  const [status, setStatus] = useState<Status>('loading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [retry, setRetry] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const owner = useRef<object | null>(null);
  const avatarOwner = useRef<object | null>(null);
  const working = useRef(false);
  const statusRef = useRef<Status>('loading');
  const setCurrentStatus = (next: Status) => {
    statusRef.current = next;
    setStatus(next);
  };

  useEffect(() => {
    const ticket = {};
    owner.current = ticket;
    avatarOwner.current = null;
    working.current = false;
    const controller = new AbortController();
    setCurrentStatus('loading');
    setError('');
    setNotice('');
    api<{ operator: Profile }>('/api/settings/identities', { signal: controller.signal })
      .then((result) => {
        if (owner.current !== ticket) return;
        if (
          !result ||
          !result.operator ||
          typeof result.operator.name !== 'string' ||
          typeof result.operator.avatar !== 'string'
        )
          throw new Error('Invalid operator profile response.');
        setBaseline(result.operator);
        setName(result.operator.name);
        setAvatar(result.operator.avatar);
        setAvatarFileName('');
        setCurrentStatus('idle');
      })
      .catch((cause) => {
        if (owner.current !== ticket) return;
        setError(
          cause instanceof Error
            ? `Could not load operator profile: ${cause.message}`
            : 'Could not load operator profile.',
        );
        setCurrentStatus('error');
      });
    return () => {
      if (owner.current === ticket) owner.current = null;
      avatarOwner.current = null;
      working.current = false;
      controller.abort();
    };
  }, [retry]);

  const save = async () => {
    if (statusRef.current !== 'idle' || !owner.current || working.current) return false;
    const normalizedName = name.trim();
    if (!normalizedName) {
      setError('');
      setNotice('');
      return false;
    }

    const next = { name: normalizedName, avatar };
    if (next.name === baseline.name && avatar === baseline.avatar) {
      discard();
      return true;
    }
    const ticket = owner.current;
    working.current = true;
    setCurrentStatus('saving');
    setError('');
    setNotice('');
    try {
      const result = await api<{ ok: boolean; operator: Profile }>('/api/settings/identities', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'operator', id: 'default', ...next }),
      });
      if (owner.current !== ticket) return false;
      // PUT returns an acknowledged identities snapshot, not an empty ACK or
      // an echo of our request. Only accepted server values advance the baseline.
      if (
        !result ||
        result.ok !== true ||
        !result.operator ||
        typeof result.operator.name !== 'string' ||
        typeof result.operator.avatar !== 'string'
      ) {
        throw new Error('Invalid operator profile save response.');
      }
      const accepted = { name: result.operator.name, avatar: result.operator.avatar };
      setBaseline(accepted);
      setName(accepted.name);
      setAvatar(accepted.avatar);
      setAvatarFileName('');
      setNotice('Operator profile saved.');
      onSaved(accepted);
      return true;
    } catch (cause) {
      if (owner.current === ticket) {
        const message = cause instanceof Error ? cause.message : 'Request failed.';
        setError(`Could not save operator profile: ${message}`);
      }
    } finally {
      if (owner.current === ticket) {
        working.current = false;
        setCurrentStatus('idle');
      }
    }
    return false;
  };

  const chooseAvatar = async (file?: File) => {
    if (!file || statusRef.current !== 'idle' || working.current || !owner.current) return;
    const ticket = owner.current;
    const processTicket = {};
    avatarOwner.current = processTicket;
    working.current = true;
    setCurrentStatus('processing');
    setError('');
    setNotice('');
    try {
      const nextAvatar = await optimizeAvatar(file);
      if (ticket !== owner.current || avatarOwner.current !== processTicket) return;
      setAvatar(nextAvatar);
      setAvatarFileName(file.name || 'Pasted image');
      working.current = false;
      setCurrentStatus('idle');
    } catch (cause) {
      if (ticket === owner.current && avatarOwner.current === processTicket) {
        setError(cause instanceof Error ? cause.message : 'Could not process the avatar image.');
        setCurrentStatus('idle');
      }
    } finally {
      if (avatarOwner.current === processTicket) avatarOwner.current = null;
      if (ticket === owner.current && statusRef.current === 'idle') working.current = false;
    }
  };
  const pasteAvatar = (event: ClipboardEvent<HTMLDivElement>) => {
    if (status !== 'idle') return;
    const item = Array.from(event.clipboardData.items).find((clipboardItem) =>
      clipboardItem.type.startsWith('image/'),
    );
    const file = item?.getAsFile();
    if (!file) return;
    event.preventDefault();
    void chooseAvatar(file);
  };
  const removeAvatar = () => {
    if (status !== 'idle' || working.current) return;
    setAvatar('');
    setAvatarFileName('');
    setError('');
    setNotice('');
    if (fileInput.current) fileInput.current.value = '';
  };
  const discard = () => {
    setName(baseline.name);
    setAvatar(baseline.avatar);
    setAvatarFileName('');
    setError('');
    setNotice('');
    if (fileInput.current) fileInput.current.value = '';
  };
  const invalidName =
    status === 'idle' && (name !== baseline.name || avatar !== baseline.avatar) && !name.trim();
  const actions = useGeneralActions(
    {
      dirty:
        status !== 'loading' &&
        status !== 'error' &&
        (name !== baseline.name || avatar !== baseline.avatar),
      busy: status === 'saving' || status === 'processing',
      save,
      discard,
    },
    invalidName,
  );

  return (
    <SettingSection title="Operator profile">
      <div className="operator-profile">
        <div className="agent-avatar-preview">
          {avatar ? <img src={avatar} alt="" /> : (name.trim()[0] || '?').toUpperCase()}
        </div>
        <div className="operator-profile-details">
          <div className="avatar-file-control" onPaste={pasteAvatar}>
            <label className="avatar-file-name">
              Paste or choose image
              <input
                value={avatarFileName}
                placeholder="Paste an image or choose a file"
                disabled={status !== 'idle'}
                readOnly
                aria-label="Avatar image"
              />
            </label>
            <button
              className="secondary"
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => fileInput.current?.click()}
              disabled={status !== 'idle'}
            >
              Change
            </button>
            <input
              ref={fileInput}
              className="avatar-file-input"
              type="file"
              accept="image/*"
              disabled={status !== 'idle'}
              onChange={(event) => {
                void chooseAvatar(event.target.files?.[0]);
                event.currentTarget.value = '';
              }}
            />
          </div>
          {avatar && (
            <button
              className="avatar-remove"
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={removeAvatar}
              disabled={status !== 'idle'}
            >
              Remove image
            </button>
          )}
        </div>
      </div>
      <AgentReferencePhoto name={name || 'Operator'} disabled={status !== 'idle'} />
      <div className="operator-profile-actions">
        <Field label="Displayed name">
          <input
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setError('');
              setNotice('');
            }}
            placeholder="Your name"
            disabled={status !== 'idle'}
          />
        </Field>
      </div>
      {status === 'error' && (
        <button type="button" className="secondary" onClick={() => setRetry((value) => value + 1)}>
          Retry operator profile
        </button>
      )}
      {invalidName && <p role="alert">Your displayed name cannot be empty.</p>}
      {actions}
      {status === 'loading' && <p role="status">Loading operator profile…</p>}
      {status === 'processing' && <p role="status">Processing operator avatar…</p>}
      {status === 'saving' && <p role="status">Saving operator profile…</p>}
      {error && (
        <p className="settings-request-error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </SettingSection>
  );
}

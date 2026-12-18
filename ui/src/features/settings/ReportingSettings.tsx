import { useEffect, useState } from 'react';
import { api } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { AccessibleModal } from '../../app/AccessibleModal';
import { useUnsavedChanges } from '../../app/UnsavedChanges';
import { Field, SettingSection } from './SettingsPrimitives';
import './reportingSettings.css';

export const reportingSections = ['Listener', 'Accounts', 'Views'] as const;
export type ReportingSection = (typeof reportingSections)[number];
type Listener = {
  enabled: boolean;
  listenAddress: string;
  port: number;
  allowedNetworks: string[];
  certFile: string | null;
  keyFile: string | null;
};
type Settings = {
  mode: 'managed' | 'external';
  listener: Listener | null;
  restartRequired: boolean;
  roles: { username: string; login: boolean }[];
  viewSchema?: string;
  views: string[];
};
const path = '/api/settings/sql-reporting';
async function request<T>(method: 'GET' | 'PUT' | 'POST', body?: unknown) {
  const result = await api<({ ok: true } & T) | { ok: false; error: string }>(
    path + (method === 'POST' ? '/accounts' : ''),
    {
      method,
      cache: 'no-store',
      ...(body
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    },
  );
  if (!result.ok) throw new Error(result.error);
  return result;
}
function message(error: unknown) {
  return error instanceof Error ? error.message : 'Reporting request failed.';
}
export function ReportingSettings({ section }: { section: ReportingSection }) {
  const [data, setData] = useState<Settings>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    request<Settings>('GET').then(
      (value) => {
        if (active) setData(value);
      },
      (cause) => {
        if (active) setError(message(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [retry]);
  if (!data)
    return (
      <SettingSection title="SQL reporting">
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button
              className="secondary"
              onClick={() => {
                setError('');
                setRetry((n) => n + 1);
              }}
            >
              Retry
            </button>
          </>
        ) : (
          <p>Loading reporting settings…</p>
        )}
      </SettingSection>
    );
  if (section === 'Views')
    return (
      <SettingSection title="Reporting views">
        <p>
          Read-only PostgreSQL schema: <code>{data.viewSchema || 'reporting'}</code>
        </p>
        {data.views.length ? (
          <ul className="sql-views">
            {data.views.map((view) => (
              <li key={view}>
                <code>{view}</code>
              </li>
            ))}
          </ul>
        ) : (
          <p>No views published.</p>
        )}
      </SettingSection>
    );
  const managed = data.mode === 'managed';
  if (section === 'Accounts') return <Accounts managed={managed} initial={data.roles} />;
  return (
    <SettingSection title="SQL reporting">
      {!managed ? (
        <p>Your database administrator manages the external PostgreSQL listener.</p>
      ) : data.listener ? (
        <ListenerEditor initial={data.listener} restartRequired={data.restartRequired} />
      ) : (
        <p role="alert">Listener configuration unavailable.</p>
      )}
    </SettingSection>
  );
}
function draftOf(listener: Listener) {
  return { ...listener, allowedNetworks: listener.allowedNetworks.join('\n') };
}
function ListenerEditor({
  initial,
  restartRequired,
}: {
  initial: Listener;
  restartRequired: boolean;
}) {
  const [saved, setSaved] = useState(() => draftOf(initial));
  const [draft, setDraft] = useState(saved);
  const [restart, setRestart] = useState(restartRequired);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const body = {
    ...draft,
    certFile: draft.certFile?.trim() || null,
    keyFile: draft.keyFile?.trim() || null,
    listenAddress: draft.listenAddress.trim(),
    allowedNetworks: draft.allowedNetworks
      .split(/[\n,]/)
      .map((n) => n.trim())
      .filter(Boolean),
  };
  const dirty = JSON.stringify(saved) !== JSON.stringify(draftOf(body));
  function edit(change: Partial<typeof draft>) {
    setDraft({ ...draft, ...change });
    setError('');
    setNotice('');
  }
  async function save() {
    if (body.enabled && (!body.listenAddress || !body.allowedNetworks.length)) {
      setError('Enter a listen IP and at least one allowed network.');
      return false;
    }
    if (body.enabled && Boolean(body.certFile) !== Boolean(body.keyFile)) {
      setError('Enter both TLS paths or leave both blank.');
      return false;
    }
    setBusy(true);
    setError('');
    try {
      const result = await request<{ restartRequired: boolean }>('PUT', body);
      const next = draftOf(body);
      setSaved(next);
      setDraft(next);
      setRestart(result.restartRequired);
      setNotice('Listener saved.');
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  }
  useUnsavedChanges({ dirty, busy, save, discard: () => setDraft(saved) });
  return (
    <form
      className="sql-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !busy) void save();
      }}
    >
      <label>
        <input
          type="checkbox"
          disabled={busy}
          checked={draft.enabled}
          onChange={(e) => edit({ enabled: e.target.checked })}
        />{' '}
        Enable PostgreSQL network access
      </label>
      {draft.enabled && (
        <>
          <p>Embedded PostgreSQL · Port {draft.port}</p>
          <Field label="Listen address (one IP)">
            <input
              disabled={busy}
              value={draft.listenAddress}
              onChange={(e) => edit({ listenAddress: e.target.value })}
            />
          </Field>
          <Field label="Allowed networks (one CIDR per line)">
            <textarea
              rows={3}
              disabled={busy}
              placeholder="192.0.2.0/24"
              value={draft.allowedNetworks}
              onChange={(e) => edit({ allowedNetworks: e.target.value })}
            />
          </Field>
          <p>
            TLS is optional. Enter both paths to require TLS or leave both blank for unencrypted
            connections.
          </p>
          {(['certFile', 'keyFile'] as const).map((key) => (
            <Field
              key={key}
              label={`TLS ${key === 'certFile' ? 'certificate' : 'private key'} (absolute server path)`}
            >
              <input
                disabled={busy}
                value={draft[key] ?? ''}
                onChange={(e) => edit({ [key]: e.target.value || null })}
              />
            </Field>
          ))}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {(notice || restart) && (
        <p role="status">
          {notice} {restart && 'Restart managed PostgreSQL to apply listener changes.'}
        </p>
      )}
      <div>
        <button className="primary" disabled={busy || !dirty}>
          {busy ? 'Saving…' : 'Save listener'}
        </button>
      </div>
    </form>
  );
}
function Accounts({ managed, initial }: { managed: boolean; initial: Settings['roles'] }) {
  const confirm = useConfirm();
  const [roles, setRoles] = useState(initial);
  const [name, setName] = useState('');
  const [pending, setPending] = useState('');
  const busy = Boolean(pending);
  const [error, setError] = useState('');
  const [secret, setSecret] = useState<{ username: string; password: string }>();
  async function change(action: 'create' | 'rotate' | 'revoke', username?: string) {
    if (!managed || busy) return false;
    if (action === 'create' && !/^[a-z][a-z0-9_]{0,48}$/.test(name)) {
      setError('Use 1–49 lowercase letters, digits or underscores, starting with a letter.');
      return false;
    }
    if (
      action !== 'create' &&
      !(await confirm({
        title: action === 'rotate' ? 'Rotate password?' : 'Revoke access?',
        message: `${username}: ${action === 'rotate' ? 'Login will be enabled and clients must switch to the new password.' : 'Clients will lose access.'}`,
        confirmLabel: action === 'rotate' ? 'Rotate password' : 'Revoke access',
        tone: 'danger',
      }))
    )
      return false;
    setPending(action + (username ?? ''));
    setError('');
    try {
      const result = await request<{ username: string; password?: string }>('POST', {
        action,
        name: username?.replace(/^burrow_report_/, '') ?? name,
      });
      if (action === 'create') setName('');
      if (result.password) setSecret({ username: result.username, password: result.password });
      const updated = await request<Settings>('GET').catch(() => null);
      if (!updated) {
        setError('Account changed. Reopen Accounts to refresh the list.');
        return false;
      }
      setRoles(updated.roles);
    } catch (e) {
      setError(message(e));
    } finally {
      setPending('');
    }
    return false;
  }
  useUnsavedChanges({
    dirty: !!name,
    busy,
    save: () => change('create'),
    discard: () => setName(''),
  });
  return (
    <SettingSection title="Reporting accounts">
      {managed ? (
        <form
          className="sql-form"
          onSubmit={(e) => {
            e.preventDefault();
            void change('create');
          }}
        >
          <Field label="Account name">
            <input
              disabled={busy}
              placeholder="grafana"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <div>
            <button className="primary" disabled={busy || !name}>
              {pending === 'create' ? 'Creating…' : 'Create account'}
            </button>
          </div>
        </form>
      ) : (
        <p>Your database administrator manages external PostgreSQL accounts.</p>
      )}
      {error && <p role="alert">{error}</p>}
      {!roles.length ? (
        <p>No reporting accounts listed.</p>
      ) : (
        roles.map((role) => (
          <article className="sql-account" key={role.username}>
            <code>{role.username}</code>
            <span>{role.login ? 'Active' : 'Login disabled'}</span>
            {managed && (
              <div className="sql-actions">
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => change('rotate', role.username)}
                >
                  {pending === 'rotate' + role.username ? 'Rotating…' : 'Rotate'}
                </button>
                <button
                  className="secondary"
                  disabled={busy}
                  onClick={() => change('revoke', role.username)}
                >
                  {pending === 'revoke' + role.username ? 'Revoking…' : 'Revoke'}
                </button>
              </div>
            )}
          </article>
        ))
      )}
      {secret && <PasswordDialog {...secret} close={() => setSecret(undefined)} />}
    </SettingSection>
  );
}
function PasswordDialog({
  username,
  password,
  close,
}: {
  username: string;
  password: string;
  close: () => void;
}) {
  const [notice, setNotice] = useState('');
  return (
    <AccessibleModal
      className="confirm-dialog sql-password"
      role="dialog"
      aria-label="Reporting password"
      onClose={close}
    >
      <h2>Save this password now</h2>
      <p>{username} · This password won’t be shown again.</p>
      <Field label="Password">
        <input readOnly autoComplete="off" value={password} onFocus={(e) => e.target.select()} />
      </Field>
      <div className="confirm-dialog-actions">
        <button
          className="secondary"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(password);
              setNotice('Copied.');
            } catch {
              setNotice('Select the password and copy it manually.');
            }
          }}
        >
          Copy password
        </button>
        <button className="primary" onClick={close}>
          Done
        </button>
      </div>
      <span role="status">{notice}</span>
    </AccessibleModal>
  );
}

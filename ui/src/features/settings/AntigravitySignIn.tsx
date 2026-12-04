import { useEffect, useId, useRef, useState } from 'react';
import { AccessibleModal } from '../../app/AccessibleModal';
import { api } from '../../app/api';
import { Field } from './SettingsPrimitives';

const path = '/api/settings/model-connections/antigravity-oauth';
const progress = {
  not_configured: 'Not signed in',
  signed_in: 'Signed in with Google',
  cli_unavailable: 'Antigravity CLI unavailable on this runtime',
};
type Status = keyof typeof progress;
type Attempt = { id: string; authorizationUrl: string };

function requestPath(suffix: string, targetId: string) {
  return `${path}${suffix ? `/${suffix}` : ''}${targetId ? `?${new URLSearchParams({ targetId })}` : ''}`;
}

function post<T>(suffix: string, targetId: string, body?: object) {
  return api<T>(requestPath(suffix, targetId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function cancel(id: string, targetId: string) {
  try {
    const result = await post<{ ok: true } | undefined>(
      `${encodeURIComponent(id)}/cancel`,
      targetId,
    );
    if (result !== undefined && result?.ok !== true) throw new Error();
  } catch (caught) {
    const failure = caught as { status?: number; code?: string } | null;
    // If the CLI already ended, there is no login left to cancel.
    if (failure?.status !== 404 || failure.code !== 'antigravity_oauth_login_not_found')
      throw caught;
  }
}

type Host = { id: string; name: string };

export function AntigravitySignIn({ onClose }: { onClose: () => void }) {
  const [hosts, setHosts] = useState<Host[]>();
  const [hostsUnavailable, setHostsUnavailable] = useState(false);
  const [hostsRetry, setHostsRetry] = useState(0);
  const [targetId, setTargetId] = useState('');
  const titleId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const statusText = useRef<HTMLParagraphElement>(null);
  const active = useRef<{ id?: string } | null>(null);
  const [status, setStatus] = useState<Status | 'loading' | 'unavailable'>('loading');
  const [retry, setRetry] = useState(0);
  const [attempt, setAttempt] = useState<Attempt>();
  const [pending, setPending] = useState<'starting' | 'submitting' | 'cancelling'>();
  const [code, setCode] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<{ ok: boolean; hosts: Host[] }>(`${path}/hosts`, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result?.ok || !Array.isArray(result.hosts)) throw new Error();
        setHosts(result.hosts);
      })
      .catch(() => {
        if (!controller.signal.aborted) setHostsUnavailable(true);
      });
    return () => controller.abort();
  }, [hostsRetry]);

  useEffect(() => {
    const controller = new AbortController();
    api<{ ok: boolean; status: Status }>(requestPath('', targetId), { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result?.ok || !Object.hasOwn(progress, result.status)) throw new Error();
        setStatus(result.status);
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('unavailable');
      });
    return () => controller.abort();
  }, [retry, targetId]);

  useEffect(
    () => () => {
      const id = active.current?.id;
      active.current = null;
      if (id) void cancel(id, targetId).catch(() => {});
    },
    [targetId],
  );

  async function start() {
    if (active.current) return;
    const token: { id?: string } = {};
    active.current = token;
    setError('');
    setPending('starting');
    closeButton.current?.focus();
    try {
      const result = await post<Attempt & { ok: boolean; status: string }>('start', targetId);
      if (!result?.ok || typeof result.id !== 'string' || !result.id) throw new Error();
      token.id = result.id;
      // A start can complete after the dialog closes. Cancel that CLI session as well.
      if (active.current !== token) {
        await cancel(result.id, targetId);
        return;
      }
      const url = new URL(result.authorizationUrl);
      if (result.status !== 'awaiting_code' || url.protocol !== 'https:') throw new Error();
      setAttempt({ id: result.id, authorizationUrl: url.href });
    } catch {
      if (active.current === token)
        setError('Could not start Google sign-in. Close this dialog and try again.');
    } finally {
      if (active.current === token) setPending(undefined);
    }
  }

  function finish() {
    active.current = null;
    setAttempt(undefined);
    setCode('');
    setError('');
    setPending(undefined);
  }

  async function close() {
    if (pending === 'submitting' || pending === 'cancelling') return;
    const token = active.current;
    if (!token?.id) {
      finish();
      onClose();
      return;
    }
    setCode('');
    setPending('cancelling');
    setError('');
    try {
      await cancel(token.id, targetId);
      if (active.current === token) {
        finish();
        onClose();
      }
    } catch {
      if (active.current === token) {
        setError('Could not cancel Google sign-in. Try cancelling again.');
        setPending(undefined);
      }
    }
  }

  async function submit() {
    const token = active.current;
    if (pending || !attempt || !token || !code.trim()) return;
    const submitted = code.trim();
    setCode('');
    setPending('submitting');
    setError('');
    try {
      const result = await post<{ ok: boolean; status?: string }>(
        `${encodeURIComponent(attempt.id)}/submit-code`,
        targetId,
        { code: submitted },
      );
      if (!result?.ok || result.status !== 'signed_in') throw new Error();
      if (active.current !== token) return;
      setStatus('signed_in');
      finish();
      requestAnimationFrame(() => statusText.current?.focus());
    } catch {
      // The CLI or API diagnostic may contain OAuth material. Never echo it here.
      if (active.current === token) {
        setError('Could not confirm sign-in. Check the code or start again.');
        setPending(undefined);
      }
    }
  }

  const loginInProgress = Boolean(pending || attempt || error);
  const closeDisabled = pending === 'submitting' || pending === 'cancelling';
  return (
    <AccessibleModal
      className="oauth-modal"
      role="dialog"
      aria-labelledby={titleId}
      onClose={() => void close()}
    >
      <div className="oauth-modal-header">
        <h2 id={titleId}>Antigravity OAuth</h2>
        <button
          ref={closeButton}
          className="modal-close"
          type="button"
          aria-label="Close Google sign-in"
          onClick={() => void close()}
          disabled={closeDisabled}
        >
          ×
        </button>
      </div>
      <Field label="Antigravity execution host">
        <select
          value={targetId}
          disabled={!hosts?.length || loginInProgress}
          onChange={(event) => {
            setStatus('loading');
            setTargetId(event.target.value);
          }}
        >
          <option value="">Burrow runtime</option>
          {hosts?.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </Field>
      {hostsUnavailable && (
        <div className="claude-login-actions">
          <span role="status">Could not load remote execution hosts.</span>
          <button
            className="secondary"
            type="button"
            onClick={() => {
              setHostsUnavailable(false);
              setHostsRetry((n) => n + 1);
            }}
          >
            Retry hosts
          </button>
        </div>
      )}
      {!attempt && (
        <p ref={statusText} tabIndex={-1} className="settings-description" role="status">
          {pending === 'starting'
            ? 'Starting Google sign-in…'
            : status === 'loading'
              ? 'Checking Google sign-in…'
              : status === 'unavailable'
                ? 'Could not check Google sign-in.'
                : status === 'cli_unavailable' && targetId
                  ? 'Antigravity CLI or Node Goblin transport unavailable on this host'
                  : progress[status]}
        </p>
      )}
      {status === 'unavailable' && (
        <div className="claude-login-actions">
          <button
            className="secondary"
            type="button"
            onClick={() => {
              setStatus('loading');
              setRetry((n) => n + 1);
            }}
          >
            Retry sign-in status
          </button>
        </div>
      )}
      {status === 'not_configured' && !loginInProgress && (
        <div className="claude-login-actions">
          <button className="secondary" type="button" onClick={() => void start()}>
            Sign in with Google
          </button>
        </div>
      )}
      {attempt && (
        <>
          <p className="oauth-helper">
            Open Google sign-in in a new tab, then paste the authorization code here.
          </p>
          <div className="claude-login-url claude-login-actions">
            <a
              className="secondary"
              href={attempt.authorizationUrl}
              target="_blank"
              rel="noreferrer"
            >
              Open Google sign-in
            </a>
          </div>
          <div className="claude-code-entry antigravity-code-entry">
            <Field label="Authorization code">
              <textarea
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="off"
                disabled={!!pending}
                rows={3}
              />
            </Field>
            <div className="claude-login-actions">
              <button
                className="primary"
                type="button"
                onClick={() => void submit()}
                disabled={!code.trim() || !!pending}
              >
                {pending === 'submitting' ? 'Confirming…' : 'Submit code'}
              </button>
              <button
                className="secondary"
                type="button"
                onClick={() => void close()}
                disabled={closeDisabled}
              >
                {pending === 'cancelling' ? 'Cancelling…' : 'Cancel'}
              </button>
            </div>
          </div>
        </>
      )}
      {error && (
        <p className="settings-request-error" role="alert">
          {error}
        </p>
      )}
    </AccessibleModal>
  );
}

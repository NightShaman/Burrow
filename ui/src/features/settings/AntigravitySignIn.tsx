import { useEffect, useId, useRef, useState } from 'react';
import { AccessibleModal } from '../../app/AccessibleModal';
import { api } from '../../app/api';
import { clientBudgets } from '../../app/clientBudgets';
import { useConfirm } from '../../app/ConfirmDialog';
import { Field } from './SettingsPrimitives';

const path = '/api/settings/model-connections/antigravity-oauth';
const progress = {
  not_configured: 'Not signed in',
  signed_in: 'Signed in with Google',
  cli_unavailable: 'Antigravity CLI unavailable on this runtime',
};
type Status = keyof typeof progress;
type Attempt = { id: string; authorizationUrl: string };
const attemptNotFound = 'antigravity_oauth_login_not_found';
// Core allows 120s for CLI installation and 15s for the challenge, plus response time.
const startDeadlineMs = 150_000;

function post<T>(suffix: string, body?: object) {
  return api<T>(`${path}/${suffix}`, {
    method: 'POST',
    ...(body
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
}

async function cancel(id: string) {
  try {
    const result = await post<{ ok: true } | undefined>(`${encodeURIComponent(id)}/cancel`);
    if (result !== undefined && result?.ok !== true) throw new Error();
  } catch (caught) {
    const failure = caught as { status?: number; code?: string } | null;
    // If the CLI already ended, there is no login left to cancel.
    if (failure?.status !== 404 || failure.code !== attemptNotFound) throw caught;
  }
}

export function AntigravitySignIn({ onClose }: { onClose: () => void }) {
  const confirm = useConfirm();
  const titleId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const restartButton = useRef<HTMLButtonElement>(null);
  const statusText = useRef<HTMLParagraphElement>(null);
  const active = useRef<{ id?: string; startRequest?: AbortController } | null>(null);
  const [status, setStatus] = useState<Status | 'loading' | 'unavailable'>('loading');
  const [retry, setRetry] = useState(0);
  const [restart, setRestart] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [pending, setPending] = useState<'starting' | 'submitting' | 'cancelling' | 'removing'>();
  const [code, setCode] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    api<{ ok: boolean; status: Status }>(path, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result?.ok || !Object.hasOwn(progress, result.status)) throw new Error();
        setStatus(result.status);
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('unavailable');
      });
    return () => controller.abort();
  }, [retry]);

  useEffect(
    () => () => {
      const token = active.current;
      active.current = null;
      token?.startRequest?.abort();
      const id = token?.id;
      if (id) void cancel(id).catch(() => {});
    },
    [],
  );

  useEffect(() => {
    if (restart && !pending) restartButton.current?.focus();
  }, [restart, pending]);

  async function start() {
    if (pending || (!restart && active.current)) return;
    const previousId = active.current?.id;
    const controller = new AbortController();
    const token: NonNullable<typeof active.current> = { startRequest: controller };
    let unclearedId = previousId;
    active.current = token;
    setError('');
    setCode('');
    setPending('starting');
    closeButton.current?.focus();
    try {
      // Only release a known old attempt. If the initial response was lost, calling
      // start again can recover the challenge without an attempt ID.
      if (previousId) {
        await cancel(previousId)
          .then(() => {
            unclearedId = undefined;
          })
          .catch(() => {});
      }
      if (active.current !== token) return;
      const result = await api<Attempt & { ok: boolean; status: string }>(
        `${path}/start`,
        { method: 'POST', signal: controller.signal },
        { deadlineMs: Math.max(startDeadlineMs, clientBudgets.requestDeadlineMs) },
      );
      // A reopened dialog may own this same challenge. Never cancel a stale response.
      if (active.current !== token) return;
      if (!result?.ok || typeof result.id !== 'string' || !result.id) throw new Error();
      token.id = result.id;
      // If cancellation failed, start may return the old challenge. Do not re-offer it.
      if (result.id === previousId) throw new Error();
      const url = new URL(result.authorizationUrl);
      if (result.status !== 'awaiting_code' || url.protocol !== 'https:') throw new Error();
      setAttempt({ id: result.id, authorizationUrl: url.href });
      setRestart(false);
    } catch {
      if (active.current === token) {
        token.id ??= unclearedId;
        setRestart(true);
        setError('Could not start Google sign-in. Try again.');
      }
    } finally {
      token.startRequest = undefined;
      if (active.current === token) setPending(undefined);
    }
  }

  function finish() {
    const token = active.current;
    active.current = null;
    token?.startRequest?.abort();
    setRestart(false);
    setAttempt(undefined);
    setCode('');
    setError('');
    setPending(undefined);
  }

  async function close() {
    if (closeDisabled) return;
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
      await cancel(token.id);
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
    if (pending || !attempt || token?.id !== attempt.id || !code.trim()) return;
    const submitted = code.trim();
    setCode('');
    setPending('submitting');
    setError('');
    try {
      const result = await post<{ ok: boolean; status?: string }>(
        `${encodeURIComponent(attempt.id)}/submit-code`,
        { code: submitted },
      );
      if (!result?.ok || result.status !== 'signed_in') throw new Error();
      if (active.current !== token) return;
      setStatus('signed_in');
      finish();
      requestAnimationFrame(() => statusText.current?.focus());
    } catch (caught) {
      if (active.current !== token) return;
      // A submission can consume the attempt even when the response never reaches us.
      // Never offer the same challenge or echo server diagnostics (they may contain OAuth material).
      const failure = (caught as { code?: string } | null)?.code;
      const rejected = failure === 'antigravity_oauth_code_rejected';
      const ended = failure === attemptNotFound || failure === 'antigravity_oauth_login_expired';
      if (rejected || ended) active.current = null;
      setAttempt(undefined);
      setRestart(true);
      setError(
        rejected
          ? 'This sign-in attempt was rejected. Start again to get a new code.'
          : ended
            ? 'This sign-in attempt has ended. Start again to get a new code.'
            : 'Could not confirm Google sign-in. Start again to get a new code.',
      );
      setPending(undefined);
    }
  }

  function checkStatus() {
    setStatus('loading');
    setRetry((n) => n + 1);
  }

  async function remove() {
    if (pending || active.current || status !== 'signed_in') return;
    if (
      !(await confirm({
        title: 'Remove Antigravity connection?',
        message: 'This removes the Google sign-in saved in Burrow.',
        confirmLabel: 'Remove connection',
        tone: 'danger',
      }))
    )
      return;
    setPending('removing');
    setError('');
    requestAnimationFrame(() => statusText.current?.focus());
    try {
      const result = await api<{ ok: true } | undefined>(path, { method: 'DELETE' });
      if (result !== undefined && result?.ok !== true) throw new Error();
      checkStatus();
    } catch {
      setError('Could not remove the Antigravity connection. Try again.');
    } finally {
      setPending(undefined);
    }
  }

  const closeDisabled =
    pending === 'submitting' || pending === 'cancelling' || pending === 'removing';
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
      {!attempt && (!restart || pending === 'starting') && (
        <p ref={statusText} tabIndex={-1} className="settings-description" role="status">
          {pending === 'starting'
            ? 'Starting Google sign-in…'
            : status === 'loading'
              ? 'Checking Google sign-in…'
              : status === 'unavailable'
                ? 'Could not check Google sign-in.'
                : progress[status]}
        </p>
      )}
      {status === 'unavailable' && (
        <div className="claude-login-actions">
          <button
            className="secondary"
            type="button"
            onClick={() => {
              closeButton.current?.focus();
              checkStatus();
            }}
          >
            Retry sign-in status
          </button>
        </div>
      )}
      {(status === 'not_configured' || status === 'signed_in') && !restart && !active.current && (
        <div className="claude-login-actions">
          <button
            className="secondary"
            type="button"
            onClick={() => void start()}
            disabled={!!pending}
          >
            {status === 'signed_in' ? 'Reconnect' : 'Sign in with Google'}
          </button>
          {status === 'signed_in' && (
            <button
              className="secondary"
              type="button"
              onClick={() => void remove()}
              disabled={!!pending}
            >
              {pending === 'removing' ? 'Removing…' : 'Remove connection'}
            </button>
          )}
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
      {restart && pending !== 'starting' && (
        <div className="claude-login-actions">
          <button
            ref={restartButton}
            className="primary"
            type="button"
            onClick={() => void start()}
            disabled={!!pending}
          >
            Start again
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
      )}
    </AccessibleModal>
  );
}

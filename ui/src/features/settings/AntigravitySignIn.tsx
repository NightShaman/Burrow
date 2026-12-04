import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';
import { clientBudgets } from '../../app/clientBudgets';
import { useConfirm } from '../../app/ConfirmDialog';
import { ModelConnectionOAuthDialog } from './ModelConnectionOAuthDialog';

const path = '/api/settings/model-connections/antigravity-oauth';
const progress = {
  not_configured: 'Not signed in',
  signed_in: 'Signed in with Google',
  cli_unavailable: 'Antigravity CLI unavailable on this runtime',
};
type Status = keyof typeof progress;
type Attempt = { id: string; authorizationUrl: string };
const attemptNotFound = 'antigravity_oauth_login_not_found';
// These are Core's public reason codes. Never display unclassified response text or CLI output.
const failureMessages: Readonly<Record<string, string>> = {
  antigravity_oauth_code_invalid:
    'That authorization code is not valid. Check what you pasted and try again.',
  antigravity_oauth_code_rejected:
    'This sign-in attempt was rejected. Start again to get a new code.',
  antigravity_oauth_login_expired: 'This sign-in attempt expired. Start again to get a new code.',
  [attemptNotFound]: 'This sign-in attempt has ended. Start again to get a new code.',
  antigravity_oauth_code_already_submitted:
    'A code was already submitted for this attempt. Check the connection status before trying again.',
  antigravity_oauth_credential_unreadable:
    'The Antigravity CLI finished, but Burrow could not read its saved Google credential. Start again to get a new code.',
  antigravity_oauth_status_write_failed:
    'Burrow could not save the Antigravity connection change. Check the runtime and try again.',
  antigravity_oauth_login_in_progress:
    'Another Antigravity sign-in or connection change is still in progress. Wait a moment and try again.',
  antigravity_oauth_login_committing:
    'Burrow is still saving this sign-in. Wait a moment before cancelling.',
  antigravity_oauth_cancelled: 'Google sign-in was cancelled. Start again to get a new code.',
  antigravity_oauth_cli_failed:
    'The Antigravity CLI stopped during Google sign-in. Start again to get a new code.',
  antigravity_oauth_challenge_timeout:
    'The Antigravity CLI did not provide a sign-in URL in time. Try again.',
  antigravity_oauth_challenge_unavailable:
    'The Antigravity CLI did not provide a sign-in URL. Try again.',
  antigravity_executable_unavailable: 'The Antigravity CLI is unavailable on this runtime.',
  antigravity_platform_unsupported: 'The Antigravity CLI is not supported on this runtime.',
};
const failureCode = (caught: unknown) => (caught as { code?: string } | null)?.code;
function failureMessage(caught: unknown, fallback: string) {
  const code = failureCode(caught);
  return code && Object.hasOwn(failureMessages, code) ? failureMessages[code] : fallback;
}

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
  const closeButton = useRef<HTMLButtonElement>(null);
  const restartButton = useRef<HTMLButtonElement>(null);
  const statusText = useRef<HTMLDivElement>(null);
  const active = useRef<{ id?: string; startRequest?: AbortController } | null>(null);
  const [status, setStatus] = useState<Status | 'loading' | 'unavailable'>('loading');
  const [retry, setRetry] = useState(0);
  const [restart, setRestart] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [pending, setPending] = useState<'starting' | 'submitting' | 'cancelling' | 'removing'>();
  const codeInput = useRef<HTMLTextAreaElement>(null);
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
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setStatus('unavailable');
        setError(failureMessage(caught, ''));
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
    } catch (caught) {
      if (active.current === token) {
        token.id ??= unclearedId;
        setRestart(true);
        setError(failureMessage(caught, 'Could not start Google sign-in. Try again.'));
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
    } catch (caught) {
      if (active.current === token) {
        setError(failureMessage(caught, 'Could not cancel Google sign-in. Try cancelling again.'));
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
      const failure = failureCode(caught);
      setError(
        failureMessage(caught, 'Could not confirm Google sign-in. Start again to get a new code.'),
      );
      // Core rejects malformed input before sending it to the CLI. All other failures
      // may have consumed the challenge, even when the response was lost.
      if (failure !== 'antigravity_oauth_code_invalid') {
        if (
          failure === 'antigravity_oauth_code_rejected' ||
          failure === 'antigravity_oauth_credential_unreadable' ||
          failure === attemptNotFound ||
          failure === 'antigravity_oauth_login_expired'
        ) {
          active.current = null;
        }
        setAttempt(undefined);
        setRestart(true);
      } else {
        requestAnimationFrame(() => codeInput.current?.focus());
      }
      setPending(undefined);
    }
  }

  function checkStatus() {
    setError('');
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
    } catch (caught) {
      setError(failureMessage(caught, 'Could not remove the Antigravity connection. Try again.'));
    } finally {
      setPending(undefined);
    }
  }

  const closeDisabled =
    pending === 'submitting' || pending === 'cancelling' || pending === 'removing';
  const ready = (status === 'not_configured' || status === 'signed_in') && !active.current;
  const retrying = restart && pending !== 'starting';
  const statusLabel =
    pending === 'starting'
      ? 'Starting Google sign-in…'
      : pending === 'submitting'
        ? 'Confirming your sign-in…'
        : attempt
          ? 'Waiting for authorization code'
          : retrying
            ? undefined
            : status === 'loading'
              ? 'Checking Google sign-in…'
              : status === 'unavailable'
                ? 'Could not check Google sign-in.'
                : progress[status];

  return (
    <ModelConnectionOAuthDialog
      title="Antigravity OAuth"
      helper="Use Google OAuth for the Antigravity connection."
      onClose={() => void close()}
      closeRef={closeButton}
      closeDisabled={closeDisabled}
      statusRef={statusText}
      status={
        statusLabel
          ? { label: statusLabel, failed: status === 'unavailable' || status === 'cli_unavailable' }
          : undefined
      }
      actions={[
        ...(status === 'unavailable'
          ? [
              {
                label: 'Retry sign-in status',
                run: () => {
                  closeButton.current?.focus();
                  checkStatus();
                },
              },
            ]
          : []),
        ...(ready || retrying || pending === 'starting'
          ? [
              {
                label:
                  pending === 'starting'
                    ? 'Starting…'
                    : retrying
                      ? 'Start again'
                      : status === 'signed_in'
                        ? 'Reconnect'
                        : 'Sign in with Google',
                ref: restartButton,
                run: () => void start(),
                disabled: !!pending,
              },
            ]
          : []),
        ...(ready && !restart && status === 'signed_in'
          ? [
              {
                label: pending === 'removing' ? 'Removing…' : 'Remove connection',
                run: () => void remove(),
                disabled: !!pending,
              },
            ]
          : []),
        ...(attempt || retrying
          ? [
              {
                label: pending === 'cancelling' ? 'Cancelling…' : 'Cancel login',
                run: () => void close(),
                disabled: closeDisabled,
              },
            ]
          : []),
      ]}
      loginUrl={
        attempt ? { value: attempt.authorizationUrl, label: 'Google authorization URL' } : undefined
      }
      callback={
        attempt
          ? {
              label: 'Authorization code',
              placeholder: 'Paste the Google authorization code here',
              value: code,
              onChange: setCode,
              disabled: !!pending,
              inputRef: codeInput,
              submit: {
                label: pending === 'submitting' ? 'Submitting…' : 'Submit code',
                run: () => void submit(),
                disabled: !code.trim() || !!pending,
              },
            }
          : undefined
      }
      error={error}
    />
  );
}

import { AccessibleModal } from '../../app/AccessibleModal';
import { useEffect, useId, useRef, useState, type Ref } from 'react';
import type { ClaudeCodeLogin } from './modelConnectionsApi';
import type { useClaudeCodeLoginFlow } from './useClaudeCodeLoginFlow';
import type { useOpenAiOAuthConnectionFlow } from './useOpenAiOAuthConnectionFlow';
import { Field } from './SettingsPrimitives';

const finalClaudeLoginStatuses = new Set(['imported', 'cancelled', 'expired', 'failed']);
const claudeLoginCanSubmitCode = (login?: ClaudeCodeLogin | null) =>
  login?.status === 'waiting_for_code';
const claudeLoginCanImport = (login?: ClaudeCodeLogin | null) =>
  login ? ['authorized', 'ready_to_import'].includes(login.status) : false;

export const openAiLoginStatusLabel = (status?: string) => {
  switch (status) {
    case 'starting':
      return 'Preparing secure sign-in';
    case 'waiting_for_callback':
      return 'Finish signing in in your browser';
    case 'waiting_for_code':
      return 'Paste the sign-in callback to continue';
    case 'exchanging':
      return 'Confirming your sign-in';
    case 'authorized':
      return 'Signed in';
    case 'completed':
    case 'imported':
      return 'Connected';
    case 'cancelled':
      return 'Sign-in cancelled';
    case 'expired':
      return 'Sign-in expired';
    case 'failed':
      return 'Sign-in failed';
    default:
      return status ? status.replace(/[-_]+/g, ' ') : 'Ready to sign in';
  }
};

export const claudeLoginStatusLabel = (status?: string) => {
  switch (status) {
    case 'waiting_for_code':
      return 'Waiting for callback code';
    case 'code_submitted':
      return 'Code submitted';
    case 'authorizing':
      return 'Authorizing';
    case 'authorized':
      return 'Authorized';
    case 'ready_to_import':
      return 'Ready to import';
    case 'imported':
      return 'Imported';
    case 'cancelled':
      return 'Cancelled';
    case 'expired':
      return 'Expired';
    case 'failed':
      return 'Failed';
    case 'waiting_for_url':
      return 'Starting Claude Code';
    default:
      return status ? status.replace(/[-_]+/g, ' ') : 'Idle';
  }
};

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back for local HTTP */
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.append(textarea);
  try {
    textarea.select();
    return document.execCommand('copy');
  } finally {
    textarea.remove();
  }
}

type OAuthAction = {
  label: string;
  run: () => void;
  disabled?: boolean;
  ref?: Ref<HTMLButtonElement>;
};

type OAuthDialogProps = {
  title: string;
  helper: string;
  note?: string;
  onClose: () => void;
  closeDisabled?: boolean;
  closeRef?: Ref<HTMLButtonElement>;
  actions: OAuthAction[];
  status?: { label: string; expiresAt?: string; detail?: string; failed?: boolean };
  statusRef?: Ref<HTMLDivElement>;
  loginUrl?: { value: string; label: string };
  callback?: {
    label: string;
    placeholder: string;
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
    inputRef?: Ref<HTMLTextAreaElement>;
    submit: OAuthAction;
  };
  completionAction?: OAuthAction;
  error?: string;
};

// Same interaction surface for all Models OAuth providers. The adapters own the protocol.
export function ModelConnectionOAuthDialog({
  title,
  helper,
  note,
  onClose,
  closeDisabled,
  closeRef,
  actions,
  status,
  statusRef,
  loginUrl,
  callback,
  completionAction,
  error,
}: OAuthDialogProps) {
  const titleId = useId();
  const [copyResult, setCopyResult] = useState<{ url: string; copied: boolean }>();
  const copiedTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    },
    [],
  );

  async function copyLoginUrl(url: string) {
    const copied = await copyText(url).catch(() => false);
    setCopyResult({ url, copied });
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopyResult(undefined), 2_000);
  }

  const copyFeedback = copyResult?.url === loginUrl?.value ? copyResult : undefined;
  return (
    <AccessibleModal
      className="oauth-modal"
      role="dialog"
      aria-labelledby={titleId}
      onClose={onClose}
    >
      <div className="oauth-modal-header">
        <div>
          <span className="eyebrow">AUTHENTICATION</span>
          <h2 id={titleId}>{title}</h2>
        </div>
        <button
          ref={closeRef}
          className="modal-close"
          type="button"
          aria-label="Close OAuth dialog"
          onClick={onClose}
          disabled={closeDisabled}
        >
          ×
        </button>
      </div>
      <p className="oauth-helper">{helper}</p>
      {note && <p className="claude-login-note">{note}</p>}
      {actions.length > 0 && (
        <div className="claude-login-actions">
          {actions.map((action, index) => (
            <Action key={index} action={action} />
          ))}
        </div>
      )}
      {status && (
        <div
          ref={statusRef}
          tabIndex={-1}
          role="status"
          className={`claude-login-status ${status.failed ? 'error' : ''}`}
        >
          <span>{status.label}</span>
          {status.expiresAt && <small>Expires {new Date(status.expiresAt).toLocaleString()}</small>}
          {status.detail && <small>{status.detail}</small>}
        </div>
      )}
      {loginUrl && (
        <div className="claude-login-url">
          <input readOnly value={loginUrl.value} aria-label={loginUrl.label} />
          <button
            className="secondary"
            type="button"
            onClick={() => void copyLoginUrl(loginUrl.value)}
          >
            {copyFeedback?.copied ? 'Copied' : 'Copy URL'}
          </button>
          <a className="secondary" href={loginUrl.value} target="_blank" rel="noreferrer">
            Open URL
          </a>
        </div>
      )}
      {callback && (
        <div className="claude-code-entry">
          <Field label={callback.label}>
            <textarea
              ref={callback.inputRef}
              value={callback.value}
              onChange={(event) => callback.onChange(event.target.value)}
              placeholder={callback.placeholder}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              disabled={callback.disabled}
              rows={3}
            />
          </Field>
          <Action action={callback.submit} primary />
        </div>
      )}
      {completionAction && <Action action={completionAction} primary />}
      {error && (
        <p className="settings-request-error" role="alert">
          {error}
        </p>
      )}
      {copyFeedback?.copied === false && (
        <p className="settings-request-error" role="alert">
          Could not copy the login URL. Select it and copy it manually.
        </p>
      )}
    </AccessibleModal>
  );
}

function Action({ action, primary = false }: { action: OAuthAction; primary?: boolean }) {
  return (
    <button
      ref={action.ref}
      className={primary ? 'primary' : 'secondary'}
      type="button"
      onClick={action.run}
      disabled={action.disabled}
    >
      {action.label}
    </button>
  );
}

type Props = {
  kind: 'openai' | 'anthropic';
  editingId: string | null;
  apiType: string;
  onClose: () => void;
  openAi: ReturnType<typeof useOpenAiOAuthConnectionFlow>;
  claude: ReturnType<typeof useClaudeCodeLoginFlow>;
};

export function ModelProviderOAuthDialog({
  kind,
  editingId,
  apiType,
  onClose,
  openAi,
  claude,
}: Props) {
  const isOpenAi = kind === 'openai';
  const flow = isOpenAi ? openAi : claude;
  const { login, requestState, code, setCode, error } = flow;
  const busy = requestState !== 'idle';
  const actions: OAuthAction[] = [
    {
      label:
        requestState === 'starting'
          ? 'Starting…'
          : isOpenAi
            ? 'Sign in with ChatGPT'
            : 'Start Claude Code login',
      run: () => {
        if (isOpenAi || apiType === 'anthropic-messages') void flow.start(editingId ?? undefined);
      },
      disabled: busy,
    },
  ];
  if (
    login &&
    !(isOpenAi && login.status === 'completed') &&
    !finalClaudeLoginStatuses.has(login.status)
  ) {
    actions.push({
      label: requestState === 'cancelling' ? 'Cancelling…' : 'Cancel login',
      run: () => void flow.cancel(),
      disabled: busy,
    });
  }
  const url = isOpenAi ? openAi.login?.authorizationUrl : claude.login?.verificationUrl;
  return (
    <ModelConnectionOAuthDialog
      title={isOpenAi ? 'OpenAI OAuth' : 'Anthropic OAuth'}
      helper={
        isOpenAi
          ? 'Uses OpenAI OAuth PKCE. Stores encrypted OAuth credentials.'
          : 'Use Claude Code OAuth for this Anthropic connection.'
      }
      note={
        !isOpenAi && !editingId
          ? 'Save this connection, then edit it to import Claude Code auth.'
          : undefined
      }
      onClose={onClose}
      actions={actions}
      status={
        login
          ? {
              label: isOpenAi
                ? openAiLoginStatusLabel(login.status)
                : `Status: ${claudeLoginStatusLabel(login.status)}`,
              expiresAt: login.expiresAt ?? undefined,
              detail: login.error ?? undefined,
              failed: ['failed', 'expired'].includes(login.status),
            }
          : undefined
      }
      loginUrl={
        url
          ? { value: url, label: isOpenAi ? 'ChatGPT authorization URL' : 'Claude login URL' }
          : undefined
      }
      callback={
        isOpenAi || claudeLoginCanSubmitCode(claude.login)
          ? {
              label: isOpenAi ? 'Callback code or URL' : 'Callback code',
              placeholder: isOpenAi
                ? 'Paste the ChatGPT callback code or redirect URL here'
                : 'Paste the Claude callback code here',
              value: code,
              onChange: setCode,
              submit: {
                label:
                  requestState === 'submitting'
                    ? 'Submitting…'
                    : isOpenAi
                      ? 'Submit callback'
                      : 'Submit code',
                run: () => void flow.submit(),
                disabled: !code.trim() || busy,
              },
            }
          : undefined
      }
      completionAction={
        !isOpenAi && claudeLoginCanImport(claude.login)
          ? {
              label: requestState === 'importing' ? 'Importing…' : 'Import Claude auth',
              run: () => void claude.importCredentials(),
              disabled: busy,
            }
          : undefined
      }
      error={error}
    />
  );
}

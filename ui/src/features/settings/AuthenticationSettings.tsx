import './authenticationWorkspace.css';
import { useEffect, useState } from 'react';
import { api } from '../../app/api';
import { useUnsavedChanges } from '../../app/UnsavedChanges';
import { Field, SettingSection } from './SettingsPrimitives';

type UiAuthMode = 'none' | 'trusted-proxy' | 'basic' | 'oidc';
type UiAuthSettings = {
  mode: UiAuthMode;
  trustedProxy?: { allowedProxies?: string[]; userHeader?: string };
  basic?: { username?: string; passwordConfigured?: boolean; sessionTtlSeconds?: number | null };
  oidc?: {
    issuer?: string;
    clientId?: string;
    clientSecretConfigured?: boolean;
    redirectUri?: string;
    scopes?: string[];
    allowedEmails?: string[];
    allowedDomains?: string[];
  };
  effective?: {
    mode?: UiAuthMode;
    enabled?: boolean;
    source?: 'default' | 'sqlite' | 'environment' | string;
  };
};

export function AuthenticationSettings() {
  const [auth, setAuth] = useState<UiAuthSettings | null>(null);
  const [mode, setMode] = useState<UiAuthMode>('none');
  const [allowedProxies, setAllowedProxies] = useState('');
  const [userHeader, setUserHeader] = useState('x-forwarded-user');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [basicTtlHours, setBasicTtlHours] = useState('');
  const [issuer, setIssuer] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [redirectUri, setRedirectUri] = useState('');
  const [scopes, setScopes] = useState('openid email profile');
  const [allowedEmails, setAllowedEmails] = useState('');
  const [allowedDomains, setAllowedDomains] = useState('');
  const [state, setState] = useState<'loading' | 'idle' | 'saving' | 'error'>('loading');
  const [error, setError] = useState('');
  const lines = (value: string) =>
    value
      .split(/[\n,]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  const [retry, setRetry] = useState(0);
  const [baseline, setBaseline] = useState('');
  const snapshot = JSON.stringify([
    mode,
    allowedProxies,
    userHeader,
    username,
    password,
    confirmPassword,
    basicTtlHours,
    issuer,
    clientId,
    clientSecret,
    redirectUri,
    scopes,
    allowedEmails,
    allowedDomains,
  ]);
  const restore = (next: UiAuthSettings) => {
    setMode(next.mode ?? 'none');
    setAllowedProxies(next.trustedProxy?.allowedProxies?.join('\n') ?? '');
    setUserHeader(next.trustedProxy?.userHeader || 'x-forwarded-user');
    setUsername(next.basic?.username ?? '');
    setPassword('');
    setConfirmPassword('');
    setBasicTtlHours(
      next.basic?.sessionTtlSeconds ? String(next.basic.sessionTtlSeconds / 3600) : '',
    );
    setIssuer(next.oidc?.issuer ?? '');
    setClientId(next.oidc?.clientId ?? '');
    setClientSecret('');
    setRedirectUri(next.oidc?.redirectUri ?? '');
    setScopes(next.oidc?.scopes?.join(' ') || 'openid email profile');
    setAllowedEmails(next.oidc?.allowedEmails?.join('\n') ?? '');
    setAllowedDomains(next.oidc?.allowedDomains?.join('\n') ?? '');
    setBaseline(
      JSON.stringify([
        next.mode ?? 'none',
        next.trustedProxy?.allowedProxies?.join('\n') ?? '',
        next.trustedProxy?.userHeader || 'x-forwarded-user',
        next.basic?.username ?? '',
        '',
        '',
        next.basic?.sessionTtlSeconds ? String(next.basic.sessionTtlSeconds / 3600) : '',
        next.oidc?.issuer ?? '',
        next.oidc?.clientId ?? '',
        '',
        next.oidc?.redirectUri ?? '',
        next.oidc?.scopes?.join(' ') || 'openid email profile',
        next.oidc?.allowedEmails?.join('\n') ?? '',
        next.oidc?.allowedDomains?.join('\n') ?? '',
      ]),
    );
  };
  useEffect(() => {
    setState('loading');
    setError('');
    let cancelled = false;
    void api<{ auth: UiAuthSettings; effective?: UiAuthSettings['effective'] }>(
      '/api/settings/ui-auth',
    )
      .then((result) => {
        if (cancelled) return;
        const next = { ...result.auth, effective: result.effective };
        setAuth(next);
        restore(next);
        setState('idle');
      })
      .catch((cause) => {
        if (!cancelled) {
          setState('error');
          setError(
            cause instanceof Error
              ? `Could not load authentication settings: ${cause.message}`
              : 'Could not load authentication settings.',
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [retry]);
  const save = async () => {
    if (state !== 'idle') return false;
    setError('');
    const proxies = lines(allowedProxies);
    if (mode === 'trusted-proxy' && proxies.length === 0) {
      setError('Add at least one allowed proxy IP.');
      return false;
    }
    if (mode === 'basic' && password && password !== confirmPassword) {
      setError('Passwords do not match.');
      return false;
    }
    const ttlHours = basicTtlHours.trim();
    const sessionTtlSeconds = ttlHours ? Math.max(1, Number(ttlHours)) * 3600 : null;
    if (mode === 'basic' && ttlHours && !Number.isFinite(sessionTtlSeconds)) {
      setError('Session TTL must be a number of hours.');
      return false;
    }
    if (
      mode === 'oidc' &&
      (!issuer.trim() ||
        !clientId.trim() ||
        (!auth?.oidc?.clientSecretConfigured && !clientSecret.trim()))
    ) {
      setError('Issuer, client ID, and client secret are required for OIDC.');
      return false;
    }
    setState('saving');
    const body =
      mode === 'trusted-proxy'
        ? {
            mode,
            trustedProxy: {
              allowedProxies: proxies,
              userHeader: userHeader.trim() || 'x-forwarded-user',
            },
          }
        : mode === 'basic'
          ? {
              mode,
              basic: {
                username: username.trim(),
                sessionTtlSeconds,
                ...(password ? { password } : {}),
              },
            }
          : mode === 'oidc'
            ? {
                mode,
                oidc: {
                  issuer: issuer.trim(),
                  clientId: clientId.trim(),
                  ...(clientSecret ? { clientSecret } : {}),
                  redirectUri: redirectUri.trim(),
                  scopes: lines(scopes),
                  allowedEmails: lines(allowedEmails),
                  allowedDomains: lines(allowedDomains),
                },
              }
            : { mode };
    try {
      const result = await api<{ auth: UiAuthSettings; effective?: UiAuthSettings['effective'] }>(
        '/api/settings/ui-auth',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      const next = { ...result.auth, effective: result.effective };
      setAuth(next);
      restore(next);
      return true;
    } catch (cause) {
      setError(
        cause instanceof Error
          ? `Could not save authentication settings: ${cause.message}`
          : 'Could not save authentication settings.',
      );
      return false;
    } finally {
      setState('idle');
    }
  };
  useUnsavedChanges({
    dirty: !!auth && snapshot !== baseline,
    busy: state === 'saving',
    save,
    discard: () => {
      if (auth) restore(auth);
      setError('');
    },
  });
  const source = auth?.effective?.source;
  const modeLabels: Record<UiAuthMode, string> = {
    none: 'None',
    'trusted-proxy': 'Trusted Proxy',
    basic: 'Basic Username/Password',
    oidc: 'OIDC',
  };
  const disabled = state !== 'idle';
  return (
    <SettingSection title="Authentication">
      <p className="settings-description">
        Control how Burrow identifies operators at the service boundary.
      </p>
      {auth?.effective?.mode && (
        <p
          className={source === 'environment' ? 'settings-auth-warning' : 'settings-description'}
          role="status"
        >
          Effective authentication: {modeLabels[auth.effective.mode]}
          {source === 'environment'
            ? ' · Environment override controls runtime authentication. Saving changes the preference, not the active override.'
            : ''}
        </p>
      )}
      <div className="field">
        <span>Mode</span>
        <select
          value={mode}
          onChange={(event) => setMode(event.target.value as UiAuthMode)}
          disabled={disabled}
        >
          <option value="none">None</option>
          <option value="trusted-proxy">Trusted Proxy</option>
          <option value="basic">Basic Username/Password</option>
          <option value="oidc">OIDC</option>
        </select>
      </div>
      {mode === 'trusted-proxy' && (
        <div className="auth-mode-fields">
          <Field label="Allowed proxy IPs">
            <textarea
              disabled={disabled}
              value={allowedProxies}
              onChange={(event) => setAllowedProxies(event.target.value)}
              placeholder={'127.0.0.1\n::1'}
              rows={3}
            />
          </Field>
          <Field label="User header">
            <input
              disabled={disabled}
              value={userHeader}
              onChange={(event) => setUserHeader(event.target.value)}
              placeholder="x-forwarded-user"
            />
          </Field>
          <p className="settings-description">
            Only trust this identity header from allowed proxy IPs.
          </p>
        </div>
      )}
      {mode === 'basic' && (
        <div className="auth-mode-fields">
          <Field label="Username">
            <input
              disabled={disabled}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              placeholder="operator"
            />
          </Field>
          <Field label="New password">
            <input
              disabled={disabled}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={
                auth?.basic?.passwordConfigured
                  ? 'Leave blank to keep current password'
                  : 'Enter password'
              }
            />
          </Field>
          <Field label="Confirm password">
            <input
              disabled={disabled}
              type="password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              placeholder="Repeat new password"
            />
          </Field>
          <Field label="Session TTL (hours)">
            <input
              disabled={disabled}
              type="number"
              min="1"
              step="1"
              value={basicTtlHours}
              onChange={(event) => setBasicTtlHours(event.target.value)}
              placeholder="Leave blank for 12 hours"
            />
          </Field>
          {auth?.basic?.passwordConfigured && (
            <p className="settings-auth-configured">
              Password configured. Leave the password fields blank to keep it.
            </p>
          )}
        </div>
      )}
      {mode === 'oidc' && (
        <div className="auth-mode-fields oidc-fields">
          <Field label="Issuer URL">
            <input
              disabled={disabled}
              type="url"
              value={issuer}
              onChange={(event) => setIssuer(event.target.value)}
              placeholder="https://auth.example.com/application/o/burrow"
            />
          </Field>
          <Field label="Client ID">
            <input
              disabled={disabled}
              value={clientId}
              onChange={(event) => setClientId(event.target.value)}
            />
          </Field>
          <Field label="Client Secret">
            <input
              disabled={disabled}
              type="password"
              value={clientSecret}
              onChange={(event) => setClientSecret(event.target.value)}
              placeholder={
                auth?.oidc?.clientSecretConfigured
                  ? 'Leave blank to keep current secret'
                  : 'Enter client secret'
              }
            />
          </Field>
          {auth?.oidc?.clientSecretConfigured && (
            <p className="settings-auth-configured">
              Client secret configured. It is never displayed.
            </p>
          )}
          <Field label="Redirect URI">
            <input
              disabled={disabled}
              type="url"
              value={redirectUri}
              onChange={(event) => setRedirectUri(event.target.value)}
              placeholder="https://burrow.example.com/auth/oidc/callback"
            />
          </Field>
          <Field label="Scopes">
            <input
              disabled={disabled}
              value={scopes}
              onChange={(event) => setScopes(event.target.value)}
              placeholder="openid email profile"
            />
          </Field>
          <Field label="Allowed emails">
            <textarea
              disabled={disabled}
              value={allowedEmails}
              onChange={(event) => setAllowedEmails(event.target.value)}
              placeholder="Optional, one per line"
              rows={3}
            />
          </Field>
          <Field label="Allowed domains">
            <textarea
              disabled={disabled}
              value={allowedDomains}
              onChange={(event) => setAllowedDomains(event.target.value)}
              placeholder="Optional, one per line"
              rows={3}
            />
          </Field>
        </div>
      )}
      <div className="auth-actions">
        <button
          className="primary"
          type="button"
          onClick={() => void save()}
          disabled={state !== 'idle'}
        >
          {state === 'saving' ? 'Saving…' : 'Save authentication'}
        </button>
      </div>
      {state === 'error' && (
        <button type="button" className="secondary" onClick={() => setRetry((value) => value + 1)}>
          Retry
        </button>
      )}
      {error && (
        <p className="settings-request-error" role="alert">
          {error}
        </p>
      )}
    </SettingSection>
  );
}

import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../app/api';
import { useConfirm } from '../../app/ConfirmDialog';
import { useUnsavedChanges } from '../../app/UnsavedChanges';
import { Field, SettingSection } from './SettingsPrimitives';
import './apiTokensSettings.css';

type ApiTokenMetadata = {
  id: string;
  name: string;
  scopes: string[];
  createdAt?: string | null;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  revokedAt?: string | null;
};
type ApiTokensResponse = { ok: boolean; supportedScopes: string[]; tokens: ApiTokenMetadata[] };
type CreatedTokenResponse = { ok: boolean; token: ApiTokenMetadata & { token: string } };

const diagnosticsScope = 'diagnostics:read';
const scopeLabels = new Map([
  [diagnosticsScope, 'Diagnostics (read-only)'],
  ['reporting:read', 'Reporting (read-only)'],
]);

function formatDate(value?: string | null) {
  if (!value) return 'Never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString();
}

export function ApiTokensSettings({
  overflowTarget,
}: { overflowTarget?: HTMLElement | null } = {}) {
  const confirm = useConfirm();
  const [tokens, setTokens] = useState<ApiTokenMetadata[]>([]);
  const [supportedScopes, setSupportedScopes] = useState<string[]>([]);
  const [scope, setScope] = useState('');
  const [name, setName] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [revealed, setRevealed] = useState<{ id: string; value: string } | null>(null);
  const [busy, setBusy] = useState<'idle' | 'loading' | 'creating' | 'revoking'>('loading');
  const [error, setError] = useState('');
  const defaultScope =
    supportedScopes.length === 1 && supportedScopes[0] === diagnosticsScope ? diagnosticsScope : '';
  const selectedScope = scope || defaultScope;
  const canCreate = busy === 'idle' && !!name.trim() && supportedScopes.includes(selectedScope);
  const draftDirty = name !== '' || expiresAt !== '' || (scope !== '' && scope !== defaultScope);
  const load = async () => {
    setBusy('loading');
    setError('');
    try {
      const result = await api<ApiTokensResponse>('/api/settings/api-tokens');
      setTokens((result.tokens ?? []).filter((token) => !token.revokedAt));
      setSupportedScopes(result.supportedScopes ?? []);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? `Could not load API tokens: ${cause.message}`
          : 'Could not load API tokens.',
      );
    } finally {
      setBusy('idle');
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const create = async () => {
    if (!canCreate) {
      if (!name.trim()) setError('Enter a token name before creating a token.');
      else if (!selectedScope && supportedScopes.length) setError('Choose a token scope.');
      return false;
    }
    setBusy('creating');
    setError('');
    setRevealed(null);
    try {
      const result = await api<CreatedTokenResponse>('/api/settings/api-tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          scopes: [selectedScope],
          ...(expiresAt ? { expiresAt: new Date(`${expiresAt}T23:59:59`).toISOString() } : {}),
        }),
      });
      setTokens((items) => [result.token, ...items]);
      setRevealed({ id: result.token.id, value: result.token.token });
      setName('');
      setExpiresAt('');
      setScope('');
      return true;
    } catch (cause) {
      setError(
        cause instanceof Error
          ? `Could not create API token: ${cause.message}`
          : 'Could not create API token.',
      );
      return false;
    } finally {
      setBusy('idle');
    }
  };
  useUnsavedChanges({
    dirty: draftDirty,
    busy: busy !== 'idle',
    save: async () => {
      await create();
      return false;
    },
    discard: () => {
      setName('');
      setExpiresAt('');
      setScope('');
      setError('');
    },
  });
  const revoke = async (token: ApiTokenMetadata) => {
    if (
      token.revokedAt ||
      !(await confirm({
        title: 'Revoke API token?',
        message: `Revoke ${token.name}? Any clients using it will stop working.`,
        confirmLabel: 'Revoke token',
        tone: 'danger',
      }))
    )
      return;
    setBusy('revoking');
    setError('');
    try {
      await api(`/api/settings/api-tokens/${encodeURIComponent(token.id)}`, { method: 'DELETE' });
      setTokens((items) => items.filter((item) => item.id !== token.id));
      if (revealed?.id === token.id) setRevealed(null);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? `Could not revoke API token: ${cause.message}`
          : 'Could not revoke API token.',
      );
    } finally {
      setBusy('idle');
    }
  };
  const copy = async () => {
    if (!revealed) return;
    try {
      await navigator.clipboard.writeText(revealed.value);
    } catch {
      setError('Could not copy token. Copy it manually from the field.');
    }
  };
  const inventoryContents =
    tokens.length === 0 ? (
      <p className="settings-empty">
        {busy === 'loading' ? 'Loading API tokens…' : 'No API tokens created yet.'}
      </p>
    ) : (
      <div className="memory-connection-list" aria-live="polite">
        {tokens.map((token) => (
          <article
            className={`memory-connection api-token-row${token.revokedAt ? ' revoked' : ''}`}
            key={token.id}
          >
            <div>
              <strong>{token.name}</strong>
              <small>
                {token.scopes.join(', ') || 'No scopes'} · Created {formatDate(token.createdAt)}
              </small>
              <small>
                Expires {formatDate(token.expiresAt)} · Last used {formatDate(token.lastUsedAt)}
              </small>
              {token.revokedAt && (
                <small className="api-token-status">Revoked {formatDate(token.revokedAt)}</small>
              )}
            </div>
            {!token.revokedAt && (
              <div className="memory-connection-actions">
                <button
                  className="danger"
                  type="button"
                  disabled={busy !== 'idle'}
                  onClick={() => void revoke(token)}
                >
                  Revoke
                </button>
              </div>
            )}
          </article>
        ))}
      </div>
    );
  const inventory = overflowTarget ? (
    <div className="settings-overflow-content memory-saved" aria-label="Existing API tokens">
      {inventoryContents}
    </div>
  ) : (
    <details className="memory-saved saved-accordion">
      <summary>
        <h3>Existing API tokens</h3>
        <span>{tokens.length}</span>
      </summary>
      {inventoryContents}
    </details>
  );
  return (
    <>
      <SettingSection title="API tokens">
        <p className="settings-description">Create a Core API token for a trusted integration.</p>
        <div className="field-pair">
          <Field label="Token name">
            <input
              value={name}
              disabled={busy !== 'idle'}
              onChange={(event) => setName(event.target.value)}
            />
          </Field>
          <Field label="Expires (optional)">
            <input
              type="date"
              value={expiresAt}
              disabled={busy !== 'idle'}
              onChange={(event) => setExpiresAt(event.target.value)}
            />
          </Field>
        </div>
        <Field label="Scope">
          <select
            value={selectedScope}
            disabled={busy !== 'idle' || !supportedScopes.length}
            onChange={(event) => setScope(event.target.value)}
          >
            <option value="" disabled>
              {busy === 'loading'
                ? 'Loading scopes…'
                : supportedScopes.length
                  ? 'Choose a scope'
                  : 'No scopes available'}
            </option>
            {supportedScopes.map((value) => (
              <option key={value} value={value}>
                {scopeLabels.get(value) ?? value}
              </option>
            ))}
          </select>
        </Field>
        {revealed && (
          <div className="api-token-reveal" role="status">
            <div className="api-token-reveal-message">
              <strong>Copy this token now</strong>
              <span>The plaintext will not be shown again or saved by Burrow UI.</span>
            </div>
            <div className="api-token-reveal-row">
              <input readOnly value={revealed.value} aria-label="New API token plaintext" />
              <button className="secondary" type="button" onClick={() => void copy()}>
                Copy
              </button>
            </div>
          </div>
        )}
        <div className="model-actions">
          <button
            className="primary"
            type="button"
            onClick={() => void create()}
            disabled={!canCreate}
          >
            {busy === 'creating' ? 'Creating…' : 'Create API token'}
          </button>
        </div>
        {error && (
          <p className="settings-request-error" role="alert">
            {error}
          </p>
        )}
        {!overflowTarget && inventory}
      </SettingSection>
      {overflowTarget && createPortal(inventory, overflowTarget)}
    </>
  );
}

export { formatDate };
export type { ApiTokenMetadata };

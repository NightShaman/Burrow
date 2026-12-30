import { useUnsavedChanges } from '../../app/UnsavedChanges';
import { GeneralActions } from './GeneralDraft';
import './mcpAppsSettings.css';
import { useEffect, useId, useRef, useState } from 'react';
import { api, jsonMutation } from '../../app/api';
import { apiErrorMessage } from '../../app/apiError';
import {
  mcpAppsSettingsChanged,
  type McpAppsSettings as Settings,
  type McpAppsSettingsResponse,
} from '../../app/mcpAppsSettings';

import { Field, SettingSection } from './SettingsPrimitives';

const portValid = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535);
const originValid = (value: string) => {
  try {
    const url = new URL(value);
    return (
      /^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?\/?$/i.test(value) &&
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password &&
      url.port !== '0' &&
      url.origin !== window.location.origin &&
      value.length <= 270 &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash &&
      !value.includes('?') &&
      !value.includes('#')
    );
  } catch {
    return false;
  }
};
const validResponse = (value: unknown): value is McpAppsSettingsResponse => {
  if (!value || typeof value !== 'object') return false;
  const r = value as McpAppsSettingsResponse;
  return (
    r.ok === true &&
    !!r.settings &&
    typeof r.settings.enabled === 'boolean' &&
    portValid(r.settings.sandboxPort) &&
    (r.settings.sandboxPublicOrigin === null ||
      (typeof r.settings.sandboxPublicOrigin === 'string' &&
        originValid(r.settings.sandboxPublicOrigin))) &&
    !!r.effective &&
    ['disabled', 'starting', 'listening', 'error'].includes(r.effective.status) &&
    portValid(r.effective.sandboxPort) &&
    (r.effective.sandboxOrigin === null || typeof r.effective.sandboxOrigin === 'string') &&
    (r.effective.error === null || typeof r.effective.error === 'string')
  );
};

export function McpAppsSettings() {
  const id = useId();
  const [result, setResult] = useState<McpAppsSettingsResponse | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [port, setPort] = useState('');
  const [origin, setOrigin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState('');
  const owner = useRef<object | null>(null);
  const saving = useRef(false);

  useEffect(() => {
    const ticket = {};
    owner.current = ticket;
    const controller = new AbortController();
    setResult(null);
    setError('');
    void api<unknown>('/api/settings/mcp-apps', { signal: controller.signal })
      .then((response) => {
        if (owner.current !== ticket) return;
        if (!validResponse(response)) throw new Error('Invalid MCP Apps settings response.');
        setResult(response);
        setEnabled(response.settings.enabled);
        setPort(response.settings.sandboxPort?.toString() ?? '');
        setOrigin(response.settings.sandboxPublicOrigin ?? '');
      })
      .catch((cause) => {
        if (owner.current === ticket)
          setError(apiErrorMessage(cause, 'Could not load MCP Apps settings.'));
      });
    return () => {
      if (owner.current === ticket) owner.current = null;
      controller.abort();
    };
  }, [retry]);

  const write = async (
    settings: Settings,
    acceptSandbox: boolean,
    acceptEnabled = true,
    verify = false,
  ) => {
    if (!owner.current || saving.current) return false;
    const ticket = owner.current;
    saving.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await api<unknown>('/api/settings/mcp-apps', jsonMutation('PUT', settings));
      if (owner.current !== ticket) return false;
      if (!validResponse(response)) throw new Error('Invalid MCP Apps save response.');
      const saved = response.settings;
      const savedOrigin =
        saved.sandboxPublicOrigin === null ? null : new URL(saved.sandboxPublicOrigin).origin;
      if (
        verify &&
        (saved.enabled !== settings.enabled ||
          saved.sandboxPort !== settings.sandboxPort ||
          savedOrigin !== settings.sandboxPublicOrigin)
      ) {
        throw new Error('MCP Apps settings were not confirmed.');
      }
      setResult(response);
      if (acceptEnabled) setEnabled(response.settings.enabled);
      if (acceptSandbox) {
        setPort(response.settings.sandboxPort?.toString() ?? '');
        setOrigin(response.settings.sandboxPublicOrigin ?? '');
      }
      setNotice(
        acceptSandbox
          ? 'Sandbox settings saved.'
          : response.settings.enabled
            ? 'MCP Apps enabled.'
            : 'MCP Apps disabled.',
      );
      window.dispatchEvent(new CustomEvent(mcpAppsSettingsChanged, { detail: response }));
      return true;
    } catch (cause) {
      if (owner.current === ticket)
        setError(apiErrorMessage(cause, 'Could not save MCP Apps settings.'));
      return false;
    } finally {
      if (owner.current === ticket) {
        saving.current = false;
        setBusy(false);
      }
    }
  };
  const parsedPort = port.trim() === '' ? null : Number(port);
  const invalidPort = port.trim() !== '' && (!/^\d+$/.test(port.trim()) || !portValid(parsedPort));
  const trimmedOrigin = origin.trim();
  const invalidOrigin = trimmedOrigin !== '' && !originValid(trimmedOrigin);
  const sandboxDirty =
    !!result &&
    (port !== (result.settings.sandboxPort?.toString() ?? '') ||
      origin !== (result.settings.sandboxPublicOrigin ?? ''));
  const enabledDirty = !!result && enabled !== result.settings.enabled;
  const save = async (includeEnabled = true, verify = false) => {
    if (!result || invalidPort || invalidOrigin) return false;
    return write(
      {
        enabled: includeEnabled ? enabled : result.settings.enabled,
        sandboxPort: parsedPort,
        sandboxPublicOrigin: trimmedOrigin ? new URL(trimmedOrigin).origin : null,
      },
      true,
      includeEnabled,
      verify,
    );
  };
  const discardEnable = () => {
    if (result) setEnabled(result.settings.enabled);
    setNotice('');
    setError('');
  };
  const discardSandbox = () => {
    if (!result) return;
    setPort(result.settings.sandboxPort?.toString() ?? '');
    setOrigin(result.settings.sandboxPublicOrigin ?? '');
    setNotice('');
    setError('');
  };
  useUnsavedChanges({
    dirty: sandboxDirty || enabledDirty,
    busy,
    save,
    saveWithReport: async (report) => {
      if (!result || invalidPort || invalidOrigin || !owner.current || saving.current) {
        report('MCP Apps settings', 'Not attempted');
        return false;
      }
      const confirmed = await save(true, true);
      report('MCP Apps settings', confirmed ? 'Acknowledged' : 'Unverified');
      return confirmed;
    },
    discard: () => {
      discardEnable();
      discardSandbox();
    },
  });
  const draftActions = (
    <GeneralActions
      invalid={invalidPort || invalidOrigin}
      draft={{ busy, dirty: sandboxDirty, save: () => save(false), discard: discardSandbox }}
    />
  );
  return (
    <SettingSection title="MCP Apps">
      {!result && !error && <p role="status">Loading MCP Apps settings…</p>}
      {!result && error && (
        <button type="button" className="secondary" onClick={() => setRetry((n) => n + 1)}>
          Retry loading
        </button>
      )}
      {result && (
        <>
          <label className="schedule-enabled">
            <input
              type="checkbox"
              checked={enabled}
              disabled={busy}
              onChange={(event) => {
                const next = event.target.checked;
                setEnabled(next);
                setNotice('');
              }}
            />
            <span>Enable MCP Apps</span>
          </label>
          <GeneralActions
            draft={{
              busy,
              dirty: enabledDirty,
              save: () => write({ ...result.settings, enabled }, false),
              discard: discardEnable,
            }}
          />
          <div className="mcp-apps-listener-status" role="status">
            <strong>
              Listener:{' '}
              {
                {
                  disabled: 'Disabled',
                  starting: 'Starting…',
                  listening: 'Listening',
                  error: 'Unavailable',
                }[result.effective.status]
              }
            </strong>
            {result.effective.sandboxOrigin && <span>{result.effective.sandboxOrigin}</span>}
          </div>
          {result.effective.error && (
            <p className="settings-request-error" role="alert">
              {result.effective.error}
            </p>
          )}

          <Field label="Sandbox port">
            <input
              type="text"
              aria-label="Sandbox port"
              aria-describedby={`${id}-port-hint`}
              inputMode="numeric"
              value={port}
              disabled={busy}
              onChange={(event) => {
                setPort(event.target.value);
                setNotice('');
              }}
              placeholder="Automatic"
            />
            <small className="field-hint" id={`${id}-port-hint`}>
              Blank uses the Core port plus one.{' '}
              {result.effective.sandboxPort !== null &&
                `Effective port: ${result.effective.sandboxPort}.`}
            </small>
          </Field>
          {invalidPort && (
            <p className="settings-request-error" role="alert">
              Enter a port from 1 to 65535.
            </p>
          )}
          <Field label="Sandbox public origin">
            <input
              type="text"
              aria-label="Sandbox public origin"
              aria-describedby={`${id}-origin-hint`}
              value={origin}
              disabled={busy}
              onChange={(event) => {
                setOrigin(event.target.value);
                setNotice('');
              }}
              placeholder="Automatic"
            />
            <small className="field-hint" id={`${id}-origin-hint`}>
              Optional. Leave blank for the direct address; set a public origin when using a reverse
              proxy.
            </small>
          </Field>
          {invalidOrigin && (
            <p className="settings-request-error" role="alert">
              Enter an absolute HTTP or HTTPS origin without credentials, path, query, or fragment.
            </p>
          )}
          <div className="setting-actions">{draftActions}</div>
        </>
      )}
      {busy && <p role="status">Saving MCP Apps settings…</p>}
      {error && (
        <p className="settings-request-error" role="alert">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
    </SettingSection>
  );
}

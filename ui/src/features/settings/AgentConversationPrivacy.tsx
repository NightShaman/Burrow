import { useGeneralActions } from './GeneralDraft';
import { useEffect, useState } from 'react';
import { api } from '../../app/api';
import { SettingSection } from './SettingsPrimitives';

const endpoint = '/api/settings/agent-conversation-privacy';
async function privacy(enabled?: boolean) {
  const result = await api<{ ok: boolean; enabled: boolean }>(
    endpoint,
    enabled === undefined ? undefined : { method: 'PUT', body: JSON.stringify({ enabled }) },
  );
  if (result?.ok !== true || typeof result.enabled !== 'boolean')
    throw new Error('Invalid privacy response');
  return result.enabled;
}

export function AgentConversationPrivacy() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    setError('');
    void privacy().then(
      (value) => {
        if (current) setEnabled(value);
      },
      () => {
        if (current) setError('Could not load conversation privacy.');
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);
  const [pending, setPending] = useState<boolean>();
  const discard = () => {
    setPending(undefined);
    setError('');
  };
  const actions = useGeneralActions({
    dirty: pending !== undefined && pending !== enabled,
    busy: saving,
    discard,
    save,
  });
  async function save() {
    if (pending === undefined) return true;
    setSaving(true);
    try {
      if ((await privacy(pending)) !== pending) throw Error();
      setEnabled(pending);
      discard();
      return true;
    } catch {
      setError('Could not confirm conversation privacy. Try saving again.');
      return false;
    } finally {
      setSaving(false);
    }
  }
  return (
    <SettingSection title="Conversation privacy">
      {error && enabled === null ? (
        <>
          <p role="alert">{error}</p>
          <button type="button" onClick={() => retry(attempt + 1)}>
            Reload setting
          </button>
        </>
      ) : enabled === null ? (
        <p role="status">Loading…</p>
      ) : (
        <>
          <label className="settings-checkbox-row">
            <input
              type="checkbox"
              aria-describedby="privacy-details"
              checked={pending ?? enabled}
              disabled={saving}
              onChange={(event) => setPending(event.target.checked)}
            />
            Agent Conversation Privacy
          </label>
          {actions}
          {error && <p role="alert">{error}</p>}
          {saving && <p role="status">Saving…</p>}
        </>
      )}
      <p className="hint" id="privacy-details">
        On by default. When on, agents can search and read only their own private chats. When off,
        they can also search and read other agents’ private chats.
      </p>
      <p className="hint">
        Agents can always read individual messages you explicitly share by link. Reading a message
        does not authorize an agent to act on it.
      </p>
    </SettingSection>
  );
}

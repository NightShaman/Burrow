import { useUnsavedChanges, useUnsavedNavigation } from '../../app/UnsavedChanges';
import { createPortal } from 'react-dom';
import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../../app/api';
import { Field, SettingSection } from './SettingsPrimitives';

type ProfileDocument = {
  kind: 'SOUL' | 'RULES' | 'ORIENTATION' | 'PREFERENCES' | 'TOOLS';
  markdown: string;
};
type PreferencesMode = 'auto' | 'manual';
type ProfileDraft = { documents: ProfileDocument[]; preferencesMode: PreferencesMode };
type GlobalProfile = { useGlobalRules: boolean; useGlobalOrientation: boolean };
const profileDocumentKinds: ProfileDocument['kind'][] = [
  'SOUL',
  'RULES',
  'ORIENTATION',
  'PREFERENCES',
  'TOOLS',
];
const profileDocumentLabels: Record<ProfileDocument['kind'], string> = {
  SOUL: 'SOUL.md',
  RULES: 'RULES.md',
  ORIENTATION: 'ORIENTATION.md',
  PREFERENCES: 'PREFERENCES.md',
  TOOLS: 'TOOLS.md',
};
const emptyDocuments = () => profileDocumentKinds.map((kind) => ({ kind, markdown: '' }));
const emptyGlobalProfile = (): GlobalProfile => ({
  useGlobalRules: false,
  useGlobalOrientation: false,
});

export function AgentProfileDocuments({
  agentId,
  overflowTarget,
}: {
  agentId: string;
  overflowTarget?: HTMLElement | null;
}) {
  const resourceId = agentId.includes('::') ? agentId.slice(agentId.indexOf('::') + 2) : agentId;
  const request = <T,>(path: string, init?: RequestInit) => api<T>(path, init);
  const navigate = useUnsavedNavigation();
  const [baseline, setBaseline] = useState<ProfileDraft | null>(null);
  const [preferencesMode, setPreferencesMode] = useState<PreferencesMode>('auto');
  const preferencesHelpId = useId();
  const [documents, setDocuments] = useState<ProfileDocument[]>(emptyDocuments);
  const [globalProfile, setGlobalProfile] = useState<GlobalProfile>(emptyGlobalProfile);
  const [selectedKind, setSelectedKind] = useState<ProfileDocument['kind']>('SOUL');
  const [state, setState] = useState<'loading' | 'idle' | 'saving' | 'error'>('loading');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const requestVersion = useRef(0);

  useEffect(() => {
    const version = ++requestVersion.current;
    const controller = new AbortController();
    setState('loading');
    setError('');
    setBaseline(null);
    setDocuments(emptyDocuments());
    setPreferencesMode('auto');
    setGlobalProfile(emptyGlobalProfile());
    request<{
      documents: ProfileDocument[];
      globalProfile: GlobalProfile;
      preferencesMode?: PreferencesMode;
    }>(`/api/agents/${encodeURIComponent(resourceId)}/profile-documents`, {
      signal: controller.signal,
    })
      .then((result) => {
        if (controller.signal.aborted || requestVersion.current !== version) return;
        const byKind = new Map(
          (result.documents ?? []).map((document) => [document.kind, document.markdown]),
        );
        const loaded = profileDocumentKinds.map((kind) => ({
          kind,
          markdown: byKind.get(kind) ?? '',
        }));
        const loadedMode = result.preferencesMode === 'manual' ? 'manual' : 'auto';
        setDocuments(loaded);
        setPreferencesMode(loadedMode);
        setBaseline({ documents: loaded, preferencesMode: loadedMode });
        setGlobalProfile({
          useGlobalRules: result.globalProfile?.useGlobalRules === true,
          useGlobalOrientation: result.globalProfile?.useGlobalOrientation === true,
        });
        setState('idle');
      })
      .catch((cause) => {
        if (controller.signal.aborted || requestVersion.current !== version) return;
        setError(
          cause instanceof Error
            ? `Could not load profile documents: ${cause.message}`
            : 'Could not load profile documents.',
        );
        setState('error');
      });
    return () => {
      controller.abort();
      requestVersion.current++;
    };
  }, [agentId, retry]);
  const persist = async (draft: ProfileDraft, nextGlobalProfile: GlobalProfile) => {
    const version = requestVersion.current;
    setState('saving');
    setError('');
    try {
      await request(`/api/agents/${encodeURIComponent(resourceId)}/profile-documents`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...draft, globalProfile: nextGlobalProfile }),
      });
      return requestVersion.current === version;
    } catch (cause) {
      if (requestVersion.current !== version) return false;
      setError(
        cause instanceof Error
          ? `Could not save profile documents: ${cause.message}`
          : 'Could not save profile documents.',
      );
      return false;
    } finally {
      if (requestVersion.current === version) setState('idle');
    }
  };
  const draft = { documents, preferencesMode };
  const dirty = baseline !== null && JSON.stringify(draft) !== JSON.stringify(baseline);
  const save = async () => {
    if (state !== 'idle' || !dirty) return false;
    const snapshot = draft;
    if (!(await persist(snapshot, globalProfile))) return false;
    setBaseline(snapshot);
    return true;
  };
  useUnsavedChanges({
    dirty: state !== 'loading' && state !== 'error' && dirty,
    busy: state === 'saving',
    save,
    discard: () => {
      if (!baseline) return;
      setDocuments(baseline.documents);
      setPreferencesMode(baseline.preferencesMode);
      setError('');
    },
  });
  const updateGlobalProfile = async (key: keyof GlobalProfile, checked: boolean) => {
    if (state !== 'idle') return;
    const version = requestVersion.current;
    const previous = globalProfile;
    const next = { ...previous, [key]: checked };
    setGlobalProfile(next);
    // Immediate global switches must not commit unsaved text or mode changes.
    if (!(await persist(baseline ?? draft, next)) && requestVersion.current === version)
      setGlobalProfile(previous);
  };
  const update = (kind: ProfileDocument['kind'], markdown: string) =>
    setDocuments((current) =>
      current.map((item) => (item.kind === kind ? { ...item, markdown } : item)),
    );
  const preferencesControls = (
    <div className="profile-preferences-controls">
      <Field label="Preferences mode">
        <select
          value={preferencesMode}
          disabled={state !== 'idle'}
          aria-describedby={preferencesHelpId}
          onChange={(event) => setPreferencesMode(event.target.value as PreferencesMode)}
        >
          <option value="auto">Auto</option>
          <option value="manual">Manual</option>
        </select>
      </Field>
      <p id={preferencesHelpId} className="settings-description">
        {preferencesMode === 'auto'
          ? 'The system can curate these preferences. You can also edit them here.'
          : 'Only operator edits; automatic updates and maintenance are off. The agent still uses this text.'}
      </p>
    </div>
  );
  const globalControls = (
    <fieldset className="profile-global-controls" disabled={state !== 'idle'}>
      <legend>Global documents</legend>
      <label>
        <input
          type="checkbox"
          checked={globalProfile.useGlobalRules}
          onChange={(event) => void updateGlobalProfile('useGlobalRules', event.target.checked)}
        />
        <span>
          <strong>Include Global Rules</strong>
          <small>
            {globalProfile.useGlobalRules
              ? 'Global Rules first, then this agent’s RULES.md.'
              : 'Use only this agent’s RULES.md.'}
          </small>
        </span>
      </label>
      <label>
        <input
          type="checkbox"
          checked={globalProfile.useGlobalOrientation}
          onChange={(event) =>
            void updateGlobalProfile('useGlobalOrientation', event.target.checked)
          }
        />
        <span>
          <strong>Include Global Orientation</strong>
          <small>
            {globalProfile.useGlobalOrientation
              ? 'Global Orientation first, then this agent’s ORIENTATION.md.'
              : 'Use only this agent’s ORIENTATION.md.'}
          </small>
        </span>
      </label>
    </fieldset>
  );

  if (overflowTarget) {
    const selected = documents.find((document) => document.kind === selectedKind) ?? documents[0];
    const overflow = (
      <div
        className={`settings-overflow-content profile-document-overflow${selected.kind === 'PREFERENCES' ? ' profile-document-preferences' : ''}`}
      >
        <SettingSection title={profileDocumentLabels[selected.kind]}>
          {selected.kind === 'PREFERENCES' && preferencesControls}
          <Field label="Markdown">
            <textarea
              value={selected.markdown}
              disabled={state !== 'idle'}
              onChange={(event) => update(selected.kind, event.target.value)}
              rows={24}
              spellCheck={true}
            />
          </Field>
          {error && (
            <p className="settings-request-error" role="alert">
              {error}
            </p>
          )}
          <div className="card-actions">
            <button
              className="primary"
              type="button"
              onClick={() => void save()}
              disabled={state !== 'idle' || !dirty}
            >
              {state === 'saving' ? 'Saving…' : 'Save profile documents'}
            </button>
          </div>
        </SettingSection>
      </div>
    );
    return (
      <>
        <SettingSection title="Profile documents">
          {state === 'error' && (
            <button type="button" onClick={() => setRetry((value) => value + 1)}>
              Retry loading
            </button>
          )}
          {state === 'loading' ? (
            <p className="settings-empty">Loading profile documents…</p>
          ) : (
            <>
              <div className="profile-document-selector">
                {documents.map((document) => (
                  <button
                    type="button"
                    className={document.kind === selected.kind ? 'active' : ''}
                    aria-pressed={document.kind === selected.kind}
                    onClick={() => {
                      if (selectedKind !== document.kind)
                        navigate(() => setSelectedKind(document.kind));
                    }}
                    key={document.kind}
                  >
                    <strong>{profileDocumentLabels[document.kind]}</strong>
                  </button>
                ))}
              </div>
              {globalControls}
            </>
          )}
          {error && (
            <p className="settings-request-error" role="alert">
              {error}
            </p>
          )}
        </SettingSection>
        {createPortal(overflow, overflowTarget)}
      </>
    );
  }

  return (
    <SettingSection title="Profile documents">
      {state === 'error' && (
        <button type="button" onClick={() => setRetry((value) => value + 1)}>
          Retry loading
        </button>
      )}
      <p className="settings-description">
        These local documents define this agent’s identity, operating rules, orientation, and
        verified environment facts.
      </p>
      {state === 'loading' ? (
        <p className="settings-empty">Loading profile documents…</p>
      ) : (
        <>
          {globalControls}
          <details className="profile-documents-accordion">
            <summary>Show local profile documents</summary>
            <div className="profile-documents-content">
              {documents.map((document) => (
                <div key={document.kind}>
                  {document.kind === 'PREFERENCES' && preferencesControls}
                  <Field label={profileDocumentLabels[document.kind]}>
                    <textarea
                      value={document.markdown}
                      disabled={state !== 'idle'}
                      onChange={(event) => update(document.kind, event.target.value)}
                      rows={8}
                      spellCheck={true}
                    />
                  </Field>
                </div>
              ))}
              {error && (
                <p className="settings-request-error" role="alert">
                  {error}
                </p>
              )}
              <div className="card-actions">
                <button
                  className="primary"
                  onClick={() => void save()}
                  disabled={state !== 'idle' || !dirty}
                >
                  {state === 'saving' ? 'Saving…' : 'Save profile documents'}
                </button>
              </div>
            </div>
          </details>
        </>
      )}
    </SettingSection>
  );
}

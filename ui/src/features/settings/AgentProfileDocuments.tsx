import { useGeneralActions } from './GeneralDraft';
import { useUnsavedNavigation } from '../../app/UnsavedChanges';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../app/api';
import { Field, SettingSection } from './SettingsPrimitives';

type ProfileDocument = {
  kind: 'SOUL' | 'RULES' | 'ORIENTATION' | 'AGENT_RULES' | 'TOOLS';
  markdown: string;
};
type ProfileDraft = { documents: ProfileDocument[] };
type GlobalProfile = { useGlobalRules: boolean; useGlobalOrientation: boolean };
const profileDocumentKinds: ProfileDocument['kind'][] = [
  'SOUL',
  'RULES',
  'ORIENTATION',
  'AGENT_RULES',
  'TOOLS',
];
const profileDocumentLabels: Record<ProfileDocument['kind'], string> = {
  SOUL: 'Soul',
  RULES: 'Rules',
  ORIENTATION: 'Orientation',
  AGENT_RULES: 'Important Notes',
  TOOLS: 'Tools',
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
  // Both forms share one replacement endpoint. A guard may save both in sequence
  // before the next render, so use the latest acknowledged counterpart.
  const accepted = useRef({ documents: emptyDocuments(), globalProfile: emptyGlobalProfile() });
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
    setGlobalProfile(emptyGlobalProfile());
    request<{
      documents: ProfileDocument[];
      globalProfile: GlobalProfile;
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
        setDocuments(loaded);
        setBaseline({ documents: loaded });
        accepted.current = {
          documents: loaded,
          globalProfile: {
            useGlobalRules: result.globalProfile?.useGlobalRules === true,
            useGlobalOrientation: result.globalProfile?.useGlobalOrientation === true,
          },
        };
        setGlobalProfile(accepted.current.globalProfile);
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
      if (requestVersion.current !== version) return false;
      accepted.current = { ...draft, globalProfile: nextGlobalProfile };
      return true;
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
  const draft = { documents };
  const dirty = baseline !== null && JSON.stringify(draft) !== JSON.stringify(baseline);
  const save = async () => {
    if (state !== 'idle' || !dirty) return false;
    const snapshot = draft;
    if (!(await persist(snapshot, accepted.current.globalProfile))) return false;
    setBaseline(snapshot);
    return true;
  };
  const actions = useGeneralActions({
    dirty: state !== 'loading' && state !== 'error' && dirty,
    busy: state === 'saving',
    save,
    discard: () => {
      if (!baseline) return;
      setDocuments(baseline.documents);
      setError('');
    },
  });
  const globalActions = useGeneralActions({
    dirty:
      !!baseline &&
      JSON.stringify(globalProfile) !== JSON.stringify(accepted.current.globalProfile),
    busy: state === 'saving',
    save: () => persist({ documents: accepted.current.documents }, globalProfile),
    discard: () => {
      setGlobalProfile(accepted.current.globalProfile);
      setError('');
    },
  });
  const updateGlobalProfile = (key: keyof GlobalProfile, checked: boolean) =>
    setGlobalProfile((current) => ({ ...current, [key]: checked }));
  const update = (kind: ProfileDocument['kind'], markdown: string) =>
    setDocuments((current) =>
      current.map((item) => (item.kind === kind ? { ...item, markdown } : item)),
    );
  const globalControls = (
    <fieldset className="profile-global-controls" disabled={state !== 'idle'}>
      <legend>Global documents</legend>
      <label>
        <input
          type="checkbox"
          checked={globalProfile.useGlobalRules}
          onChange={(event) => updateGlobalProfile('useGlobalRules', event.target.checked)}
        />
        <span>
          <strong>Include Global Rules</strong>
          <small>
            {globalProfile.useGlobalRules
              ? 'Global Rules first, then this agent’s Rules.'
              : 'Use only this agent’s Rules.'}
          </small>
        </span>
      </label>
      <label>
        <input
          type="checkbox"
          checked={globalProfile.useGlobalOrientation}
          onChange={(event) => updateGlobalProfile('useGlobalOrientation', event.target.checked)}
        />
        <span>
          <strong>Include Global Orientation</strong>
          <small>
            {globalProfile.useGlobalOrientation
              ? 'Global Orientation first, then this agent’s Orientation.'
              : 'Use only this agent’s Orientation.'}
          </small>
        </span>
      </label>
      {globalActions}
    </fieldset>
  );

  if (overflowTarget) {
    const selected = documents.find((document) => document.kind === selectedKind) ?? documents[0];
    const overflow = (
      <div className="settings-overflow-content profile-document-overflow">
        <SettingSection title={profileDocumentLabels[selected.kind]}>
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
          <div className="card-actions">{actions}</div>
        </SettingSection>
      </div>
    );
    return (
      <>
        <SettingSection title="Profile documents">
          {state === 'error' && (
            <button
              type="button"
              className="secondary"
              onClick={() => setRetry((value) => value + 1)}
            >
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
        <button type="button" className="secondary" onClick={() => setRetry((value) => value + 1)}>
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
              <div className="card-actions">{actions}</div>
            </div>
          </details>
        </>
      )}
    </SettingSection>
  );
}

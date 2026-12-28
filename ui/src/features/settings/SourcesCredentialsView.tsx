import { useGeneralActions } from './GeneralDraft';
import { useUnsavedNavigation } from '../../app/UnsavedChanges';
import { useState } from 'react';
import type { useModsManagement } from './useModsManagement';
import { createPortal } from 'react-dom';
import { Field } from './SettingsPrimitives';
import { formatDuration } from './useAutomaticChecks';
import type { ModRecord, ModSource, SecretReference } from './modManagementApi';

function UnavailableMetadata({ item }: { item: SecretReference }) {
  const fields = (['username', 'url', 'service'] as const)
    .filter((field) => item.unavailableMetadata?.[field] === 'over_budget')
    .map((field) => (field === 'url' ? 'URL' : field));
  return fields.length ? (
    <small className="credential-unavailable">Unavailable (size limit): {fields.join(', ')}</small>
  ) : null;
}

function formatCheckedTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString();
}

function sourceModName(source: ModSource, mods: ModRecord[]) {
  return mods.find((mod) => mod.source === source.url)?.name || 'Undiscovered mod';
}

export function SourcesCredentialsView({
  model,
  overflowTarget,
}: {
  model: Pick<
    ReturnType<typeof useModsManagement>,
    | 'selectSource'
    | 'state'
    | 'sourceUrl'
    | 'setSourceUrl'
    | 'selectedSourceId'
    | 'setSelectedSourceId'
    | 'sourceUsername'
    | 'setSourceUsername'
    | 'secretReferences'
    | 'selectedSecretReference'
    | 'setSelectedSecretReference'
    | 'credentialPage'
    | 'pagingSupported'
    | 'advanceCredentialPage'
    | 'credentialPickerOpen'
    | 'setCredentialPickerOpen'
    | 'credentialQuery'
    | 'setCredentialQuery'
    | 'activeCredentialIndex'
    | 'setActiveCredentialIndex'
    | 'credentialPickerRef'
    | 'credentialSearchRef'
    | 'sourceSecretRef'
    | 'busy'
    | 'error'
    | 'selectedSource'
    | 'sourceRefresh'
    | 'rankedSecretReferences'
    | 'visibleSecretReferences'
    | 'showMoreCredentials'
    | 'chooseSecretReference'
    | 'openCredentialPicker'
    | 'credentialPickerKeyDown'
    | 'refreshSources'
    | 'run'
    | 'removeStoredCredential'
    | 'addSource'
  >;
  overflowTarget?: HTMLElement | null;
}) {
  const {
    selectSource,
    state,
    sourceUrl,
    setSourceUrl,
    selectedSourceId,
    setSelectedSourceId,
    sourceUsername,
    setSourceUsername,
    secretReferences,
    selectedSecretReference,
    setSelectedSecretReference,
    credentialPage,
    pagingSupported,
    advanceCredentialPage,
    credentialPickerOpen,
    setCredentialPickerOpen,
    credentialQuery,
    setCredentialQuery,
    activeCredentialIndex,
    setActiveCredentialIndex,
    credentialPickerRef,
    credentialSearchRef,
    sourceSecretRef,
    busy,
    selectedSource,
    sourceRefresh,
    rankedSecretReferences,
    visibleSecretReferences,
    showMoreCredentials,
    chooseSecretReference,
    openCredentialPicker,
    credentialPickerKeyDown,
    run,
    removeStoredCredential,
    addSource,
  } = model;
  const navigate = useUnsavedNavigation();
  const [typedSecret, setTypedSecret] = useState(false);
  const dirty = Boolean(
    (!selectedSource && sourceUrl) || sourceUsername || typedSecret || selectedSecretReference,
  );
  const actions = useGeneralActions(
    {
      dirty,
      busy: busy !== null,
      save: async () => {
        if (!(await addSource())) return false;
        setTypedSecret(false);
        return true;
      },
      discard: () => {
        setSourceUrl(selectedSource?.url ?? '');
        setSourceUsername(undefined);
        setSelectedSecretReference(null);
        setTypedSecret(false);
        if (sourceSecretRef.current) sourceSecretRef.current.value = '';
      },
    },
    !selectedSource && !sourceUrl.trim(),
  );
  const refreshSourcesAction = (label: string) => (
    <button
      className="secondary"
      type="button"
      disabled={busy !== null}
      onClick={() => navigate(model.refreshSources)}
    >
      {busy === 'refresh' ? 'Refreshing…' : label}
    </button>
  );

  const sourceInventoryContents =
    state.sources.length === 0 ? (
      <p className="settings-empty">No custom sources configured.</p>
    ) : (
      <div className="memory-connection-list">
        {state.sources.map((source: ModSource) => (
          <article className="memory-connection" key={source.id}>
            <button
              type="button"
              className="memory-connection-select"
              aria-label={`Edit ${sourceModName(source, state.mods)}`}
              aria-pressed={source.id === selectedSourceId}
              onClick={() => {
                navigate(() => selectSource(source));
              }}
            >
              <strong>{sourceModName(source, state.mods)}</strong>
              <small>
                {source.status || 'Unknown'}
                {source.lastCheckedAt
                  ? ` · Checked ${formatCheckedTime(source.lastCheckedAt)}`
                  : ''}
                {source.error ? ` · ${source.error}` : ''}
              </small>
            </button>
            <div className="memory-connection-actions">
              <button
                className="danger memory-edit"
                type="button"
                disabled={busy !== null || dirty}
                onClick={() =>
                  void run(
                    source.id,
                    `/api/mod-management/sources/${encodeURIComponent(source.id)}`,
                    { method: 'DELETE' },
                    () => {
                      if (source.id === selectedSourceId) {
                        setSelectedSourceId(null);
                        setSourceUrl('');
                        setSourceUsername(undefined);
                        setSelectedSecretReference(null);
                        if (sourceSecretRef.current) sourceSecretRef.current.value = '';
                      }
                    },
                  )
                }
              >
                Remove
              </button>
            </div>
          </article>
        ))}
      </div>
    );
  const sourceInventory = overflowTarget ? (
    <div
      className="settings-overflow-content memory-saved mod-source-inventory"
      aria-label="Configured mod sources"
    >
      {sourceInventoryContents}
    </div>
  ) : (
    <details className="memory-saved saved-accordion mod-source-inventory" open>
      <summary>
        <h3>Configured sources</h3>
        <span>{state.sources.length}</span>
      </summary>
      {sourceInventoryContents}
    </details>
  );
  const sourceConfiguration = (
    <section
      className="setting-section mod-source-configuration"
      aria-labelledby="mod-sources-heading"
    >
      <h2 id="mod-sources-heading">{selectedSource ? 'Selected mod source' : 'Mod sources'}</h2>
      <p className="settings-description">
        {selectedSource
          ? 'Recheck this source or replace its HTTPS credentials. The repository URL cannot be changed in place; remove it and add a new source to change the URL.'
          : 'Add a Git repository URL (HTTP(S), ssh://, or scp-style SSH). Core discovers version-tagged releases containing burrow.mod.json.'}
      </p>
      <p className="settings-help" role="status">
        {sourceRefresh.refreshing
          ? 'Checking configured sources now…'
          : sourceRefresh.enabled
            ? `Background source checks are active${sourceRefresh.intervalMs ? ` · every ${formatDuration(sourceRefresh.intervalMs)}` : ''}${sourceRefresh.failures ? ` · ${sourceRefresh.failures} consecutive failed refresh${sourceRefresh.failures === 1 ? '' : 'es'}` : ''}.`
            : 'Background source checks are disabled.'}
      </p>
      <Field label="Git repository URL">
        <input
          disabled={busy !== null}
          value={selectedSource?.url ?? sourceUrl}
          readOnly={!!selectedSource}
          onChange={(event) => setSourceUrl(event.target.value)}
          placeholder="https://git.example.com/team/mod.git"
        />
      </Field>
      <Field label="Private repository username (optional)">
        <input
          disabled={busy !== null}
          value={sourceUsername}
          onChange={(event) => setSourceUsername(event.target.value)}
          autoComplete="off"
        />
      </Field>
      {selectedSource?.credential?.configured && !selectedSecretReference && (
        <div className="credential-configured" role="status">
          <span className="credential-configured-icon" aria-hidden="true">
            🔒
          </span>
          <span>
            <strong>Stored credential configured</strong>
            <small>Leave the password or token empty to keep using it.</small>
          </span>
          <button
            className="danger"
            type="button"
            aria-label="Remove stored credential"
            disabled={busy !== null}
            onClick={() => navigate(() => void removeStoredCredential())}
          >
            {busy === 'source-credential' ? 'Removing…' : 'Remove'}
          </button>
        </div>
      )}
      <div className="credential-picker" ref={credentialPickerRef}>
        <div className="field">
          <label htmlFor="mod-source-secret">Password or access token (optional)</label>
          <div className="credential-entry">
            <input
              disabled={busy !== null}
              id="mod-source-secret"
              ref={sourceSecretRef}
              type="password"
              autoComplete="new-password"
              placeholder={
                selectedSecretReference
                  ? 'Stored credential selected'
                  : 'Paste a credential or type {{gss:…}}'
              }
              onChange={(event) => {
                setTypedSecret(Boolean(event.target.value));
                const exact =
                  secretReferences.find((item) => item.reference === event.target.value) || null;
                setSelectedSecretReference(exact);
                if (event.target.value === '{{') openCredentialPicker();
              }}
            />
            <button
              className="credential-browse"
              type="button"
              disabled={busy !== null}
              aria-label="Browse stored credentials"
              aria-expanded={credentialPickerOpen}
              aria-controls={credentialPickerOpen ? 'mod-source-credentials' : undefined}
              onClick={() =>
                credentialPickerOpen ? setCredentialPickerOpen(false) : openCredentialPicker()
              }
            >
              Browse
            </button>
          </div>
        </div>
        {selectedSecretReference && (
          <div
            className="credential-selection"
            role="status"
            title={selectedSecretReference.reference}
          >
            <span aria-hidden="true">🔒</span>
            <span>
              <strong>{selectedSecretReference.label}</strong>
              <UnavailableMetadata item={selectedSecretReference} />
              <small>
                {[selectedSecretReference.service, selectedSecretReference.username]
                  .filter(Boolean)
                  .join(' · ') || 'Stored credential'}
              </small>
            </span>
            <button
              type="button"
              disabled={busy !== null}
              aria-label={`Clear ${selectedSecretReference.label}`}
              onClick={() => {
                setSelectedSecretReference(null);
                if (sourceSecretRef.current) {
                  setTypedSecret(false);
                  sourceSecretRef.current.value = '';
                  sourceSecretRef.current.focus();
                }
              }}
            >
              ×
            </button>
          </div>
        )}
        {credentialPickerOpen && (
          <div className="credential-picker-panel">
            <input
              ref={credentialSearchRef}
              className="credential-search"
              type="search"
              role="combobox"
              aria-label="Search stored credentials"
              aria-autocomplete="list"
              aria-expanded="true"
              aria-controls="mod-source-credentials"
              aria-activedescendant={
                visibleSecretReferences.length
                  ? `mod-source-credential-${activeCredentialIndex}`
                  : undefined
              }
              value={credentialQuery}
              onChange={(event) => setCredentialQuery(event.target.value)}
              onKeyDown={credentialPickerKeyDown}
              placeholder="Search credentials"
            />
            <div
              id="mod-source-credentials"
              className="credential-options"
              role="listbox"
              aria-label="Stored credentials"
            >
              {visibleSecretReferences.map((item, index) => (
                <button
                  type="button"
                  role="option"
                  tabIndex={-1}
                  id={`mod-source-credential-${index}`}
                  aria-selected={selectedSecretReference?.reference === item.reference}
                  className={activeCredentialIndex === index ? 'active' : ''}
                  key={item.reference}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveCredentialIndex(index)}
                  onClick={() => {
                    if (busy === null) chooseSecretReference(item);
                  }}
                >
                  <span aria-hidden="true">🔒</span>
                  <span>
                    <strong>{item.label}</strong>
                    <UnavailableMetadata item={item} />
                    <small>
                      {[item.service, item.username, item.type].filter(Boolean).join(' · ')}
                    </small>
                  </span>
                </button>
              ))}
            </div>
            <p className="credential-empty" role="status">
              {!pagingSupported
                ? 'Stored credential discovery unavailable on this Core.'
                : credentialPage.error === 'stale'
                  ? 'Credential list changed or expired. Start again to refresh your choices.'
                  : credentialPage.loading && !credentialPage.loaded
                    ? 'Loading stored credentials…'
                    : !credentialPage.loaded
                      ? 'Stored credentials unavailable.'
                      : credentialPage.nextCursor !== null
                        ? `${visibleSecretReferences.length === 0 ? 'No matches yet. ' : ''}Search covers ${secretReferences.length.toLocaleString()} loaded references only. More available.${credentialPage.error ? ' Could not load the next page.' : credentialPage.loading ? ' Loading…' : ''}`
                        : secretReferences.length === 0
                          ? 'No stored credentials available.'
                          : visibleSecretReferences.length === 0
                            ? 'No compatible credentials match. All references searched.'
                            : secretReferences.length === 1
                              ? 'Searched the only stored reference.'
                              : `All ${secretReferences.length.toLocaleString()} references searched.`}
            </p>
            {rankedSecretReferences.length > visibleSecretReferences.length && (
              <div className="credential-limit">
                <span>
                  Showing {visibleSecretReferences.length} of {rankedSecretReferences.length}.
                </span>{' '}
                <button type="button" onClick={showMoreCredentials}>
                  Show more loaded matches
                </button>
              </div>
            )}
            {(!pagingSupported || credentialPage.error || credentialPage.nextCursor !== null) && (
              <div className="credential-limit">
                <button
                  type="button"
                  disabled={credentialPage.loading}
                  onClick={advanceCredentialPage}
                >
                  {credentialPage.error === 'stale'
                    ? 'Start again'
                    : !pagingSupported
                      ? 'Check again'
                      : credentialPage.error
                        ? 'Retry'
                        : credentialPage.loading
                          ? 'Loading…'
                          : 'Load more references'}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <p className="settings-help">
        Public repositories need only a URL. Credentials are for HTTPS Git repositories only.
        Stored-secret references are resolved only by Core; the browser never receives their values.
        For SSH, configure keys and host trust on the Core service account.
      </p>
      <div className="model-actions">
        {refreshSourcesAction('Refresh sources')}
        {selectedSource && (
          <button type="button" disabled={busy !== null || dirty} onClick={() => void addSource()}>
            Recheck source
          </button>
        )}
        {actions}
      </div>
    </section>
  );

  return (
    <>
      {sourceConfiguration}
      {!overflowTarget && sourceInventory}
      {overflowTarget && createPortal(sourceInventory, overflowTarget)}
    </>
  );
}

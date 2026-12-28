import type { useModsManagement } from './useModsManagement';
import { useGeneralActions } from './GeneralDraft';
import { useUnsavedNavigation } from '../../app/UnsavedChanges';
import { useState, useId } from 'react';
import { createPortal } from 'react-dom';
import type { ModRecord } from './modManagementApi';
function statusLabel(mod: ModRecord, available: string) {
  if (mod.status === 'failed') return 'Installed · Failed to load';
  if (mod.status !== 'installed') return available;
  return mod.enabled ? 'Installed · Enabled' : 'Installed · Disabled';
}

function actionLabel(mod: ModRecord) {
  if (mod.status !== 'installed' && mod.status !== 'failed') return 'Install';
  return mod.version && mod.latestVersion && mod.updateAvailable === true ? 'Update' : 'Reinstall';
}

export function InstalledModsView({
  model,
  overflowTarget,
}: {
  model: Pick<
    ReturnType<typeof useModsManagement>,
    | 'state'
    | 'selectedModId'
    | 'setSelectedModId'
    | 'busy'
    | 'selectedMod'
    | 'refreshSources'
    | 'autoUpdateError'
    | 'changeAutoUpdate'
    | 'install'
    | 'lifecycle'
  >;
  overflowTarget?: HTMLElement | null;
}) {
  const { state, selectedModId, setSelectedModId, busy, selectedMod, install, lifecycle } = model;
  const autoUpdateReasonId = useId();
  const autoUpdateOn = selectedMod?.autoUpdateEnabled === true;
  const navigate = useUnsavedNavigation();
  const [pending, setPending] = useState<boolean>();
  const actions = useGeneralActions({
    dirty: pending !== undefined,
    busy: busy !== null,
    discard: () => setPending(undefined),
    save: async () => {
      if (
        !selectedMod ||
        pending === undefined ||
        !(await model.changeAutoUpdate(selectedMod, pending))
      )
        return false;
      setPending(undefined);
      return true;
    },
  });
  const autoUpdateAvailable = selectedMod?.autoUpdateAvailable === true;
  const issue =
    typeof selectedMod?.autoUpdateReason === 'string' ? selectedMod.autoUpdateReason : undefined;
  const showAutoUpdate =
    (selectedMod?.status === 'installed' || selectedMod?.status === 'failed') &&
    (typeof selectedMod.autoUpdateAvailable === 'boolean' || autoUpdateOn || Boolean(issue));
  const autoUpdateReason =
    issue === 'mod_auto_update_approval_required'
      ? 'Automatic update paused. The new version requests system permissions. Review them before updating.'
      : issue === 'mod_auto_update_incompatible'
        ? 'The installed mod could not be updated automatically. Check the source and update manually.'
        : issue ||
          (!autoUpdateAvailable ? 'Automatic updates are unavailable for this mod.' : undefined);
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

  const modInventoryContents =
    state.mods.length === 0 ? (
      <p className="settings-empty">No mods found. Add a source in Mod sources.</p>
    ) : (
      <div className="memory-connection-list">
        {state.mods.map((mod) => (
          <article className="memory-connection" key={mod.id}>
            <button
              type="button"
              className="memory-connection-select"
              aria-label={`Manage ${mod.name}`}
              aria-pressed={mod.id === selectedModId}
              disabled={busy !== null}
              onClick={() => mod.id !== selectedModId && navigate(() => setSelectedModId(mod.id))}
            >
              <strong>
                {mod.name}
                {mod.system && <span className="mod-system-badge">System</span>}
              </strong>
              <small>
                {statusLabel(mod, 'Available')}
                {mod.version ? ` · Installed ${mod.version}` : ''}
                {mod.runningVersion ? ` · Running ${mod.runningVersion}` : ''}
                {mod.managedSkillVersion ? ` · Managed skill ${mod.managedSkillVersion}` : ''}
              </small>
            </button>
          </article>
        ))}
      </div>
    );
  const modInventory = overflowTarget ? (
    <div className="settings-overflow-content memory-saved" aria-label="Mod catalog">
      {modInventoryContents}
    </div>
  ) : (
    <details className="memory-saved saved-accordion" open>
      <summary>
        <h3>Mod catalog</h3>
        <span>{state.mods.length}</span>
      </summary>
      {modInventoryContents}
    </details>
  );

  const modConfiguration = (
    <section className="setting-section mod-configuration" aria-labelledby="selected-mod-heading">
      <h2 id="selected-mod-heading">{selectedMod ? selectedMod.name : 'Mod details'}</h2>
      <div className="setting-actions">{refreshSourcesAction('Refresh catalog')}</div>
      {selectedMod ? (
        <>
          <dl className="settings-metadata">
            <div>
              <dt>Mod ID</dt>
              <dd>
                <output aria-label="Mod ID">{selectedMod.id}</output>
              </dd>
            </div>
            <div>
              <dt>Installed version</dt>
              <dd>
                <output aria-label="Installed version">
                  {selectedMod.status === 'installed' || selectedMod.status === 'failed'
                    ? selectedMod.version || 'Unknown'
                    : 'Not installed'}
                </output>
              </dd>
            </div>
            <div>
              <dt>Running version</dt>
              <dd>
                <output aria-label="Running version">
                  {selectedMod.enabled && selectedMod.status !== 'failed'
                    ? selectedMod.runningVersion || 'Unavailable'
                    : 'Not running'}
                </output>
              </dd>
            </div>
            <div>
              <dt>Latest source version</dt>
              <dd>
                <output aria-label="Latest source version">
                  {selectedMod.latestVersion || 'Unknown'}
                </output>
              </dd>
            </div>
          </dl>
          <p className="settings-description">
            {statusLabel(selectedMod, 'Available from a configured source')}
            {selectedMod.reason ? ` · ${selectedMod.reason}` : ''}
          </p>
          <p className="settings-help">
            All mods, including system mods, start disabled until you explicitly enable them in
            Settings → Mods → Installed mods. Updates and reinstalls preserve the current enabled or
            disabled state.
          </p>
          {selectedMod.status === 'installed' && selectedMod.enabled === false && (
            <p className="settings-help">
              This mod is disabled. Choose Enable to activate it; installation alone does not enable
              it.
            </p>
          )}
          {showAutoUpdate && (
            <div>
              <label className="settings-checkbox-row">
                <input
                  type="checkbox"
                  role="switch"
                  checked={pending ?? autoUpdateOn}
                  disabled={busy !== null || (!autoUpdateAvailable && !autoUpdateOn)}
                  aria-describedby={autoUpdateReason ? autoUpdateReasonId : undefined}
                  onChange={(event) =>
                    setPending(
                      event.target.checked === autoUpdateOn ? undefined : event.target.checked,
                    )
                  }
                />
                <span>Update automatically</span>
              </label>
              {actions}
              {autoUpdateReason && (
                <p className="settings-auth-warning" id={autoUpdateReasonId} role="status">
                  {autoUpdateReason}
                </p>
              )}
              {busy === `auto-update:${selectedMod.id}` && (
                <p className="settings-help" role="status">
                  Saving automatic updates…
                </p>
              )}
              {pending !== undefined && model.autoUpdateError?.id === selectedMod.id && (
                <p className="settings-request-error" role="alert">
                  {model.autoUpdateError.message}
                </p>
              )}
            </div>
          )}
          <div className="model-actions">
            {selectedMod.status === 'installed' && (
              <button
                className="danger"
                type="button"
                disabled={busy !== null}
                onClick={() => navigate(() => lifecycle(selectedMod, 'uninstall'))}
              >
                {busy === selectedMod.id ? 'Working…' : 'Uninstall'}
              </button>
            )}
            {selectedMod.status === 'installed' && (
              <button
                className="secondary"
                type="button"
                disabled={busy !== null}
                onClick={() =>
                  navigate(() => lifecycle(selectedMod, selectedMod.enabled ? 'disable' : 'enable'))
                }
              >
                {busy === selectedMod.id ? 'Working…' : selectedMod.enabled ? 'Disable' : 'Enable'}
              </button>
            )}
            <button
              className={selectedMod.status === 'installed' ? 'secondary' : 'primary'}
              type="button"
              disabled={busy !== null || selectedMod.canInstall === false}
              onClick={() => navigate(() => install(selectedMod))}
            >
              {busy === selectedMod.id ? 'Working…' : actionLabel(selectedMod)}
            </button>
          </div>
        </>
      ) : (
        <p className="settings-empty">Select a mod from the catalog to manage it.</p>
      )}
    </section>
  );

  return (
    <>
      {modConfiguration}
      {!overflowTarget && modInventory}
      {overflowTarget && createPortal(modInventory, overflowTarget)}
    </>
  );
}

import { useLocalDraft } from './GeneralDraft';
import { antigravityGroups } from '../../app/antigravityUsage';
import {
  isAntigravityGroupHidden,
  writeAccountRailPreferences,
} from '../../app/accountOrderStorage';
import type { SavedProvider } from '../../app/types';
import { useAccountRailPreferences } from '../../app/useAccountRailPreferences';
import { mergeVisibleOrder } from '../../app/useAgentRailPreferences';
import { oauthAccounts, orderAccountStatusCards } from '../panels/AccountStatus';
import { RailOrderList } from './RailOrderList';
import { SettingSection } from './SettingsPrimitives';
import './accountRailSettings.css';

export function AccountRailSettings({ providers }: { providers: SavedProvider[] }) {
  const [preferences, update, actions] = useLocalDraft(
    useAccountRailPreferences(),
    writeAccountRailPreferences,
  );
  const { order, hiddenIds, hiddenAntigravityGroups = [] } = preferences;
  const accounts = orderAccountStatusCards(
    oauthAccounts(providers).map(({ provider, vendor }) => ({
      id: provider.id,
      name: provider.provider || vendor,
      vendor,
    })),
    order,
  );

  return (
    <SettingSection title="Account panel options">
      {accounts.length ? (
        <>
          <p className="hint">Visibility and order apply to Accounts and Accounts V2.</p>
          {accounts.length > 1 && (
            <p className="hint">Drag to reorder, or focus a row and press Alt+Up or Alt+Down.</p>
          )}
          <RailOrderList
            label="Accounts"
            className="account-rail-settings-list"
            items={accounts}
            onReorder={(ids) =>
              update({
                ...preferences,
                order: mergeVisibleOrder(order, ids),
              })
            }
            renderItem={({ id, name, vendor }) => (
              <>
                <label className="account-rail-visibility">
                  <input
                    type="checkbox"
                    checked={!hiddenIds.includes(id)}
                    aria-label={`Show ${name}`}
                    onChange={(event) => {
                      update({
                        ...preferences,
                        hiddenIds: event.target.checked
                          ? hiddenIds.filter((hiddenId) => hiddenId !== id)
                          : [...hiddenIds, id],
                      });
                    }}
                  />
                  <span>
                    <b>{name}</b>
                    {name !== vendor && <small>{vendor}</small>}
                  </span>
                </label>
                {vendor === 'Antigravity' && (
                  <div className="account-rail-groups">
                    {antigravityGroups.map((group) => (
                      <label key={group} className="account-rail-visibility">
                        <input
                          type="checkbox"
                          aria-label={`Show ${group} for ${name}`}
                          checked={!isAntigravityGroupHidden(hiddenAntigravityGroups, id, group)}
                          onChange={(event) => {
                            update({
                              ...preferences,
                              hiddenAntigravityGroups: event.target.checked
                                ? hiddenAntigravityGroups.filter(
                                    (entry) => entry.connectionId !== id || entry.group !== group,
                                  )
                                : [...hiddenAntigravityGroups, { connectionId: id, group }],
                            });
                          }}
                        />
                        {group}
                      </label>
                    ))}
                  </div>
                )}
              </>
            )}
          />
        </>
      ) : (
        <p className="hint">No OAuth accounts connected.</p>
      )}
      {actions}
    </SettingSection>
  );
}

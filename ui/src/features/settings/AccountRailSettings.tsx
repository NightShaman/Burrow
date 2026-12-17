import { antigravityGroups } from '../../app/antigravityUsage';
import {
  isAntigravityGroupHidden,
  writeAccountRailPreferences,
} from '../../app/accountOrderStorage';
import type { SavedProvider } from '../../app/types';
import { useAccountRailPreferences } from '../../app/useAccountRailPreferences';
import { mergeVisibleOrder } from '../../app/useAgentRailPreferences';
import { oauthAccounts, orderAccountStatusCards } from '../panels/AccountStatus';
import { SettingSection } from './SettingsPrimitives';
import './accountRailSettings.css';

export function AccountRailSettings({ providers }: { providers: SavedProvider[] }) {
  const preferences = useAccountRailPreferences();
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
          <ol className="account-rail-settings-list" role="list" aria-label="Account order">
            {accounts.map(({ id, name, vendor }, index) => (
              <li key={id}>
                <label className="account-rail-visibility">
                  <input
                    type="checkbox"
                    checked={!hiddenIds.includes(id)}
                    aria-label={`Show ${name}`}
                    onChange={(event) => {
                      writeAccountRailPreferences({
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
                <label className="field account-rail-position">
                  Position
                  <select
                    aria-label={`Position for ${name}`}
                    value={index}
                    disabled={accounts.length === 1}
                    onChange={(event) => {
                      const ids = accounts.map((account) => account.id);
                      ids.splice(index, 1);
                      ids.splice(Number(event.target.value), 0, id);
                      writeAccountRailPreferences({
                        ...preferences,
                        order: mergeVisibleOrder(order, ids),
                      });
                    }}
                  >
                    {accounts.map((account, position) => (
                      <option key={account.id} value={position}>
                        {position + 1}
                      </option>
                    ))}
                  </select>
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
                            writeAccountRailPreferences({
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
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="hint">No OAuth accounts connected.</p>
      )}
    </SettingSection>
  );
}

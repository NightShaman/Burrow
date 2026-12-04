import React from 'react';
import { createRoot } from 'react-dom/client';
import { ModsSettings } from '../../src/features/settings/ModsSettings';
import { ClientBudgetsGate } from '../../src/app/ClientBudgetsGate';
import { clientBudgets, isWithinAttachmentBudget } from '../../src/app/clientBudgets';
import '../../src/app.css';
const requests: string[] = [];
window.fetch = async (input, init) => {
  const path = String(input);
  requests.push(`${init?.method ?? 'GET'} ${path}`);
  if (init?.method && init.method !== 'GET') throw new Error('Fixture forbids writes');
  if (path === '/api/client-budgets')
    return Response.json({
      clientBudgets: {
        attachmentCount: 12,
        attachmentFileBytes: 24 * 1024 * 1024,
        attachmentBatchBytes: 48 * 1024 * 1024,
      },
    });
  if (path.includes('/secret-references'))
    return Response.json({
      references: Array.from({ length: 219 }, (_, i) => ({
        reference: `{{gss:fixture-${i}/token}}`,
        label: `Credential ${String(i).padStart(3, '0')}`,
        type: 'token',
        service: 'Fixture repository',
      })),
    });
  if (path === '/api/mod-management')
    return Response.json({ mods: [], sources: [], restartRequired: false });
  throw new Error(`Unexpected fixture request ${path}`);
};
Object.assign(window, {
  clientBudgetEvidence: {
    requests,
    inspect: () => ({
      budgets: clientBudgets,
      admit20MiB: isWithinAttachmentBudget(Array(10).fill(1), 20 * 1024 * 1024),
    }),
  },
});
createRoot(document.getElementById('root')!).render(
  <ClientBudgetsGate>
    <main
      className="settings-metadata"
      style={{ width: 650, maxWidth: '100%', margin: '32px auto', padding: 20 }}
    >
      <h1>Mod sources</h1>
      <ModsSettings section="sources" />
    </main>
  </ClientBudgetsGate>,
);

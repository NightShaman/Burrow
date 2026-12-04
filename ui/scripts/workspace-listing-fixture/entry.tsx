import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { WorkspacePanel, WorkspaceRail } from '../../src/features/workspace/WorkspaceRail';
import { useWorkspaceFiles } from '../../src/features/workspace/useWorkspaceFiles';
import type { Agent } from '../../src/app/types';
import '../../src/app.css';
let fail = true;
window.fetch = async () =>
  fail
    ? new Response(JSON.stringify({ error: 'HTTP500 /private/server/path' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    : new Response(
        JSON.stringify({
          files: [
            { path: 'SOUL.md', type: 'file' },
            { path: 'garden-notes.md', type: 'file' },
          ],
          complete: true,
          nextCursor: null,
        }),
        { headers: { 'content-type': 'application/json' } },
      );
function Fixture() {
  const [selectedAgentId, setAgent] = useState('smatchet');
  const state = useWorkspaceFiles({ selectedAgentId, setTabs: () => {}, setActiveTabId: () => {} });
  const selected = { id: selectedAgentId, files: state.workspaceFiles } as Agent;
  const [opened, setOpened] = useState('');
  return (
    <main className="cockpit" data-theme="smatchet" style={{ height: '100vh' }}>
      <header className="app-header" style={{ padding: 16, display: 'flex', gap: 16 }}>
        <strong>Workspace listing — mocked HTTP 500 only</strong>
        <button
          onClick={() => {
            fail = false;
            void state.refreshWorkspaceFiles(selectedAgentId);
          }}
        >
          Recover
        </button>
        <button
          onClick={() => {
            fail = true;
            void state.refreshWorkspaceFiles(selectedAgentId).catch(() => {});
          }}
        >
          Fail refresh
        </button>
        <button onClick={() => setAgent('hatchet')}>Switch agent</button>
        <output>{opened}</output>
      </header>
      <WorkspaceRail
        collapsed={false}
        layout="top"
        topPanel="workspace"
        bottomPanel="agents"
        onExpand={() => {}}
        onCollapse={() => {}}
        onResizeSplit={() => {}}
        renderPanel={() => (
          <WorkspacePanel
            selected={selected}
            onOpenFile={(file) => setOpened(file.path)}
            listingError={state.workspaceListingError}
            listingStale={state.workspaceListingStale}
          />
        )}
      />
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<Fixture />);

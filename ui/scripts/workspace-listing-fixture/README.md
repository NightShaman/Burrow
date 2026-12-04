# Workspace listing acceptance

Build with `node scripts/workspace-listing-fixture/build.mjs`, serve using
`python3 scripts/workspace-listing-fixture/serve.py`, then open the printed port.
Uses the real hook, WorkspaceRail and WorkspacePanel. Fetch is mocked in-memory;
CSP prohibits API connections. No live writes or deployment.

Initial load simulates HTTP 500 with a private server-path error. The panel must
show only the sanitized failure, not an empty-success state or the raw error.
Recover loads two files and clears the failure. Fail refresh retains both files
and adds the stale notice; clicking a retained file echoes its path in the header.
Recover again returns the same listing and must still clear the notice.
Switch agent while failing must clear the prior tree/stale state and show only
the new agent's initial failure. Stop the fixture server after inspection.

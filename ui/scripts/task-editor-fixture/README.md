# Native Task editor + PM browser fixture

From the Burrow UI checkout, build and serve the production assets:

```sh
npm run build
BURROW_PM_ROOT=/absolute/path/to/Burrow-PM node scripts/task-editor-fixture/server.mjs
```

Open `http://127.0.0.1:38647/?task=review`. To use a separate browser host, supply a reachable `FIXTURE_HOST` (default `127.0.0.1`); use a trusted test network only. `FIXTURE_PORT` overrides the port.

- The native Review card shows saved PM handoff proof, one required-to-save question, one required-to-queue question, one optional question, and a saved pinned brief. Unpin and edit a question, then save. `GET /fixture/mutations` shows the PATCH body and resulting in-memory metadata. The handoff and unrelated metadata remain unchanged.
- On Board, create a task. An empty mandatory answer prevents saving; the queue-only answer may be empty. The POST sends `metadata`, not `metadataPatch`.
- `POST /fixture/fail-state` makes PM's state route fail. Reopen the editor. Saving with no acknowledgement fails; selecting **Continue without PM fields** lets native edits save without Mod metadata. Restart the fixture to reset it.
- `POST /fixture/no-mod` hides the Mod from discovery. After reload, Tasks returns to the unmodified Board with no Mod fields.

This fixture uses the real PM UI and Mod handlers with fixture context plus mock Core HTTP routes. No production APIs, installation, live card changes, or PostgreSQL semantics are tested by the fixture.

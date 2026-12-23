# Conversation UI acceptance fixture

From the UI checkout, start `npm run dev -- --port 5186`, then run
`node scripts/conversation-ui-fixture/headless.mjs 5186`. This mounts the real App with a
synthetic in-browser API and uses a disposable Chromium profile. It checks restoration of
both rails in both saved states, stable draft/scroll, room and participant model scope,
and room project selection. It also checks keyboard access to the Group Chat tab, room
selection, inline creation and membership, and cancel/confirm deletion. Desktop, tablet,
and narrow viewport cases check equal tab widths, active styling, and no horizontal rail
overflow; narrow cases also exercise long room and participant names. It does not exercise a running Core or any model provider.

The `?groupLayout` fixture checks that seven rooms and eight participants fit
without nested scrolling on a tall desktop rail (with an active room), that a
short rail scrolls as one surface, and that keyboard focus reaches Cancel.

The `?persistent` fixture case also checks capability gating, the four-hour default,
retained effort, private session and group participant isolation, direct keyboard entry
and −/+ stepping for whole-hour durations (1–24), and exact addressed Extend requests
with a Core-acknowledged countdown at desktop and narrow widths.

The `?residents` case checks a mod-owned participant without a default connection:
room-member-only model and effort save/reset, no Persistent Mode even on a capable
model, and native run Extend while the resident is selected. It also checks no write
to another member or room, no fallback when membership or A2A eligibility changes,
restoration when A2A returns, and long active room names at 390px and in the
accessibility tree.

The `?groupActivity` case renders two concurrent workers and eight queued runs,
then drives room change events through streaming and completion. It verifies
message counts, the compact status, reader position and active/idle reloads at
1366 and 390 pixels. Only the synthetic API is used.

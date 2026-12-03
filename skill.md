---
name: pulsecheck-builder
description: Builds and verifies the PulseCheck live-feedback app (session join codes, "I'm lost"/"Got it" signals, a 2-minute rolling confusion meter, and live polls). Use when asked to build, extend, debug, or test PulseCheck or any real-time audience-feedback tool for workshops.
---

# PulseCheck Builder

> Place at `.agent/skills/pulsecheck-builder/SKILL.md` (rename this file to `SKILL.md`).

## When to use
Use this skill when the task involves PulseCheck: creating sessions, attendee signals, the confusion meter, quick polls, or the stretch goals (WebSockets, anonymous questions, QR join link).

## Build procedure
Follow these phases in order. Run and verify each phase before moving on.

### Phase 1 — Project skeleton
1. `npm init -y`, install `express` and `better-sqlite3`.
2. Create `server.js`, `db.js`, `routes/`, `public/`.
3. Serve `/public` statically and mount routes under `/api`.
4. Create tables:
   - `sessions(code TEXT PRIMARY KEY, host_token TEXT, created_at INTEGER)`
   - `signals(id INTEGER PRIMARY KEY, session_code TEXT, client_id TEXT, type TEXT, created_at INTEGER)`
   - `polls(id INTEGER PRIMARY KEY, session_code TEXT, question TEXT, options TEXT, created_at INTEGER)`
   - `votes(poll_id INTEGER, client_id TEXT, option_index INTEGER, PRIMARY KEY (poll_id, client_id))`
   - Index `signals(session_code, created_at)`.

### Phase 2 — Sessions
- `POST /api/sessions` → generate a unique short code from the alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (length 5) and a random `hostToken` (`crypto.randomUUID()`). Return `{ code, hostToken }`.
- Speaker page shows the code in huge type and stores `hostToken` in `localStorage`.

### Phase 3 — Attendee signals
- `POST /api/sessions/:code/signals` with `{ clientId, type }`.
- Validate: session exists, `type` is `"lost"` or `"got_it"`, `clientId` is a non-empty string.
- Throttle: reject with 429 if the same `clientId` sent a signal less than 2 seconds ago.
- Attendee page: join screen (enter code) → two large buttons, brief "Sent!" feedback, `clientId` UUID persisted in `localStorage`.

### Phase 4 — KEY CHALLENGE: rolling 2-minute meter
Logic for `GET /api/sessions/:code/meter`:

```js
const METER_WINDOW_MS = 120000;
const since = Date.now() - METER_WINDOW_MS;

// Latest signal per client inside the window only
const rows = db.prepare(`
  SELECT type FROM signals s
  WHERE session_code = ? AND created_at >= ?
    AND created_at = (
      SELECT MAX(created_at) FROM signals
      WHERE session_code = s.session_code
        AND client_id = s.client_id
        AND created_at >= ?
    )
`).all(code, since, since);

const lost = rows.filter(r => r.type === 'lost').length;
const gotIt = rows.length - lost;
const total = rows.length;
const lostPercent = total ? Math.round((lost / total) * 100) : 0;
const level = lostPercent > 50 ? 'red' : lostPercent >= 25 ? 'amber' : 'green';
res.json({ lost, gotIt, total, lostPercent, level, windowSeconds: 120 });
```

Rules:
- Signals older than the window must never be counted.
- One count per client (their latest signal).
- Speaker page polls this endpoint every 2 seconds and animates a large gauge/bar with the percentage and raw counts.
- Show an empty state ("No signals in the last 2 minutes") when `total` is 0.

**Verification for this phase:** temporarily set `METER_WINDOW_MS` to 10000, send a signal, confirm it disappears after 10 seconds, then restore 120000.

### Phase 5 — Quick polls
- `POST /api/sessions/:code/polls` requires header `x-host-token` matching the session. Body `{ question, options }` with 2–6 non-empty options. Latest poll per session is the active one.
- `POST /api/polls/:id/votes` with `{ clientId, optionIndex }`; validate index range; enforce one vote per client via the primary key.
- `GET /api/polls/:id` returns `{ question, options, counts[], total }`.
- Attendee page polls for the active poll and shows option buttons; speaker page renders a live horizontal bar chart (pure CSS/SVG, no chart library needed).

### Phase 6 — Polish and README
- Friendly errors for invalid code, empty poll, network failure.
- README with run steps, route table, and decisions (vote-replacement behaviour, meter thresholds).

### Phase 7 — Stretch goals (only after phases 1–6 pass)
- **WebSockets:** add `ws`, broadcast `meter` and `poll` events to a room keyed by session code; keep REST endpoints working as a fallback.
- **Anonymous questions:** `POST /api/sessions/:code/questions`, list on the speaker page, no identity stored.
- **QR code:** render a QR for `http://<host>/attendee.html?code=<CODE>` on the speaker page, and auto-fill the code from the query string.

## Final verification (mirrors the evaluator's test)
1. Start the server and open the speaker view; note the join code.
2. Open **two attendee tabs** (use one normal and one incognito window so `clientId` values differ), join with the code.
3. Tap "I'm lost" in both → meter should show 100% lost and turn red within ~2 seconds.
4. Tap "Got it" in one tab → meter should drop to 50%.
5. Create a poll from the speaker view, vote in both tabs → bar chart updates live.
6. Try an invalid code and an invalid poll → friendly error messages, no server crash.

## Common pitfalls
- Counting every tap instead of the latest per client (inflates the meter).
- Using seconds in one place and milliseconds in another for timestamps.
- Both tabs sharing one `localStorage` `clientId` (same browser profile and origin) so they look like one person; test with incognito.
- Forgetting to escape poll text when inserting into the DOM.
- Letting stretch goals start before the core flow is verified.

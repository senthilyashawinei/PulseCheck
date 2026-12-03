# PulseCheck — Project Rules

> Place at `.agent/rules/pulsecheck.md` (workspace rule, set to **Always On**).

## Product context
PulseCheck answers one question for a workshop speaker: **"Is the room following?"**
In a hall of ~150 attendees, nobody raises a hand. Attendees tap "I'm lost" or "Got it" from their phones, and the speaker sees a live confusion meter plus quick poll results.

## Scope (build in this priority order)
1. Speaker starts a session and gets a short join code.
2. Attendees join with the code and tap **"I'm lost"** or **"Got it"** whenever they want.
3. **KEY CHALLENGE:** live confusion meter on the speaker screen that counts only taps from the **last 2 minutes**, so it reflects how the room feels *right now*.
4. Quick polls: speaker asks a multiple-choice question; answers appear as a live bar chart.
5. Stretch (only after 1–4 work end to end): WebSockets, anonymous questions, QR code for the join link.

Do not start a stretch goal until the core flow passes the acceptance test below.

## Tech stack
- Backend: Node.js (18+) + Express.
- Storage: SQLite via `better-sqlite3` (single file `pulsecheck.db`). In-memory is acceptable if SQLite blocks progress.
- Frontend: plain HTML + CSS + vanilla JS served statically from `/public` (no build step). Two pages: `speaker.html` and `attendee.html`, plus a landing page `index.html`.
- Live updates: poll every 2 seconds first. Upgrade to WebSockets only as a stretch goal, keeping the REST API intact.
- No heavy frameworks, no auth providers, no external services.

## API contract (do not rename routes)
| Method | Route | Purpose |
|---|---|---|
| POST | `/api/sessions` | Create session; returns `{ code, hostToken }` |
| POST | `/api/sessions/:code/signals` | Attendee sends `{ clientId, type: "lost" \| "got_it" }` |
| GET | `/api/sessions/:code/meter` | Returns meter for the last 2 minutes |
| POST | `/api/sessions/:code/polls` | Speaker creates poll `{ question, options[] }` (needs `hostToken`) |
| POST | `/api/polls/:id/votes` | Attendee votes `{ clientId, optionIndex }` |

Additional read endpoints are allowed if needed (e.g. `GET /api/polls/:id` for results, `GET /api/sessions/:code` to validate a join code). Keep them under `/api`.

## Business rules
- Join code: 4–6 characters, uppercase, unambiguous (no `0/O`, `1/I/L`), unique among active sessions.
- Meter window is a constant `METER_WINDOW_MS = 120000`. Never hard-code 2 minutes elsewhere.
- Meter counts only signals with `created_at >= now - METER_WINDOW_MS`. Older signals must have **zero** effect.
- Each `clientId` counts once in the window, using its **most recent** signal (so someone who taps "I'm lost" then "Got it" is counted as "Got it").
- Meter response shape: `{ lost, gotIt, total, lostPercent, level, windowSeconds }` where `level` is `"green" | "amber" | "red"` (suggested thresholds: <25% green, 25–50% amber, >50% red).
- Poll votes: one vote per `clientId` per poll; a repeat vote replaces or is rejected consistently (pick one and document it in the README).
- Speaker-only actions (creating polls) require the `hostToken` returned at session creation.
- Anonymous: never store names, emails, or IPs. `clientId` is a random UUID kept in the attendee's `localStorage`.

## Code standards
- Validate all input; return JSON errors `{ error: "message" }` with correct status codes (400, 403, 404).
- Unknown session code → 404. Never crash the server on bad input.
- Rate-limit signals per `clientId` (e.g. max 1 per 2 seconds) to stop spam.
- Keep files small and separated: `server.js`, `routes/`, `db.js`, `public/`.
- Use `async/await`, `const`/`let`, and clear function names. Comment the meter logic.
- Escape all user-provided text (poll questions/options) before rendering to prevent XSS.

## UI standards
- Attendee page: mobile-first, two huge buttons ("I'm lost" / "Got it"), instant visual confirmation after a tap, and a poll card when the speaker launches one.
- Speaker page: join code in very large type, big confusion meter (colour + percentage + counts), poll builder, live bar chart. Must be readable from the back of a hall.
- Colour is never the only signal; always show the numbers too.

## Testing and acceptance
The evaluator will: open the speaker view and **two attendee tabs**, tap "I'm lost" in both, watch the meter rise, then run a quick poll. Before declaring done, verify:
- [ ] Session creates and shows a join code.
- [ ] Two separate attendee tabs join with that code.
- [ ] Both tap "I'm lost" → meter rises within ~2 seconds.
- [ ] A signal older than 2 minutes drops out of the meter.
- [ ] Poll created, both attendees vote, bar chart updates.
- [ ] Invalid code and invalid input show friendly errors.

## Workflow
- Make small, working increments; run the app after each feature.
- Maintain a `README.md` with setup (`npm install`, `npm start`), routes, and design decisions.
- Do not add dependencies without a clear reason.

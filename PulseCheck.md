# PulseCheck

PulseCheck is a lightweight, real-time workshop audience feedback app answering one question for a speaker: **"Is the room following?"**

Attendees join from their phones with a short 5-character code and tap **"I'm lost"** or **"Got it"** anonymously. The speaker sees a rolling **2-minute confusion meter** plus live multiple-choice poll results.

## Setup & Run

```bash
npm install
npm start
```

By default, PulseCheck runs at `http://localhost:3000` (configurable via `PORT`).

To run the automated verification suite (including session creation, deduplicated rolling meter, 2-minute expiry check, polls, vote replacement, and error handling):

```bash
npm test
```

## Pages

- `/` (`public/index.html`) — Landing page to start a speaker session or join as an attendee.
- `/speaker.html` (`public/speaker.html`) — Projector-ready speaker dashboard with large join code, live 2-minute confusion meter, poll builder, and live horizontal bar chart.
- `/attendee.html` (`public/attendee.html`) — Mobile-first attendee view with huge **"I'm lost"** / **"Got it"** buttons and live poll voting (supports `?code=XXXXX`).

## API Routes

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/sessions` | Create a session; returns `{ code, hostToken }` |
| `GET` | `/api/sessions/:code` | Validate join code and fetch latest active poll |
| `POST` | `/api/sessions/:code/signals` | Record `{ clientId, type: "lost" \| "got_it" }` (rate-limited to 1 tap / 2s per client) |
| `GET` | `/api/sessions/:code/meter` | Return rolling confusion meter over `METER_WINDOW_MS` |
| `POST` | `/api/sessions/:code/polls` | Create poll `{ question, options }` (requires `x-host-token` header) |
| `GET` | `/api/polls/:id` | Fetch poll question, options, counts, and total votes |
| `POST` | `/api/polls/:id/votes` | Submit `{ clientId, optionIndex }` |

## Design Decisions

- **SQLite storage via `node:sqlite`**: Uses Node's built-in `node:sqlite` (`DatabaseSync`) backed by `pulsecheck.db` so SQLite persistence works on Node 22.5+/26 without requiring C++ build tools (`better-sqlite3` native compilation).
- **Rolling 2-minute meter (`METER_WINDOW_MS = 120000`)**: Only signals with `created_at >= Date.now() - METER_WINDOW_MS` are counted. Within that window, each `clientId` counts once using its **most recent** signal so switching from `"lost"` to `"got_it"` updates the room state immediately without double-counting.
- **Meter thresholds**:
  - `green`: `lostPercent < 25`
  - `amber`: `25 <= lostPercent <= 50`
  - `red`: `lostPercent > 50`
- **Poll vote replacement**: Enforced via `PRIMARY KEY (poll_id, client_id)` with `ON CONFLICT DO UPDATE`. Each attendee gets one vote per poll, and tapping a different option replaces their previous choice cleanly.
- **Anonymity**: No names, emails, or IP addresses are stored. Each attendee generates a random UUID `clientId` in `localStorage`.
- **XSS safety**: All user-provided poll questions and options are HTML-escaped before rendering in the DOM.

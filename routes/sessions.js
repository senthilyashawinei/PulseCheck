const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { formatPoll } = require('./polls');

const router = express.Router();

// Rolling window for the live confusion meter (2 minutes in milliseconds).
const METER_WINDOW_MS = Number(process.env.METER_WINDOW_MS || 120000);
const SIGNAL_COOLDOWN_MS = 2000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 5;

function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase();
}

function generateJoinCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    const idx = crypto.randomInt(0, CODE_ALPHABET.length);
    code += CODE_ALPHABET[idx];
  }
  return code;
}

function findSession(code) {
  return db.prepare('SELECT code, host_token, created_at FROM sessions WHERE code = ?').get(code);
}

// POST /api/sessions — Create a new workshop session
router.post('/', (req, res) => {
  let code = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = generateJoinCode();
    if (!findSession(candidate)) {
      code = candidate;
      break;
    }
  }
  if (!code) {
    return res.status(500).json({ error: 'Could not allocate a unique session code. Please retry.' });
  }

  const hostToken = crypto.randomUUID();
  const createdAt = Date.now();

  db.prepare('INSERT INTO sessions (code, host_token, created_at) VALUES (?, ?, ?)').run(
    code,
    hostToken,
    createdAt
  );

  return res.status(201).json({ code, hostToken });
});

// GET /api/sessions/:code — Validate join code and return latest active poll (if any)
router.get('/:code', (req, res) => {
  const code = normalizeCode(req.params.code);
  const session = findSession(code);
  if (!session) {
    return res.status(404).json({ error: 'Session not found. Check the join code and try again.' });
  }

  const latestPoll = db
    .prepare('SELECT id, session_code, question, options, created_at FROM polls WHERE session_code = ? ORDER BY id DESC LIMIT 1')
    .get(code);

  return res.json({
    code: session.code,
    createdAt: session.created_at,
    activePoll: latestPoll ? formatPoll(latestPoll) : null
  });
});

// POST /api/sessions/:code/signals — Record an attendee "lost" or "got_it" tap
router.post('/:code/signals', (req, res) => {
  const code = normalizeCode(req.params.code);
  const session = findSession(code);
  if (!session) {
    return res.status(404).json({ error: 'Session not found.' });
  }

  const { clientId, type } = req.body || {};
  if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 128) {
    return res.status(400).json({ error: 'Valid clientId is required.' });
  }
  if (type !== 'lost' && type !== 'got_it') {
    return res.status(400).json({ error: 'Signal type must be "lost" or "got_it".' });
  }

  const cleanClientId = clientId.trim();
  const now = Date.now();

  // Enforce per-client cooldown to prevent spam taps
  const lastSignal = db
    .prepare('SELECT created_at FROM signals WHERE session_code = ? AND client_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(code, cleanClientId);

  if (lastSignal && now - lastSignal.created_at < SIGNAL_COOLDOWN_MS) {
    return res.status(429).json({ error: 'Too many taps. Please wait a couple of seconds.' });
  }

  db.prepare('INSERT INTO signals (session_code, client_id, type, created_at) VALUES (?, ?, ?, ?)').run(
    code,
    cleanClientId,
    type,
    now
  );

  return res.status(201).json({ ok: true, type, createdAt: now });
});

// GET /api/sessions/:code/meter — Rolling confusion meter for the last METER_WINDOW_MS
router.get('/:code/meter', (req, res) => {
  const code = normalizeCode(req.params.code);
  const session = findSession(code);
  if (!session) {
    return res.status(404).json({ error: 'Session not found.' });
  }

  const since = Date.now() - METER_WINDOW_MS;

  // Count only signals inside [since, now], and take each clientId's latest signal
  // inside that window (breaking same-millisecond ties by highest signal id).
  const rows = db
    .prepare(`
      SELECT s.type
      FROM signals s
      WHERE s.session_code = ?
        AND s.created_at >= ?
        AND s.id = (
          SELECT s2.id
          FROM signals s2
          WHERE s2.session_code = s.session_code
            AND s2.client_id = s.client_id
            AND s2.created_at >= ?
          ORDER BY s2.created_at DESC, s2.id DESC
          LIMIT 1
        )
    `)
    .all(code, since, since);

  const lost = rows.filter((row) => row.type === 'lost').length;
  const total = rows.length;
  const gotIt = total - lost;
  const lostPercent = total ? Math.round((lost / total) * 100) : 0;
  const level = lostPercent > 50 ? 'red' : lostPercent >= 25 ? 'amber' : 'green';

  return res.json({
    lost,
    gotIt,
    total,
    lostPercent,
    level,
    windowSeconds: Math.round(METER_WINDOW_MS / 1000)
  });
});

// POST /api/sessions/:code/polls — Speaker launches a new multiple-choice poll
router.post('/:code/polls', (req, res) => {
  const code = normalizeCode(req.params.code);
  const session = findSession(code);
  if (!session) {
    return res.status(404).json({ error: 'Session not found.' });
  }

  const providedToken = req.get('x-host-token') || (req.body && req.body.hostToken);
  if (typeof providedToken !== 'string' || providedToken !== session.host_token) {
    return res.status(403).json({ error: 'Unauthorized: valid hostToken is required to create a poll.' });
  }

  const { question, options } = req.body || {};
  if (typeof question !== 'string' || !question.trim()) {
    return res.status(400).json({ error: 'Poll question cannot be empty.' });
  }
  if (!Array.isArray(options)) {
    return res.status(400).json({ error: 'Poll options must be an array of 2 to 6 choices.' });
  }

  const cleanQuestion = question.trim().slice(0, 300);
  const cleanOptions = options
    .map((opt) => (typeof opt === 'string' ? opt.trim().slice(0, 120) : ''))
    .filter(Boolean);

  if (cleanOptions.length < 2 || cleanOptions.length > 6) {
    return res.status(400).json({ error: 'Provide between 2 and 6 non-empty poll options.' });
  }

  const createdAt = Date.now();
  const info = db
    .prepare('INSERT INTO polls (session_code, question, options, created_at) VALUES (?, ?, ?, ?)')
    .run(code, cleanQuestion, JSON.stringify(cleanOptions), createdAt);

  const pollRow = db
    .prepare('SELECT id, session_code, question, options, created_at FROM polls WHERE id = ?')
    .get(Number(info.lastInsertRowid));

  return res.status(201).json(formatPoll(pollRow));
});

module.exports = router;

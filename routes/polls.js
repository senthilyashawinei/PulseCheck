const express = require('express');
const db = require('../db');

const router = express.Router();

function formatPoll(pollRow) {
  const options = JSON.parse(pollRow.options);
  const counts = new Array(options.length).fill(0);

  const voteRows = db
    .prepare('SELECT option_index, COUNT(*) AS cnt FROM votes WHERE poll_id = ? GROUP BY option_index')
    .all(pollRow.id);

  let total = 0;
  for (const row of voteRows) {
    if (row.option_index >= 0 && row.option_index < counts.length) {
      counts[row.option_index] = row.cnt;
      total += row.cnt;
    }
  }

  return {
    id: pollRow.id,
    sessionCode: pollRow.session_code,
    question: pollRow.question,
    options,
    counts,
    total,
    createdAt: pollRow.created_at
  };
}

// GET /api/polls/:id — Fetch poll question, options, and current vote counts
router.get('/:id', (req, res) => {
  const pollId = Number(req.params.id);
  if (!Number.isInteger(pollId) || pollId <= 0) {
    return res.status(400).json({ error: 'Invalid poll id.' });
  }

  const pollRow = db
    .prepare('SELECT id, session_code, question, options, created_at FROM polls WHERE id = ?')
    .get(pollId);

  if (!pollRow) {
    return res.status(404).json({ error: 'Poll not found.' });
  }

  return res.json(formatPoll(pollRow));
});

// POST /api/polls/:id/votes — Cast or update a client's vote (one vote per clientId per poll)
router.post('/:id/votes', (req, res) => {
  const pollId = Number(req.params.id);
  if (!Number.isInteger(pollId) || pollId <= 0) {
    return res.status(400).json({ error: 'Invalid poll id.' });
  }

  const pollRow = db
    .prepare('SELECT id, session_code, question, options, created_at FROM polls WHERE id = ?')
    .get(pollId);

  if (!pollRow) {
    return res.status(404).json({ error: 'Poll not found.' });
  }

  const options = JSON.parse(pollRow.options);
  const { clientId, optionIndex } = req.body || {};

  if (typeof clientId !== 'string' || !clientId.trim() || clientId.length > 128) {
    return res.status(400).json({ error: 'Valid clientId is required.' });
  }

  if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= options.length) {
    return res.status(400).json({ error: 'Invalid optionIndex for this poll.' });
  }

  const cleanClientId = clientId.trim();

  // Upsert enforces one vote per (poll_id, client_id); repeat vote replaces prior choice
  db.prepare(`
    INSERT INTO votes (poll_id, client_id, option_index)
    VALUES (?, ?, ?)
    ON CONFLICT(poll_id, client_id) DO UPDATE SET option_index = excluded.option_index
  `).run(pollId, cleanClientId, optionIndex);

  return res.json({
    ok: true,
    pollId,
    optionIndex,
    poll: formatPoll(pollRow)
  });
});

module.exports = router;
module.exports.formatPoll = formatPoll;

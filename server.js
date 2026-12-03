const path = require('path');
const express = require('express');
const sessionsRouter = require('./routes/sessions');
const pollsRouter = require('./routes/polls');

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(express.json({ limit: '64kb' }));

// Handle malformed JSON bodies cleanly without crashing
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  return next(err);
});

app.use(express.static(path.join(__dirname, 'public')));

app.use('/api/sessions', sessionsRouter);
app.use('/api/polls', pollsRouter);

// Catch-all 404 for unknown API routes
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: 'Internal server error.' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`PulseCheck listening at http://localhost:${PORT}`);
  });
}

module.exports = app;

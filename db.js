const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.PULSECHECK_DB || path.join(__dirname, 'pulsecheck.db');

const db = new DatabaseSync(DB_PATH);

// Enable WAL mode and foreign keys for reliable concurrent reads/writes
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    code TEXT PRIMARY KEY,
    host_token TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_code TEXT NOT NULL,
    client_id TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('lost', 'got_it')),
    created_at INTEGER NOT NULL,
    FOREIGN KEY (session_code) REFERENCES sessions(code) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_signals_session_created
    ON signals(session_code, created_at);

  CREATE INDEX IF NOT EXISTS idx_signals_session_client_created
    ON signals(session_code, client_id, created_at);

  CREATE TABLE IF NOT EXISTS polls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_code TEXT NOT NULL,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    FOREIGN KEY (session_code) REFERENCES sessions(code) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS votes (
    poll_id INTEGER NOT NULL,
    client_id TEXT NOT NULL,
    option_index INTEGER NOT NULL,
    PRIMARY KEY (poll_id, client_id),
    FOREIGN KEY (poll_id) REFERENCES polls(id) ON DELETE CASCADE
  );
`);

module.exports = db;

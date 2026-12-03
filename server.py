import json
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
DB_PATH = BASE_DIR / "pulsecheck.db"

# Rolling 2-minute window for the confusion meter (never hard-code 2 minutes elsewhere)
METER_WINDOW_MS = int(os.environ.get("METER_WINDOW_MS", "120000"))
SIGNAL_THROTTLE_MS = 2000
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
CODE_LENGTH = 5
PORT = int(os.environ.get("PORT", "3000"))

DB_LOCK = threading.Lock()


def get_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with DB_LOCK:
        conn = get_conn()
        try:
            conn.execute("PRAGMA journal_mode = WAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sessions (
                  code TEXT PRIMARY KEY,
                  host_token TEXT NOT NULL,
                  created_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS signals (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  session_code TEXT NOT NULL,
                  client_id TEXT NOT NULL,
                  type TEXT NOT NULL,
                  created_at INTEGER NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_signals_session_created
                  ON signals(session_code, created_at);

                CREATE TABLE IF NOT EXISTS polls (
                  id INTEGER PRIMARY KEY AUTOINCREMENT,
                  session_code TEXT NOT NULL,
                  question TEXT NOT NULL,
                  options TEXT NOT NULL,
                  created_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS votes (
                  poll_id INTEGER NOT NULL,
                  client_id TEXT NOT NULL,
                  option_index INTEGER NOT NULL,
                  PRIMARY KEY (poll_id, client_id)
                );
                """
            )
            conn.commit()
        finally:
            conn.close()


def now_ms() -> int:
    return int(time.time() * 1000)


def normalize_code(raw: str) -> str:
    return raw.strip().upper() if isinstance(raw, str) else ""


def generate_unique_code(conn: sqlite3.Connection) -> str:
    for _ in range(20):
        candidate = "".join(secrets.choice(CODE_ALPHABET) for _ in range(CODE_LENGTH))
        row = conn.execute("SELECT 1 FROM sessions WHERE code = ?", (candidate,)).fetchone()
        if row is None:
            return candidate
    raise RuntimeError("Could not allocate unique session code")


def build_poll_summary(conn: sqlite3.Connection, poll_row: sqlite3.Row) -> dict:
    options = json.loads(poll_row["options"])
    counts = [0] * len(options)
    total = 0
    rows = conn.execute(
        "SELECT option_index, COUNT(*) AS count FROM votes WHERE poll_id = ? GROUP BY option_index",
        (poll_row["id"],),
    ).fetchall()
    for row in rows:
        idx = row["option_index"]
        if 0 <= idx < len(counts):
            counts[idx] = row["count"]
            total += row["count"]
    return {
        "id": poll_row["id"],
        "sessionCode": poll_row["session_code"],
        "question": poll_row["question"],
        "options": options,
        "counts": counts,
        "total": total,
        "createdAt": poll_row["created_at"],
    }


class PulseCheckHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        # Keep console output concise
        pass

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        length_header = self.headers.get("Content-Length")
        if not length_header:
            return {}
        try:
            length = int(length_header)
        except ValueError:
            return None
        raw = self.rfile.read(length)
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def serve_static(self, url_path: str) -> None:
        rel = "index.html" if url_path in ("", "/") else url_path.lstrip("/")
        candidate = (PUBLIC_DIR / rel).resolve()
        if not str(candidate).startswith(str(PUBLIC_DIR.resolve())) or not candidate.is_file():
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        content = candidate.read_bytes()
        mime, _ = mimetypes.guess_type(str(candidate))
        content_type = mime or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type = f"{content_type}; charset=utf-8"

        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if not path.startswith("/api/"):
            self.serve_static(path)
            return

        # GET /api/sessions/:code/meter
        m = re.fullmatch(r"/api/sessions/([^/]+)/meter", path)
        if m:
            code = normalize_code(m.group(1))
            with DB_LOCK:
                conn = get_conn()
                try:
                    session = conn.execute("SELECT code FROM sessions WHERE code = ?", (code,)).fetchone()
                    if not session:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Session not found."})
                        return

                    since = now_ms() - METER_WINDOW_MS
                    # Latest signal per client inside the rolling window only
                    rows = conn.execute(
                        """
                        SELECT type FROM signals s
                        WHERE session_code = ? AND created_at >= ?
                          AND id = (
                            SELECT id FROM signals
                            WHERE session_code = s.session_code
                              AND client_id = s.client_id
                              AND created_at >= ?
                            ORDER BY created_at DESC, id DESC
                            LIMIT 1
                          )
                        """,
                        (code, since, since),
                    ).fetchall()
                finally:
                    conn.close()

            lost = sum(1 for r in rows if r["type"] == "lost")
            total = len(rows)
            got_it = total - lost
            lost_percent = round((lost / total) * 100) if total else 0
            level = "red" if lost_percent > 50 else "amber" if lost_percent >= 25 else "green"
            self.send_json(
                HTTPStatus.OK,
                {
                    "lost": lost,
                    "gotIt": got_it,
                    "total": total,
                    "lostPercent": lost_percent,
                    "level": level,
                    "windowSeconds": round(METER_WINDOW_MS / 1000),
                },
            )
            return

        # GET /api/sessions/:code/polls/active
        m = re.fullmatch(r"/api/sessions/([^/]+)/polls/active", path)
        if m:
            code = normalize_code(m.group(1))
            with DB_LOCK:
                conn = get_conn()
                try:
                    session = conn.execute("SELECT code FROM sessions WHERE code = ?", (code,)).fetchone()
                    if not session:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Session not found."})
                        return
                    poll_row = conn.execute(
                        "SELECT * FROM polls WHERE session_code = ? ORDER BY created_at DESC, id DESC LIMIT 1",
                        (code,),
                    ).fetchone()
                    payload = {"poll": build_poll_summary(conn, poll_row) if poll_row else None}
                finally:
                    conn.close()
            self.send_json(HTTPStatus.OK, payload)
            return

        # GET /api/sessions/:code
        m = re.fullmatch(r"/api/sessions/([^/]+)", path)
        if m:
            code = normalize_code(m.group(1))
            with DB_LOCK:
                conn = get_conn()
                try:
                    session = conn.execute(
                        "SELECT code, created_at FROM sessions WHERE code = ?", (code,)
                    ).fetchone()
                finally:
                    conn.close()
            if not session:
                self.send_json(
                    HTTPStatus.NOT_FOUND,
                    {"error": "Session not found. Check the join code and try again."},
                )
                return
            self.send_json(HTTPStatus.OK, {"code": session["code"], "createdAt": session["created_at"]})
            return

        # GET /api/polls/:id
        m = re.fullmatch(r"/api/polls/([^/]+)", path)
        if m:
            try:
                poll_id = int(m.group(1))
                if poll_id <= 0:
                    raise ValueError
            except ValueError:
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid poll id."})
                return

            with DB_LOCK:
                conn = get_conn()
                try:
                    poll_row = conn.execute("SELECT * FROM polls WHERE id = ?", (poll_id,)).fetchone()
                    if not poll_row:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Poll not found."})
                        return
                    summary = build_poll_summary(conn, poll_row)
                finally:
                    conn.close()
            self.send_json(HTTPStatus.OK, summary)
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"error": "API route not found."})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        body = self.read_json_body()
        if body is None:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON request body."})
            return

        # POST /api/sessions
        if path == "/api/sessions":
            with DB_LOCK:
                conn = get_conn()
                try:
                    code = generate_unique_code(conn)
                    host_token = str(uuid.uuid4())
                    created_at = now_ms()
                    conn.execute(
                        "INSERT INTO sessions (code, host_token, created_at) VALUES (?, ?, ?)",
                        (code, host_token, created_at),
                    )
                    conn.commit()
                finally:
                    conn.close()
            self.send_json(HTTPStatus.CREATED, {"code": code, "hostToken": host_token})
            return

        # POST /api/sessions/:code/signals
        m = re.fullmatch(r"/api/sessions/([^/]+)/signals", path)
        if m:
            code = normalize_code(m.group(1))
            client_id = body.get("clientId")
            signal_type = body.get("type")

            if not isinstance(client_id, str) or not client_id.strip():
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "clientId must be a non-empty string."})
                return
            if signal_type not in ("lost", "got_it"):
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": 'type must be "lost" or "got_it".'})
                return

            clean_client_id = client_id.strip()
            now = now_ms()

            with DB_LOCK:
                conn = get_conn()
                try:
                    session = conn.execute("SELECT code FROM sessions WHERE code = ?", (code,)).fetchone()
                    if not session:
                        self.send_json(
                            HTTPStatus.NOT_FOUND,
                            {"error": "Session not found. Check the join code and try again."},
                        )
                        return

                    last = conn.execute(
                        "SELECT created_at FROM signals WHERE session_code = ? AND client_id = ? ORDER BY created_at DESC LIMIT 1",
                        (code, clean_client_id),
                    ).fetchone()
                    if last and now - last["created_at"] < SIGNAL_THROTTLE_MS:
                        self.send_json(
                            HTTPStatus.TOO_MANY_REQUESTS,
                            {"error": "Too many taps. Please wait 2 seconds before tapping again."},
                        )
                        return

                    conn.execute(
                        "INSERT INTO signals (session_code, client_id, type, created_at) VALUES (?, ?, ?, ?)",
                        (code, clean_client_id, signal_type, now),
                    )
                    conn.commit()
                finally:
                    conn.close()

            self.send_json(HTTPStatus.CREATED, {"ok": True, "type": signal_type, "createdAt": now})
            return

        # POST /api/sessions/:code/polls
        m = re.fullmatch(r"/api/sessions/([^/]+)/polls", path)
        if m:
            code = normalize_code(m.group(1))
            host_token = self.headers.get("x-host-token")

            with DB_LOCK:
                conn = get_conn()
                try:
                    session = conn.execute(
                        "SELECT code, host_token FROM sessions WHERE code = ?", (code,)
                    ).fetchone()
                    if not session:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Session not found."})
                        return

                    if not host_token or host_token != session["host_token"]:
                        self.send_json(HTTPStatus.FORBIDDEN, {"error": "Invalid or missing host token."})
                        return

                    question = body.get("question")
                    options = body.get("options")
                    clean_question = question.strip() if isinstance(question, str) else ""
                    if not clean_question:
                        self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Poll question cannot be empty."})
                        return
                    if not isinstance(options, list):
                        self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Poll options must be an array."})
                        return

                    clean_options = [
                        opt.strip() for opt in options if isinstance(opt, str) and opt.strip()
                    ]
                    if len(clean_options) < 2 or len(clean_options) > 6:
                        self.send_json(
                            HTTPStatus.BAD_REQUEST,
                            {"error": "Provide between 2 and 6 non-empty poll options."},
                        )
                        return

                    created_at = now_ms()
                    cur = conn.execute(
                        "INSERT INTO polls (session_code, question, options, created_at) VALUES (?, ?, ?, ?)",
                        (code, clean_question, json.dumps(clean_options), created_at),
                    )
                    conn.commit()
                    poll_row = conn.execute("SELECT * FROM polls WHERE id = ?", (cur.lastrowid,)).fetchone()
                    summary = build_poll_summary(conn, poll_row)
                finally:
                    conn.close()

            self.send_json(HTTPStatus.CREATED, summary)
            return

        # POST /api/polls/:id/votes
        m = re.fullmatch(r"/api/polls/([^/]+)/votes", path)
        if m:
            try:
                poll_id = int(m.group(1))
                if poll_id <= 0:
                    raise ValueError
            except ValueError:
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid poll id."})
                return

            client_id = body.get("clientId")
            option_index = body.get("optionIndex")
            if not isinstance(client_id, str) or not client_id.strip():
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "clientId must be a non-empty string."})
                return
            if isinstance(option_index, bool) or not isinstance(option_index, int):
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid optionIndex for this poll."})
                return

            with DB_LOCK:
                conn = get_conn()
                try:
                    poll_row = conn.execute("SELECT * FROM polls WHERE id = ?", (poll_id,)).fetchone()
                    if not poll_row:
                        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Poll not found."})
                        return
                    options = json.loads(poll_row["options"])
                    if option_index < 0 or option_index >= len(options):
                        self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid optionIndex for this poll."})
                        return

                    conn.execute(
                        """
                        INSERT INTO votes (poll_id, client_id, option_index)
                        VALUES (?, ?, ?)
                        ON CONFLICT(poll_id, client_id) DO UPDATE SET option_index = excluded.option_index
                        """,
                        (poll_id, client_id.strip(), option_index),
                    )
                    conn.commit()
                    summary = build_poll_summary(conn, poll_row)
                finally:
                    conn.close()

            summary["votedIndex"] = option_index
            self.send_json(HTTPStatus.OK, summary)
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"error": "API route not found."})


def main() -> None:
    init_db()
    server = ThreadingHTTPServer(("127.0.0.1", PORT), PulseCheckHandler)
    print(f"PulseCheck server running at http://localhost:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()

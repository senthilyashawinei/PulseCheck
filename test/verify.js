const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const tempDb = path.join(os.tmpdir(), `pulsecheck-test-${Date.now()}.db`);
process.env.PULSECHECK_DB = tempDb;
process.env.METER_WINDOW_MS = '120000';

const app = require('../server');
const db = require('../db');

function request(baseUrl, method, urlPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlPath, baseUrl);
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      url,
      {
        method,
        headers: {
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = data ? JSON.parse(data) : null;
          } catch {
            json = data;
          }
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function run() {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Create session
    const created = await request(baseUrl, 'POST', '/api/sessions');
    assert.equal(created.status, 201);
    assert.match(created.body.code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/);
    assert.ok(created.body.hostToken);
    const { code, hostToken } = created.body;

    // 2. Invalid session code returns 404
    const missing = await request(baseUrl, 'GET', '/api/sessions/ZZZZZ');
    assert.equal(missing.status, 404);
    assert.ok(missing.body.error);

    // 3. Initial meter is empty
    const emptyMeter = await request(baseUrl, 'GET', `/api/sessions/${code}/meter`);
    assert.equal(emptyMeter.status, 200);
    assert.deepEqual(emptyMeter.body, {
      lost: 0,
      gotIt: 0,
      total: 0,
      lostPercent: 0,
      level: 'green',
      windowSeconds: 120
    });

    // 4. Two attendees tap "I'm lost" -> 100% red
    const s1 = await request(baseUrl, 'POST', `/api/sessions/${code}/signals`, {
      clientId: 'attendee-1',
      type: 'lost'
    });
    assert.equal(s1.status, 201);

    const s2 = await request(baseUrl, 'POST', `/api/sessions/${code}/signals`, {
      clientId: 'attendee-2',
      type: 'lost'
    });
    assert.equal(s2.status, 201);

    const redMeter = await request(baseUrl, 'GET', `/api/sessions/${code}/meter`);
    assert.equal(redMeter.status, 200);
    assert.equal(redMeter.body.lost, 2);
    assert.equal(redMeter.body.gotIt, 0);
    assert.equal(redMeter.body.total, 2);
    assert.equal(redMeter.body.lostPercent, 100);
    assert.equal(redMeter.body.level, 'red');

    // 5. Rate-limit blocks rapid repeat tap (< 2s)
    const throttled = await request(baseUrl, 'POST', `/api/sessions/${code}/signals`, {
      clientId: 'attendee-1',
      type: 'got_it'
    });
    assert.equal(throttled.status, 429);

    // 6. Wait 2.1s, attendee-1 switches to "got_it" -> 50% amber (1 client = 1 latest signal)
    await new Promise((r) => setTimeout(r, 2100));
    const s1Switch = await request(baseUrl, 'POST', `/api/sessions/${code}/signals`, {
      clientId: 'attendee-1',
      type: 'got_it'
    });
    assert.equal(s1Switch.status, 201);

    const amberMeter = await request(baseUrl, 'GET', `/api/sessions/${code}/meter`);
    assert.equal(amberMeter.status, 200);
    assert.equal(amberMeter.body.lost, 1);
    assert.equal(amberMeter.body.gotIt, 1);
    assert.equal(amberMeter.body.total, 2);
    assert.equal(amberMeter.body.lostPercent, 50);
    assert.equal(amberMeter.body.level, 'amber');

    // 7. Rolling window expiry: signal older than 2 minutes (120000 ms) has zero effect
    const expiredTime = Date.now() - 125000;
    db.prepare('INSERT INTO signals (session_code, client_id, type, created_at) VALUES (?, ?, ?, ?)').run(
      code,
      'expired-attendee',
      'lost',
      expiredTime
    );
    const afterExpiredInsert = await request(baseUrl, 'GET', `/api/sessions/${code}/meter`);
    assert.equal(afterExpiredInsert.body.total, 2);
    assert.equal(afterExpiredInsert.body.lost, 1);

    // Expire attendee-2's signal too -> only attendee-1 ("got_it") remains -> 0% green
    db.prepare('UPDATE signals SET created_at = ? WHERE session_code = ? AND client_id = ?').run(
      expiredTime,
      code,
      'attendee-2'
    );
    const greenMeter = await request(baseUrl, 'GET', `/api/sessions/${code}/meter`);
    assert.equal(greenMeter.body.lost, 0);
    assert.equal(greenMeter.body.gotIt, 1);
    assert.equal(greenMeter.body.total, 1);
    assert.equal(greenMeter.body.lostPercent, 0);
    assert.equal(greenMeter.body.level, 'green');

    // 8. Polls: auth check, validation, creation, voting, and vote replacement
    const unauthPoll = await request(baseUrl, 'POST', `/api/sessions/${code}/polls`, {
      question: 'Pace check?',
      options: ['Too fast', 'Just right']
    });
    assert.equal(unauthPoll.status, 403);

    const badPoll = await request(
      baseUrl,
      'POST',
      `/api/sessions/${code}/polls`,
      { question: 'One option?', options: ['Only one'] },
      { 'x-host-token': hostToken }
    );
    assert.equal(badPoll.status, 400);

    const pollRes = await request(
      baseUrl,
      'POST',
      `/api/sessions/${code}/polls`,
      { question: 'How is the pace <script>alert(1)</script>?', options: ['Too fast', 'Just right', 'Too slow'] },
      { 'x-host-token': hostToken }
    );
    assert.equal(pollRes.status, 201);
    const pollId = pollRes.body.id;

    const v1 = await request(baseUrl, 'POST', `/api/polls/${pollId}/votes`, {
      clientId: 'attendee-1',
      optionIndex: 0
    });
    assert.equal(v1.status, 200);

    const v2 = await request(baseUrl, 'POST', `/api/polls/${pollId}/votes`, {
      clientId: 'attendee-2',
      optionIndex: 1
    });
    assert.equal(v2.status, 200);

    // Repeat vote by attendee-1 replaces option 0 -> option 1
    const v1Replace = await request(baseUrl, 'POST', `/api/polls/${pollId}/votes`, {
      clientId: 'attendee-1',
      optionIndex: 1
    });
    assert.equal(v1Replace.status, 200);

    const pollState = await request(baseUrl, 'GET', `/api/polls/${pollId}`);
    assert.equal(pollState.status, 200);
    assert.deepEqual(pollState.body.counts, [0, 2, 0]);
    assert.equal(pollState.body.total, 2);

    const badVote = await request(baseUrl, 'POST', `/api/polls/${pollId}/votes`, {
      clientId: 'attendee-1',
      optionIndex: 99
    });
    assert.equal(badVote.status, 400);

    console.log('ALL PULSECHECK VERIFICATION CHECKS PASSED');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(tempDb + suffix)) {
        fs.unlinkSync(tempDb + suffix);
      }
    }
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

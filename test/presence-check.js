'use strict';
// Offline check for live "who is using the app right now" presence:
// heartbeat payload sanitising, relay publish/poll against a local mock,
// settings toggle wiring and the owner dashboard's active list.
// Run: node test/presence-check.js

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const presence = require('../src/presence');
const owner = require('../tools/usage-owner');

const root = path.join(__dirname, '..');
const TOPIC = 'test-topic-xyz';

(async () => {
  const payload = presence.makePresencePayload({
    id: 'ABCDEF0123456789', name: '  bench\nbox  ', version: '2.4.6', os: 'win32', arch: 'x64', now: 123456,
  });
  assert.strictEqual(payload.id, 'abcdef0123456789', 'id lowercased and validated');
  assert.strictEqual(payload.name, 'bench box', 'name control chars and extra spaces stripped');
  assert.strictEqual(payload.ts, 123456, 'timestamp carried');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'switcher-presence-'));
  const id1 = presence.loadPresenceIdentity(tmp, fs, path, require('crypto'));
  const id2 = presence.loadPresenceIdentity(tmp, fs, path, require('crypto'));
  assert(/^[a-f0-9]{12}$/.test(id1.id), 'identity is 12 hex chars');
  assert.strictEqual(id1.id, id2.id, 'identity persists in presence.json');
  assert(fs.existsSync(path.join(tmp, 'presence.json')), 'identity file written');

  const now = 1_800_000_000_000;
  const ndjson = [
    JSON.stringify({ event: 'message', time: Math.floor(now / 1000), message: JSON.stringify({ id: 'aaaa1111bbbb', name: 'Old', version: '2.4.5', os: 'win32', arch: 'x64', ts: now - 10 * 60 * 1000 }) }),
    JSON.stringify({ event: 'message', time: Math.floor(now / 1000), message: JSON.stringify({ id: 'aaaa1111bbbb', name: 'Alice', version: '2.4.6', os: 'win32', arch: 'x64', ts: now - 20 * 1000 }) }),
    JSON.stringify({ event: 'message', time: Math.floor(now / 1000), message: JSON.stringify({ id: 'cccc2222dddd', name: 'Bob', version: '2.4.6', os: 'linux', arch: 'arm64', ts: now - 5 * 1000, text: 'extra ignored' }) }),
    JSON.stringify({ event: 'open', time: Math.floor(now / 1000) }),
  ].join('\n');
  const parsed = presence.parsePresenceNdjson(ndjson, { now });
  assert.strictEqual(parsed.length, 2, 'two distinct online installs inside the 150s window');
  assert.strictEqual(parsed.find((x) => x.id === 'aaaa1111bbbb').name, 'Alice', 'newest heartbeat wins per id');

  const received = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && u.pathname === '/' + TOPIC) {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        received.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'evt1' }));
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/' + TOPIC + '/json') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.end(ndjson + '\n');
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    const sent = await presence.publishPresence({ id: id1.id, name: 'bench', version: '2.4.6', os: 'win32', arch: 'x64', now }, { baseUrl, topic: TOPIC });
    assert(sent.ok, 'heartbeat posted to relay');
    assert.strictEqual(received.length, 1, 'relay received one heartbeat');
    assert.strictEqual(received[0].id, id1.id, 'heartbeat carries install id');
    assert.strictEqual(received[0].name, 'bench', 'heartbeat carries display name');

    const got = await presence.fetchPresence({ baseUrl, topic: TOPIC, now, timeoutMs: 3000 });
    assert(got.ok, 'poll succeeds');
    assert.strictEqual(got.onlineNow, 2, 'poll reports two installs online');
    assert.strictEqual(got.online[0].name, 'Alice', 'online list sorted by name');
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  assert(/presence\.publishPresence/.test(mainSrc), 'app publishes heartbeats');
  assert(/startPresence\(\)/.test(mainSrc), 'presence loop starts with the window');
  assert(/syncPresence\(\)/.test(mainSrc), 'saving settings reschedules presence');
  assert(/NO_SHELL \|\| TUI_MODE/.test(mainSrc), 'headless test servers stay silent');
  const storeSrc = fs.readFileSync(path.join(root, 'src', 'store.js'), 'utf8');
  assert(/presenceShare:\s*true/.test(storeSrc) && /presenceName/.test(storeSrc), 'presence settings normalized');
  const uiSrc = fs.readFileSync(path.join(root, 'src', 'ui.html'), 'utf8');
  assert(/id="sPresenceShare"/.test(uiSrc) && /id="sPresenceName"/.test(uiSrc), 'settings exposes presence toggle and name');
  assert(/presenceShare:\s*\$\('#sPresenceShare'\)\.checked/.test(uiSrc), 'settings save sends presence fields');
  const ownerSrc = fs.readFileSync(path.join(root, 'tools', 'usage-owner.js'), 'utf8');
  assert(/Active right now/.test(ownerSrc) && /presence\.fetchPresence/.test(ownerSrc), 'owner dashboard lists live installs');
  const ownerHtml = owner.renderHtml(
    { repo: 'x/y', fetchedAt: new Date().toISOString(), totals: { downloads: 1, full: 1, lite: 0 }, views: null, clones: null, referrers: [], paths: [], releases: [] },
    null, '', { ok: true, online: [{ id: 'aaaa1111bbbb', name: 'Alice <x>', version: '2.4.6', os: 'win32', arch: 'x64', ts: Date.now() - 3000 }] },
  );
  assert(/Active right now/.test(ownerHtml) && /Alice &lt;x&gt;/.test(ownerHtml), 'owner dashboard renders escaped live names');
  assert(!/usage-owner\.html/.test(fs.readFileSync(path.join(root, 'docs', 'usage.html'), 'utf8')), 'public page never mentions the owner dashboard');

  console.log('PRESENCE CHECK OK');
})().catch((e) => { console.error(e && e.stack ? e.stack : e); process.exit(1); });

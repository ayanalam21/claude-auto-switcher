'use strict';
// Live "who is using the app right now" presence relay.
//
// The app posts a tiny heartbeat every minute to a private ntfy.sh topic. The
// topic name is a random long string that only ships in the desktop bundle and
// the owner's tools/usage-owner.js dashboard; the public usage page never sees
// it. Payload: random install id, display name, app version, OS/arch, time.
// Nothing else (no account names, no chat content, no IP is stored by us).

const NTFY_TOPIC = 'claude-switcher-presence-7d4f2a9c1e6b8f30';
const PRESENCE_BASE_URL = process.env.SWITCHER_PRESENCE_URL || 'https://ntfy.sh';
const PRESENCE_TOPIC = process.env.SWITCHER_PRESENCE_TOPIC || NTFY_TOPIC;
const PRESENCE_HEARTBEAT_MS = 60 * 1000;
const PRESENCE_WINDOW_MS = 150 * 1000; // two missed beats still count as online
const PRESENCE_SINCE = '1h';

function cleanId(v) {
  const s = String(v || '').toLowerCase();
  return /^[a-f0-9]{8,32}$/.test(s) ? s : '';
}

function cleanName(v, fallback) {
  const s = String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
  return s || fallback || 'anonymous';
}

function cleanVersion(v) {
  return String(v || '').replace(/[^0-9A-Za-z._+-]/g, '').slice(0, 24);
}

/** Persistent per-install presence id under DATA_DIR/presence.json. */
function loadPresenceIdentity(dataDir, fs, path, crypto) {
  const file = path.join(dataDir, 'presence.json');
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    const id = cleanId(cur && cur.id);
    if (id) return { id, file };
  } catch { /* create below */ }
  const id = crypto.randomBytes(6).toString('hex');
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ id, createdAt: new Date().toISOString() }, null, 2) + '\n');
  } catch { /* ephemeral id still works for this run */ }
  return { id, file };
}

function makePresencePayload({ id, name, version, os, arch, now }) {
  return {
    v: 1,
    id: cleanId(id) || '000000000000',
    name: cleanName(name),
    version: cleanVersion(version),
    os: String(os || process.platform || '').slice(0, 20),
    arch: String(arch || process.arch || '').slice(0, 16),
    ts: Number(now) || Date.now(),
  };
}

/** POST one heartbeat. Never throws; returns { ok, id?, error? }. */
async function publishPresence({ id, name, version, os, arch, now }, opts = {}) {
  const base = String(opts.baseUrl || PRESENCE_BASE_URL).replace(/\/+$/, '');
  const topic = opts.topic || PRESENCE_TOPIC;
  const payload = makePresencePayload({ id, name, version, os, arch, now });
  try {
    const r = await fetch(`${base}/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'User-Agent': 'claude-switcher-presence' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts.timeoutMs || 6000),
    });
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status, id: payload.id };
    return { ok: true, id: payload.id, payload };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), id: payload.id };
  }
}

/** Parse an ntfy JSON-lines poll response into currently-online installs. */
function parsePresenceNdjson(text, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const windowMs = Number(opts.windowMs) || PRESENCE_WINDOW_MS;
  const latest = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || ev.event !== 'message') continue;
    let msg = ev.message;
    if (typeof msg === 'string') { try { msg = JSON.parse(msg); } catch { continue; } }
    if (!msg || typeof msg !== 'object') continue;
    const id = cleanId(msg.id);
    if (!id) continue;
    const ts = Number(msg.ts) || (Number(ev.time) ? Number(ev.time) * 1000 : 0);
    if (!ts) continue;
    const age = now - ts;
    if (age > windowMs || age < -5 * 60 * 1000) continue;
    const rec = {
      id,
      name: cleanName(msg.name),
      version: cleanVersion(msg.version),
      os: String(msg.os || '').slice(0, 20),
      arch: String(msg.arch || '').slice(0, 16),
      ts,
      ageMs: Math.max(0, age),
    };
    const prev = latest.get(id);
    if (!prev || ts >= prev.ts) latest.set(id, rec);
  }
  return Array.from(latest.values()).sort((a, b) => a.name.localeCompare(b.name) || b.ts - a.ts);
}

/** Poll the relay for heartbeats inside the online window. Never throws. */
async function fetchPresence(opts = {}) {
  const base = String(opts.baseUrl || PRESENCE_BASE_URL).replace(/\/+$/, '');
  const topic = opts.topic || PRESENCE_TOPIC;
  const since = opts.since || PRESENCE_SINCE;
  try {
    const r = await fetch(`${base}/${encodeURIComponent(topic)}/json?poll=1&since=${encodeURIComponent(since)}`, {
      headers: { Accept: 'application/x-ndjson', 'User-Agent': 'claude-switcher-presence' },
      signal: AbortSignal.timeout(opts.timeoutMs || 8000),
    });
    if (!r.ok) return { ok: false, error: 'HTTP ' + r.status, online: [], topic };
    const text = await r.text();
    const online = parsePresenceNdjson(text, opts);
    return { ok: true, online, onlineNow: online.length, windowMs: Number(opts.windowMs) || PRESENCE_WINDOW_MS, topic };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), online: [], onlineNow: 0, topic };
  }
}

module.exports = {
  NTFY_TOPIC,
  PRESENCE_BASE_URL,
  PRESENCE_TOPIC,
  PRESENCE_HEARTBEAT_MS,
  PRESENCE_WINDOW_MS,
  PRESENCE_SINCE,
  cleanId,
  cleanName,
  cleanVersion,
  loadPresenceIdentity,
  makePresencePayload,
  publishPresence,
  parsePresenceNdjson,
  fetchPresence,
};

'use strict';
// Minimal Chrome DevTools Protocol client + Chrome launcher.
// Zero dependencies: uses Node's built-in fetch + WebSocket (Node 22+).

const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const BROWSER_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : null,
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean);

function findBrowser() {
  return BROWSER_CANDIDATES.find((p) => fs.existsSync(p)) || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- connections

// key: `${port}:${targetId}` -> { ws, nextId, pending, ready }
const conns = new Map();
const CONNECT_TIMEOUT_MS = 8000;

function connect(port, targetId, wsUrl) {
  const key = `${port}:${targetId}`;
  const existing = conns.get(key);
  // Reuse a socket that is already open OR still connecting. Creating a second
  // WebSocket for the same target races the first one and can leak both.
  if (existing && (existing.ws.readyState === 0 || existing.ws.readyState === 1)) return existing;

  const ws = new WebSocket(wsUrl);
  const c = { ws, nextId: 1, pending: new Map(), ready: null, key };
  c.ready = new Promise((resolve, reject) => {
    let settled = false;
    const connectTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (conns.get(key) === c) conns.delete(key);
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('CDP connect timeout'));
    }, CONNECT_TIMEOUT_MS);
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      fn(arg);
    };
    ws.addEventListener('open', () => done(resolve));
    ws.addEventListener('error', () => done(reject, new Error('CDP websocket error')));
    ws.addEventListener('close', () => {
      clearTimeout(connectTimer);
      done(reject, new Error('CDP connection closed'));
      if (conns.get(key) === c) conns.delete(key);
      for (const p of c.pending.values()) p.reject(new Error('CDP connection closed'));
      c.pending.clear();
    });
  });
  // swallow unhandled rejection if nobody awaits before close
  c.ready.catch(() => {});
  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
    if (msg.id && c.pending.has(msg.id)) {
      const { resolve, reject } = c.pending.get(msg.id);
      c.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
      else resolve(msg.result);
    }
  });
  c.send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (ws.readyState !== 1) return reject(new Error('CDP socket not open'));
      const id = c.nextId++;
      const timer = setTimeout(() => {
        if (c.pending.has(id)) { c.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }
        // A request that timed out usually means the pipe went stale (sleep, crashed
        // tab, reset connection). Drop it so the next call opens a fresh session.
        try { if (ws.readyState === 1) ws.close(); } catch { /* ignore */ }
      }, 30000);
      c.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); c.pending.delete(id); reject(e); }
    });
  conns.set(key, c);
  return c;
}

async function send(port, target, method, params) {
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const c = connect(port, target.id, target.webSocketDebuggerUrl);
    try {
      await c.ready;
      return await c.send(method, params);
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || '');
      // Stale socket / closed connection: reconnect once instead of surfacing
      // a bogus failure to the UI. Timeouts are real and should be reported.
      if (attempt === 0 && /not open|connection closed|websocket error|socket/i.test(msg) && !/timeout/i.test(msg)) {
        if (conns.get(c.key) === c) conns.delete(c.key);
        try { if (c.ws && c.ws.readyState === 1) c.ws.close(); } catch { /* ignore */ }
        await sleep(150);
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

async function evalInPage(port, target, expression) {
  const r = await send(port, target, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true,
  });
  if (r.exceptionDetails) {
    throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text || 'page eval failed');
  }
  return r.result ? r.result.value : undefined;
}

// ---------------------------------------------------------------- http endpoints

async function getJson(port, urlPath, timeoutMs = 1500) {
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + urlPath);
  return res.json();
}

async function isAlive(port, timeoutMs = 1200) {
  try {
    await getJson(port, '/json/version', timeoutMs);
    return true;
  } catch {
    return false;
  }
}

async function listPages(port) {
  try {
    const list = await getJson(port, '/json/list');
    return Array.isArray(list) ? list.filter((t) => t.type === 'page') : [];
  } catch {
    return [];
  }
}

async function newPage(port, url) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error('Could not open tab: HTTP ' + res.status);
  return res.json();
}

// ---------------------------------------------------------------- per-profile browser lookup

// Chrome launched with --remote-debugging-port=0 writes the chosen port into
// <profile>/DevToolsActivePort. Reading it back is the only reliable way to know
// which debugging port belongs to which profile (fixed ports can collide between
// accounts after a restart).
function readActivePortInfo(profileDir) {
  try {
    const txt = fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
    const lines = txt.split(/\r?\n/);
    const p = Number((lines[0] || '').trim());
    if (!Number.isInteger(p) || p <= 0) return null;
    return { port: p, wsPath: (lines[1] || '').trim() };
  } catch {
    return null;
  }
}

function readActivePort(profileDir) {
  const info = readActivePortInfo(profileDir);
  return info ? info.port : null;
}

/**
 * True only when `port` is a live DevTools endpoint belonging to THIS profile.
 * The OS can recycle a dead profile's port for some other app (or another
 * profile's Chrome); line 2 of DevToolsActivePort is the browser's websocket
 * path, so comparing it against /json/version proves the identity.
 */
async function portInfoBelongs(port, wsPath, timeoutMs) {
  if (!wsPath) return false;
  try {
    const v = await getJson(port, '/json/version', timeoutMs);
    const ws = String((v && v.webSocketDebuggerUrl) || '');
    if (!ws) return false;
    try { return new URL(ws).pathname === wsPath; } catch { return false; }
  } catch {
    return false;
  }
}

async function portBelongsToProfile(port, profileDir, timeoutMs = 1500) {
  const info = readActivePortInfo(profileDir);
  if (!info || info.port !== port) return false;
  return portInfoBelongs(port, info.wsPath, timeoutMs);
}

/** Port of a live browser running this exact profile dir, or null. */
async function livePort(profileDir) {
  // Re-read DevToolsActivePort on every attempt: a browser that was restarting
  // can rewrite the file with a new port mid-probe, and a cached snapshot would
  // then wrongly report the profile dead (and the caller would delete its file).
  // A busy browser can take >1s to answer /json/version, so retry with a longer
  // timeout before declaring it dead.
  const delays = [0, 500, 900];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await sleep(delays[i]);
    const info = readActivePortInfo(profileDir);
    if (!info || !info.wsPath) continue;
    if (await portInfoBelongs(info.port, info.wsPath, i === 0 ? 1500 : 3000)) return info.port;
  }
  return null;
}

// Force-close any Chrome/Edge still holding this profile (e.g. left over from an
// older app version that used fixed debugging ports). Only used as a fallback.
function killProfileBrowsers(profileDir) {
  if (process.platform !== 'win32') return;
  try {
    // The path travels through the environment: no quoting issues with spaces,
    // quotes or non-ASCII characters in SWITCHER_DATA_DIR. Matching is
    // case-insensitive to mirror Windows path comparison.
    const ps = "$p=$env:CAS_PROFILE_DIR; if (-not $p) { exit 0 }; $needle=$p.ToLowerInvariant(); Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($needle) } | ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F 2>$null | Out-Null }";
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      stdio: 'ignore', windowsHide: true, timeout: 15000,
      env: { ...process.env, CAS_PROFILE_DIR: String(profileDir) },
    });
  } catch { /* ignore */ }
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try { spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 }); } catch { /* ignore */ }
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- ports (legacy helpers)

function portInUse(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(true));
    srv.once('listening', () => srv.close(() => resolve(false)));
    srv.listen(port, '127.0.0.1');
  });
}

// Serialized so two concurrent callers can never be handed the same free port.
let allocChain = Promise.resolve();
const RESERVED_PORTS = new Set();

function allocPort(preferred) {
  const run = async () => {
    const free = async (p) => !RESERVED_PORTS.has(p) && !(await portInUse(p));
    if (preferred && Number.isInteger(preferred) && preferred >= 1 && preferred <= 65535 && (await free(preferred))) {
      RESERVED_PORTS.add(preferred);
      return preferred;
    }
    for (let p = 9321; p < 9500; p++) {
      if (await free(p)) { RESERVED_PORTS.add(p); return p; }
    }
    throw new Error('No free debugging port found');
  };
  const next = allocChain.then(run, run);
  allocChain = next.catch(() => {});
  return next;
}

function releasePort(port) {
  RESERVED_PORTS.delete(port);
}

// ---------------------------------------------------------------- launch

const LAUNCHED = new Map(); // port -> { pid, proc, profileDir }
const PORT_PROFILE = new Map(); // port -> profileDir (also for adopted browsers)

async function waitForPort(profileDir, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = readActivePort(profileDir);
    if (p && (await portBelongsToProfile(p, profileDir))) return p;
    await sleep(250);
  }
  return null;
}

// Like waitForPort, but gives up quickly if the spawned Chrome exited right away
// (which happens when another Chrome still holds the profile's single-instance lock).
async function waitForPortOrExit(profileDir, timeoutMs, proc) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = readActivePort(profileDir);
    if (p && (await portBelongsToProfile(p, profileDir))) return p;
    if (proc && (proc.exitCode !== null || proc.spawnError)) {
      await sleep(350);
      const p2 = readActivePort(profileDir);
      if (p2 && (await portBelongsToProfile(p2, profileDir))) return p2;
      return null;
    }
    await sleep(200);
  }
  return null;
}

/**
 * Version of the installed Chrome/Edge (from the versioned folder next to the exe).
 * Used to give the headless profile a normal browser User-Agent â€” claude.ai sits
 * behind Cloudflare, which blocks the default "...HeadlessChrome/..." UA.
 */
function browserVersion(exe) {
  try {
    const dir = path.dirname(exe);
    const vers = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(d.name))
      .map((d) => d.name);
    vers.sort((a, b) => {
      const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
      for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
      return 0;
    });
    if (vers.length) return vers[0];
  } catch { /* ignore */ }
  return '140.0.0.0';
}

function spawnBrowser(exe, profileDir, startUrl, hidden) {
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-blink-features=AutomationControlled',
    '--disable-features=Translate,msEdgeSplitScreen',
    '--window-size=1440,960',
  ];
  if (hidden) {
    // Headless Chrome runs the account in the background; the user only ever sees
    // the app's own chat window. A regular desktop Chrome UA is required, otherwise
    // Cloudflare on claude.ai answers with "Just a moment..." forever.
    const ver = browserVersion(exe);
    const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
    args.push('--headless=new', '--disable-gpu', '--mute-audio', `--user-agent=${ua}`);
  }
  args.push(startUrl || 'https://claude.ai/new');
  // IMPORTANT: windowsHide sets STARTUPINFO's SW_HIDE on Windows, which also
  // hides Chrome's real top-level window. Only hide the process for headless
  // sessions - the sign-in window must actually appear on screen.
  const proc = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: !!hidden });
  proc.spawnError = null;
  // Without an error listener a failed spawn (AV lock, missing exe) throws an
  // uncaught 'error' event and takes the whole app down.
  proc.on('error', (e) => { proc.spawnError = e; });
  proc.unref();
  return proc;
}

// note: `preferredPort` is accepted for backwards compatibility but ignored â€”
// every launch picks its own free port and records it in DevToolsActivePort.
async function launchProfile(profileDir, preferredPort, startUrl, opts = {}) {
  const exe = findBrowser();
  if (!exe) throw new Error('Google Chrome or Microsoft Edge is required.');
  fs.mkdirSync(profileDir, { recursive: true });

  // Never delete a port file that still points at a live browser: that browser
  // would keep running (possibly mid-answer) while this launch collides with the
  // profile lock. Only clear a confirmed-dead/stale file.
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const live = await livePort(profileDir);
  if (live) { PORT_PROFILE.set(live, profileDir); return live; }
  try { fs.rmSync(portFile, { force: true }); } catch { /* ignore */ }

  let proc = spawnBrowser(exe, profileDir, startUrl, !!opts.hidden);
  let actual = await waitForPortOrExit(profileDir, 12000, proc);

  if (!actual) {
    // The first spawn may still be alive (hung before writing DevToolsActivePort)
    // and would keep holding the profile lock across the retry. Kill its tree.
    killTree(proc.pid);
    // Probably a browser left over from an older app version (or one still
    // shutting down) is holding this profile (single-instance per user-data-dir,
    // no DevToolsActivePort). Close it and retry.
    killProfileBrowsers(profileDir);
    await sleep(700);
    try { fs.rmSync(portFile, { force: true }); } catch { /* ignore */ }
    proc = spawnBrowser(exe, profileDir, startUrl, !!opts.hidden);
    actual = await waitForPortOrExit(profileDir, 25000, proc);
  }
  if (!actual) {
    killTree(proc.pid);
    throw new Error('Browser started but its debugging port did not come up. Is this profile already open somewhere else?');
  }

  const entry = { pid: proc.pid, proc, hidden: !!opts.hidden, profileDir };
  LAUNCHED.set(actual, entry);
  PORT_PROFILE.set(actual, profileDir);
  // Forget a naturally exited browser so a recycled PID is never killed later.
  proc.once('exit', () => { if (LAUNCHED.get(actual) === entry) LAUNCHED.delete(actual); });
  // Remember whether this browser was opened as a background/headless session
  // so a later app run that adopts the same profile knows what it is.
  try { fs.writeFileSync(path.join(profileDir, '.switcher-mode'), opts.hidden ? 'hidden' : 'visible', 'utf8'); } catch { /* ignore */ }
  return actual;
}

/**
 * Make sure a Chrome for this profile is running and return its debugging port.
 * Reuses a browser that is already running with this exact profile dir.
 */
const ENSURE_INFLIGHT = new Map(); // profileDir -> Promise<port>

async function ensureBrowser(profileDir, preferredPort, startUrl, opts = {}) {
  const existing = await livePort(profileDir);
  if (existing) return existing;
  // Two callers asking for the same profile at once (boot + a click, say) must
  // share one launch; a second Chrome would bounce off the profile lock.
  const key = path.resolve(profileDir).toLowerCase();
  const inflight = ENSURE_INFLIGHT.get(key);
  if (inflight) return inflight;
  const p = launchProfile(profileDir, preferredPort, startUrl, opts);
  ENSURE_INFLIGHT.set(key, p);
  try {
    return await p;
  } finally {
    if (ENSURE_INFLIGHT.get(key) === p) ENSURE_INFLIGHT.delete(key);
  }
}

/** How the browser currently running for a profile was opened ('hidden'/'visible'), or ''. */
function readProfileMode(profileDir) {
  try {
    const v = fs.readFileSync(path.join(profileDir, '.switcher-mode'), 'utf8').trim();
    return v === 'hidden' || v === 'visible' ? v : '';
  } catch { return ''; }
}

async function closeBrowser(port) {
  try {
    const v = await getJson(port, '/json/version', 1500);
    if (v && v.webSocketDebuggerUrl) {
      const c = connect(port, '__browser__', v.webSocketDebuggerUrl);
      await c.ready;
      await c.send('Browser.close').catch(() => {});
    }
  } catch { /* not running */ }
  // Wait for the port to actually go away (the profile dir is locked until then).
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (!(await isAlive(port))) break;
    await sleep(200);
  }
  const l = LAUNCHED.get(port);
  const profileDir = (l && l.profileDir) || PORT_PROFILE.get(port) || '';
  if (await isAlive(port)) {
    // Kill the whole tree: the launcher PID may already be gone while a child
    // browser process still owns the port and the profile.
    if (l && l.pid) killTree(l.pid);
    if (profileDir) killProfileBrowsers(profileDir);
    const killBy = Date.now() + 2500;
    while (Date.now() < killBy) {
      if (!(await isAlive(port))) break;
      await sleep(150);
    }
  }
  // Give a closing browser a moment to release the profile's single-instance lock
  // so an immediate relaunch doesn't bounce off it.
  await sleep(350);
  // Remove the stale port file so a later run never talks to a recycled port.
  if (profileDir) {
    try {
      if (readActivePort(profileDir) === port) fs.rmSync(path.join(profileDir, 'DevToolsActivePort'), { force: true });
    } catch { /* ignore */ }
  }
  LAUNCHED.delete(port);
  PORT_PROFILE.delete(port);
  releasePort(port);
}

async function bringToFront(port, target) {
  try { await send(port, target, 'Page.bringToFront'); } catch { /* ignore */ }
  // Also make sure the OS window is restored/shown, in case it started
  // minimised or hidden behind the app window.
  try {
    const w = await send(port, target, 'Browser.getWindowForTarget', { targetId: target.id });
    if (w && w.windowId != null) {
      try { await send(port, target, 'Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } }); } catch { /* ignore */ }
      await send(port, target, 'Page.bringToFront');
    }
  } catch { /* ignore */ }
}

/** Raw CDP connection object (advanced use). */
function connectRaw(port, target) {
  return connect(port, target.id, target.webSocketDebuggerUrl);
}

module.exports = {
  findBrowser, sleep, send, evalInPage, isAlive, listPages, newPage,
  allocPort, releasePort, ensureBrowser, launchProfile, readProfileMode, closeBrowser, bringToFront, portInUse,
  livePort, readActivePort, connectRaw,
};


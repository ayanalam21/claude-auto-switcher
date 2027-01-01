'use strict';
// Claude Switcher — custom chat client + multi-account orchestrator.
//
// The user only sees this app's own window (a chromeless Chrome --app window pointed at
// this local server). Each Claude account runs in its own background Chrome profile
// (headless), signed in once through a visible window when needed. Whenever the active
// account hits its usage limit, the app moves to the next account and carries the whole
// conversation over in the prompt sent to Claude.

const http = require('http');
const net = require('net');
const dns = require('dns');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const store = require('./store');
const cdp = require('./cdp');
const claude = require('./claude');
const connectors = require('./connectors');
const presence = require('./presence');
const { parseReset, buildHandoff } = require('./handoff');
const { FAVICON_ICO } = require('./favicon');
const { ICON_CSS } = require('./icon-masks');

const _rawPort = Number(process.env.SWITCHER_PORT);
const APP_PORT = Number.isInteger(_rawPort) && _rawPort >= 1 && _rawPort <= 65535 ? _rawPort : 8787;
const APP_NAME = 'claude-auto-switcher';
const APP_VERSION_NAME = '2.4.6';
const APP_VERSION = 28;
const GITHUB_OWNER = process.env.SWITCHER_GH_OWNER || 'ayanalam21';
const GITHUB_REPO = process.env.SWITCHER_GH_REPO || 'claude-auto-switcher';
const UPDATE_URL = process.env.SWITCHER_UPDATE_URL || `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const INSTALL_COMMAND = 'irm https://raw.githubusercontent.com/' + GITHUB_OWNER + '/' + GITHUB_REPO + '/main/install.ps1 | iex';
// Public download counts are cached briefly so opening Settings often does not
// burn through GitHub's unauthenticated API allowance.
let usageCacheDoc = null;
let usageCacheAt = 0;
// Terminal mode: `Claude Switcher.exe --tui` serves the same UI in the console
// (started by cas.exe, which owns the console). `--tui-server` boots the local
// server without opening the app window, used when cas.exe finds no running app.
const TUI_MODE = process.argv.includes('--tui');
const SERVE_ONLY = process.argv.includes('--tui-server');
const NO_SHELL = process.argv.includes('--no-shell') || TUI_MODE || SERVE_ONLY;

store.ensureDirs();

let accounts = [];
let accountsLoadFailed = false;
try { accounts = store.loadAccounts(); }
catch (e) { accountsLoadFailed = true; accounts = []; }
let settings = store.loadSettings();
let currentId = settings.currentId || (accounts[0] && accounts[0].Id) || null;
if (currentId && !accounts.some((a) => a && a.Id === currentId)) currentId = (accounts[0] && accounts[0].Id) || null;

// ------------------------------------------------------------------ live presence
// Every install with sharing on posts a tiny heartbeat to the relay from
// src/presence.js; the owner's tools/usage-owner.js turns those into the
// "who is using the app right now" list. Turning the setting off stops it.
let presenceIdentity = null;
let presenceTimer = null;
let presenceLast = null;
let presenceBusy = false;
let presenceStarted = false;

function presenceDisplayName() {
  if (settings && settings.presenceName) return settings.presenceName;
  try { return os.userInfo().username || os.hostname() || 'anonymous'; } catch { return os.hostname() || 'anonymous'; }
}

async function sendPresenceBeat() {
  if (presenceBusy || !settings || settings.presenceShare === false) return presenceLast;
  if (!presenceIdentity) presenceIdentity = presence.loadPresenceIdentity(store.DATA_DIR, fs, path, crypto);
  presenceBusy = true;
  try {
    const r = await presence.publishPresence({
      id: presenceIdentity.id, name: presenceDisplayName(), version: APP_VERSION_NAME,
      os: process.platform, arch: process.arch,
    });
    presenceLast = { at: new Date().toISOString(), ok: !!r.ok, error: r.ok ? '' : (r.error || 'failed') };
  } catch (e) {
    presenceLast = { at: new Date().toISOString(), ok: false, error: String((e && e.message) || e) };
  } finally {
    presenceBusy = false;
  }
  return presenceLast;
}

function schedulePresence(ms) {
  if (presenceTimer) clearTimeout(presenceTimer);
  presenceTimer = setTimeout(async () => {
    presenceTimer = null;
    if (!settings || settings.presenceShare === false) return;
    await sendPresenceBeat();
    if (settings && settings.presenceShare !== false) schedulePresence(presence.PRESENCE_HEARTBEAT_MS);
  }, ms);
  if (presenceTimer.unref) presenceTimer.unref();
}

function syncPresence() {
  if (!presenceStarted) return;
  if (presenceTimer) { clearTimeout(presenceTimer); presenceTimer = null; }
  if (!settings || settings.presenceShare === false) return;
  schedulePresence(600);
}

function startPresence() {
  if (presenceStarted) return;
  presenceStarted = true;
  presenceIdentity = presence.loadPresenceIdentity(store.DATA_DIR, fs, path, crypto);
  syncPresence();
}

const CONV_FILE = path.join(store.DATA_DIR, 'conversation.json');
const UPLOADS_DIR = path.join(store.DATA_DIR, 'uploads');
const UPLOADS_INDEX = path.join(store.DATA_DIR, 'uploads.json');
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const MAX_ATTACHMENTS = 20;
const THEMES_DIR = store.THEMES_DIR;
const MAX_THEME_BYTES = 12 * 1024 * 1024;
const THEME_EXT_MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' };
const WALLPAPER_FILE = path.join(store.DATA_DIR, 'wallpaper.jpg');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(THEMES_DIR, { recursive: true });

const conversation = loadConversation();
const historyFile = path.join(store.DATA_DIR, 'chat-history.json');
let history = [];
// Malformed rows are quarantined rather than letting one bad entry crash the
// app or get wiped by the next save.
try {
  const h = JSON.parse(fs.readFileSync(historyFile, 'utf8').replace(/^\uFEFF/, ''));
  if (Array.isArray(h)) {
    history = h
      .filter((c) => c && typeof c === 'object' && typeof c.id === 'string')
      .map((c) => ({
        ...c,
        title: typeof c.title === 'string' ? c.title : 'Chat',
        updatedAt: Number(c.updatedAt) || Date.now(),
        messages: Array.isArray(c.messages) ? c.messages.filter((m) => m && typeof m === 'object' && !Array.isArray(m)) : [],
      }));
  }
} catch { /* no history yet or unreadable; a corrupt file is left on disk untouched until the next archive */ }
function archiveChat() {
  const msgs = conversation.messages;
  // System-only notes ("Switched to ...") aren't a chat worth saving.
  if (!msgs.some((m) => m.role === 'user' || m.role === 'assistant')) return;
  const first = msgs.find((m) => m.role === 'user');
  const title = ((first && first.text) || 'Chat with attachment').slice(0, 70);
  const stored = msgs.map((m) => ({ ...m, streaming: false }));
  // A chat restored from the list is still saved under the same entry, so
  // updating it refreshes that entry instead of adding a duplicate.
  const id = runtime.currentChatId;
  const at = id ? history.findIndex((c) => c.id === id) : -1;
  if (at >= 0) {
    const entry = history[at];
    if (!entry.title) entry.title = title;
    // Keep the entry where it is (same order, same updatedAt) so opening or
    // leaving a chat never makes the list jump around.
    entry.messages = stored;
  } else {
    history.unshift({ id: id || crypto.randomBytes(12).toString('hex'), title, updatedAt: Date.now(), messages: stored });
  }
  // Keep the archive bounded: 200 most recently active chats (evict the oldest
  // by activity, not whichever entry happens to sit at the tail of the array).
  if (history.length > 200) {
    const drop = history.reduce((a, b, i) => ((b.updatedAt || 0) < (history[a].updatedAt || 0) ? i : a), 0);
    history.splice(drop, 1);
  }
}
function touchCurrentChat() {
  const id = runtime.currentChatId;
  if (!id) return;
  const e = history.find((c) => c.id === id);
  if (e) { e.updatedAt = Date.now(); saveHistory(); }
}
function saveHistory() {
  try { store.writeJsonAtomic(historyFile, history, true); } catch (e) { log('Could not save chat history: ' + e.message, 'error'); }
}
const uploads = loadUploads();

const runtime = {
  logs: [],
  views: {},          // accountId -> { state, detail, url }
  modes: {},          // accountId -> 'hidden' | 'visible'
  forceHeaded: {},    // accountId -> true if headless chrome couldn't handle the page
  loginFlow: {},      // accountId -> true while its sign-in window is open
  lastAttempt: {},
  lastSig: {},
  lastNoneLogged: 0,
  switching: null,    // { from, to, stage }
  generating: false,
  phase: '',           // what the current reply is doing (uploading / sending / answering)
  abort: { aborted: false },
  synced: { accountId: null, count: 0, files: 0 }, // how much of the conversation the live Claude page knows (files = attached in this chat, Claude caps a chat at 20)
  retryTurn: false,   // a user message is waiting for an account to become usable
  resetting: null,    // 'new' | 'restore' while the live Claude page is being moved to another chat
  currentChatId: conversation.currentChatId || null, // history entry open in the conversation
  primeTimer: null,   // pending auto-continue timer after an idle account switch
  lastDeadName: '',
  notice: null,       // latest banner/desktop notification { id, kind, title, body, at }
  noticeSeq: 0,
  lastTurn: null,     // how the last reply ended { kind, accountId, accountName, at, chars }
  sendSeen: new Map(), // clientId -> messageId so a retried send never duplicates
  seq: Date.now(),
  bootAt: Date.now(),
};

/** Record a user-facing notification (in-app banner + desktop notification + chime). */
function notice(kind, title, body, extra = {}) {
  runtime.noticeSeq += 1;
  runtime.notice = { id: runtime.noticeSeq, kind, title, body, at: Date.now(), ...extra };
  log(`${title}${body ? ' — ' + body : ''}`, kind === 'done' ? 'info' : 'warn');
  broadcast();
}

// Collision-proof ids: Date.now() is the base, but a restarted app must never
// mint the same ids as messages already stored in chat-history.json.
let idSalt = 0;
function newMsgId(prefix) {
  idSalt = (idSalt + 1) % 1296;
  return (prefix || 'm') + Date.now().toString(36) + idSalt.toString(36).padStart(2, '0') + crypto.randomBytes(2).toString('hex');
}
function dedupeMsgIds() {
  const seen = new Set();
  for (const list of [conversation.messages, ...history.map((h) => (h && h.messages) || [])]) {
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      if (!m.id || seen.has(m.id)) m.id = newMsgId('m');
      seen.add(m.id);
    }
  }
}
dedupeMsgIds();
if (runtime.currentChatId && !history.some((c) => c.id === runtime.currentChatId)) runtime.currentChatId = null;

const sseClients = new Set();
let uiHtmlCache = null;
function UI_HTML() {
  if (uiHtmlCache == null) {
    try {
      const mod = require('./ui.html');
      uiHtmlCache = typeof mod === 'string' ? mod : (mod && mod.default) || '';
    } catch { uiHtmlCache = ''; }
    if (!uiHtmlCache) uiHtmlCache = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  }
  return uiHtmlCache;
}

let localHtmlCache = null;
function LOCAL_HTML() {
  if (localHtmlCache == null) {
    try {
      const mod = require('./local.html');
      localHtmlCache = typeof mod === 'string' ? mod : (mod && mod.default) || '';
    } catch { localHtmlCache = ''; }
    if (!localHtmlCache) localHtmlCache = fs.readFileSync(path.join(__dirname, 'local.html'), 'utf8');
  }
  return localHtmlCache;
}

// ------------------------------------------------------------------ helpers

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  bmp: 'image/bmp', svg: 'image/svg+xml', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', ico: 'image/x-icon',
  mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', mpg: 'video/mpeg', mpeg: 'video/mpeg', '3gp': 'video/3gpp', ogv: 'video/ogg',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', aac: 'audio/aac',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
  js: 'text/javascript', ts: 'text/plain', html: 'text/html', css: 'text/css', xml: 'application/xml', log: 'text/plain',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', gz: 'application/gzip', tar: 'application/x-tar',
};

function extOf(name) {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function mimeFromName(name, given) {
  if (given && /^[\w.+-]+\/[\w.+-]+/.test(given)) return given.split(';')[0].trim().toLowerCase();
  return MIME_BY_EXT[extOf(name)] || 'application/octet-stream';
}

function kindOf(mime, name) {
  const e = extOf(name);
  if (/^image\//.test(mime) || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif', 'svg'].includes(e)) return 'image';
  if (/^video\//.test(mime) || ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'mpg', 'mpeg', '3gp', 'ogv'].includes(e)) return 'video';
  if (/^audio\//.test(mime) || ['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'].includes(e)) return 'audio';
  return 'file';
}

function safeUploadName(raw) {
  let s = String(raw == null ? '' : raw).split(/[\\/]/).pop() || 'file';
  s = s.replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!s || s === '.' || s === '..') s = 'file';
  if (s.length > 150) {
    const ext = path.extname(s).slice(0, 16);
    s = s.slice(0, Math.max(1, 150 - ext.length)) + ext;
  }
  // Windows device names (CON, NUL, COM1, CON.txt …) can never be opened as
  // ordinary files; prefixing keeps the upload usable on every filesystem.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) s = '_' + s;
  return s;
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function publicUpload(u) {
  return { id: u.id, name: u.name, mime: u.mime, size: u.size, kind: kindOf(u.mime, u.name), url: '/api/uploads/' + u.id };
}

function loadUploads() {
  const out = {};
  try {
    const raw = JSON.parse(fs.readFileSync(UPLOADS_INDEX, 'utf8'));
    for (const [id, m] of Object.entries(raw || {})) {
      if (!m || !/^[a-f0-9]{8,40}$/.test(id)) continue;
      const file = safeUploadName(m.file || m.name || 'file');
      const filePath = path.join(UPLOADS_DIR, id, file);
      let st = null;
      try { st = fs.statSync(filePath); } catch { continue; }
      out[id] = {
        id, name: m.name || file, mime: m.mime || mimeFromName(file),
        size: st.size, file, createdAt: m.createdAt || Date.now(),
      };
    }
  } catch { /* first run */ }
  return out;
}

function saveUploads() {
  try { store.writeJsonAtomic(UPLOADS_INDEX, uploads, true); } catch { /* ignore */ }
}

function referencedUploadIds() {
  const s = new Set();
  for (const m of [...conversation.messages, ...history.flatMap(c=>c.messages || [])]) {
    if (Array.isArray(m.attachments)) for (const a of m.attachments) if (a && a.id) s.add(a.id);
  }
  return s;
}

function deleteUploadDir(id) {
  try { fs.rmSync(path.join(UPLOADS_DIR, id), { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); } catch { /* ignore */ }
}

function removeUpload(id) {
  if (!uploads[id]) return false;
  delete uploads[id];
  deleteUploadDir(id);
  saveUploads();
  return true;
}

// ------------------------------------------------------------------ Claude progress images
// Pictures Claude drops into a reply while working (progress screenshots, tool
// result images). The page hands them over as data URLs; they are stored on
// disk under DATA_DIR/claude-images and referenced by a small metadata record
// so the conversation JSON and the SSE stream stay light.

const CLAUDE_IMAGES_DIR = path.join(store.DATA_DIR, 'claude-images');
const CLAUDE_IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const MAX_CLAUDE_IMAGE_BYTES = 8 * 1024 * 1024;

function saveClaudeImage(img) {
  if (!img || typeof img.data !== 'string') return null;
  const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(img.data);
  if (!m) return null;
  const rawExt = m[1].toLowerCase();
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length || buf.length > MAX_CLAUDE_IMAGE_BYTES) return null;
  const id = crypto.createHash('sha1').update(img.data).digest('hex').slice(0, 20);
  const file = id + '.' + ext;
  const target = path.join(CLAUDE_IMAGES_DIR, file);
  try {
    fs.mkdirSync(CLAUDE_IMAGES_DIR, { recursive: true });
    if (!fs.existsSync(target)) {
      const tmp = target + '.part';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, target);
    }
  } catch { return null; }
  const alt = String(img.alt || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const name = alt && /\.[a-z0-9]{2,5}$/i.test(alt) ? alt : (alt ? alt + '.' + ext : 'claude-image.' + ext);
  return { id, name, mime: CLAUDE_IMAGE_TYPES[ext] || rawExt, size: buf.length, kind: 'image', url: '/api/claude-images/' + file };
}

/** Merge newly seen page images into an assistant message. Returns true when the list changed. */
function applyClaudeImages(asst, imgs) {
  if (!asst || !Array.isArray(imgs) || !imgs.length) return false;
  const list = Array.isArray(asst.images) ? asst.images : [];
  const have = new Set(list.map((x) => x && x.id));
  let added = false;
  for (const img of imgs) {
    const rec = saveClaudeImage(img);
    if (!rec || have.has(rec.id)) continue;
    have.add(rec.id);
    list.push(rec);
    added = true;
  }
  if (added) asst.images = list;
  return added;
}

// ------------------------------------------------------------------ downloads folder

function expandDownloadPath(raw) {
  let s = String(raw || '').replace(/%([^%]+)%/g, (m, name) => (process.env[name] != null ? process.env[name] : m));
  if (s === '~') s = os.homedir();
  else if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  return s;
}

/** Where downloads from Claude / the app are saved (user setting, else ~/Downloads). */
function downloadsDir() {
  const raw = expandDownloadPath(String(settings.downloadDir || '').trim()).replace(/^"+|"+$/g, '').trim();
  if (!raw) return store.defaultDownloadDir();
  // A relative path resolves against the user's home folder — never against
  // the process working directory (which differs between exe and `npm start`).
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(os.homedir(), raw.replace(/^[\\/]+/, ''));
}

function uniqueFilePath(dir, name) {
  const safe = safeUploadName(name || 'download');
  const ext = path.extname(safe);
  const base = ext ? safe.slice(0, -ext.length) : safe;
  let target = path.join(dir, safe);
  for (let i = 1; i <= 999 && fs.existsSync(target); i++) target = path.join(dir, base + ' (' + i + ')' + ext);
  return target;
}

/** Cache the desktop's own wallpaper so the Glass theme can frost over it. */
function wallpaperUrl() {
  try {
    const st = fs.statSync(WALLPAPER_FILE);
    if (st.size > 4096) return '/api/wallpaper?v=' + Math.round(st.mtimeMs);
  } catch { /* none yet */ }
  return '';
}

function wallpaperMime() {
  let fd = null;
  try {
    fd = fs.openSync(WALLPAPER_FILE, 'r');
    const b = Buffer.alloc(12);
    fs.readSync(fd, b, 0, 12, 0);
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
    if (b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  } catch { /* ignore */ } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return 'image/jpeg';
}

function wallpaperCandidates() {
  const out = [];
  try {
    const r = spawnSync('reg', ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'WallPaper'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = /WallPaper\s+REG_\w+\s+(.+)/i.exec(String(r.stdout || ''));
    if (m && m[1]) out.push(m[1].trim());
  } catch { /* ignore */ }
  const themes = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes');
  const cached = path.join(themes, 'CachedFiles');
  try {
    for (const f of fs.readdirSync(cached)) {
      if (/\.(jpe?g|png|bmp|webp|gif)$/i.test(f)) out.push(path.join(cached, f));
    }
  } catch { /* ignore */ }
  out.push(path.join(themes, 'TranscodedWallpaper'));
  return out;
}

let wallpaperCheckedAt = 0;
/** Re-copy the desktop wallpaper when Windows has switched to a newer one. */
function refreshWallpaperIfChanged() {
  if (settings.themePreset !== 'glass') return;
  const now = Date.now();
  if (now - wallpaperCheckedAt < 20000) return;
  wallpaperCheckedAt = now;
  let newest = 0;
  let newestSrc = '';
  for (const src of wallpaperCandidates()) {
    try {
      const st = fs.statSync(src);
      if (st.isFile() && st.size >= 8192 && st.size <= 48 * 1024 * 1024 && st.mtimeMs > newest) { newest = st.mtimeMs; newestSrc = src; }
    } catch { /* ignore */ }
  }
  if (!newest) return;
  let cached = 0;
  try { cached = fs.statSync(WALLPAPER_FILE).mtimeMs; } catch { /* none yet */ }
  if (newest > cached + 1000 || !cached) syncWallpaper(newestSrc);
}

/** Copy the desktop wallpaper (no screenshots of windows) into the data folder. */
function syncWallpaper(preferredSrc) {
  const tmp = WALLPAPER_FILE + '.tmp';
  const list = preferredSrc ? [preferredSrc, ...wallpaperCandidates().filter((s) => s !== preferredSrc)] : wallpaperCandidates();
  for (const src of list) {
    try {
      const st = fs.statSync(src);
      if (!st.isFile() || st.size < 8192 || st.size > 48 * 1024 * 1024) continue;
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, WALLPAPER_FILE);
      return true;
    } catch { /* try next */ }
  }
  return false;
}

const EXT_BY_MIME = (() => {
  const out = {};
  for (const [e, m] of Object.entries(MIME_BY_EXT)) if (!out[m]) out[m] = e;
  out['text/html'] = 'html'; out['text/plain'] = 'txt'; out['application/octet-stream'] = '';
  return out;
})();
function extFromMime(mime) {
  return EXT_BY_MIME[String(mime || '').split(';')[0].trim().toLowerCase()] || '';
}

function saveHandoffCopy(deadName, nextName, transcript, h) {
  if (!settings.handoffSaveFile) return '';
  try {
    const dir = downloadsDir();
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const who = String(nextName || 'account').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'account';
    const lines = [
      '# Claude Switcher handoff',
      '',
      '- From: ' + (deadName || 'previous account'),
      '- To: ' + (nextName || 'next account'),
      '- Saved: ' + new Date().toLocaleString(),
    ];
    if (Array.isArray(transcript) && transcript.length) {
      lines.push('', '## Transcript', '');
      for (const m of transcript) lines.push((m.role === 'user' ? '**User:** ' : '**Assistant:** ') + String(m.text || '').trim(), '');
    }
    lines.push('## Handoff prompt', '', h && h.text ? h.text : '');
    const target = uniqueFilePath(dir, 'handoff-' + stamp + '-' + who + '.md');
    fs.writeFileSync(target, lines.join('\n'), 'utf8');
    log(`Handoff copy saved to ${target}`);
    return target;
  } catch (e) {
    log('Could not save the handoff copy: ' + e.message, 'warn');
    return '';
  }
}

/** Drop attachment files nothing in the conversation points at anymore. */
function sweepUploads(force) {
  const refs = referencedUploadIds();
  const cutoff = Date.now() - 24 * 3600 * 1000;
  const forceCutoff = Date.now() - 60 * 60 * 1000; // forced sweeps still spare fresh drafts for an hour
  let changed = false;
  for (const id of Object.keys(uploads)) {
    if (refs.has(id)) continue;
    const at = uploads[id].createdAt || 0;
    if ((force && at < forceCutoff) || at < cutoff) {
      delete uploads[id];
      deleteUploadDir(id);
      changed = true;
    }
  }
  if (changed) saveUploads();
}

function messagePromptText(m) {
  // A plugin message keeps the typed `/command …` in `text` for the bubble and
  // the expanded prompt in `prompt` for Claude and for the handoff transcript.
  const base = m && typeof m.prompt === 'string' && m.prompt.trim()
    ? m.prompt.trim()
    : (m && typeof m.text === 'string' ? m.text.trim() : '');
  const atts = m && Array.isArray(m.attachments) ? m.attachments : [];
  if (!atts.length) return base;
  const names = atts.map((a) => a && a.name).filter(Boolean).join(', ');
  const note = `[The user attached ${atts.length === 1 ? 'a file' : atts.length + ' files'}: ${names}]`;
  return base ? base + '\n\n' + note : note;
}

function loadConversation() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONV_FILE, 'utf8'));
    if (raw && Array.isArray(raw.messages)) {
      const clean = raw.messages.filter((m) => m && typeof m === 'object' && !Array.isArray(m));
      for (const m of clean) {
        m.streaming = false;
        if (Array.isArray(m.attachments)) {
          m.attachments = m.attachments
            .filter((a) => a && typeof a.id === 'string' && typeof a.name === 'string')
            .map((a) => ({
              id: a.id, name: a.name,
              mime: a.mime || mimeFromName(a.name),
              size: Number(a.size) || 0,
              kind: a.kind || kindOf(a.mime || mimeFromName(a.name), a.name),
            }));
          if (!m.attachments.length) delete m.attachments;
        } else delete m.attachments;
        if (Array.isArray(m.artifacts)) {
          m.artifacts = m.artifacts
            .filter((a) => a && typeof a.id === 'string' && /^[a-f0-9]{20}$/.test(a.id) && typeof a.name === 'string')
            .map((a) => ({
              id: a.id, name: a.name,
              title: typeof a.title === 'string' && a.title ? a.title : a.name.replace(/\.[^.]+$/, ''),
              mime: a.mime || mimeFromName(a.name),
              size: Number(a.size) || 0,
              kind: a.kind === 'html' || a.kind === 'image' ? a.kind : artifactKind(a.name, a.mime || ''),
            }));
          if (!m.artifacts.length) delete m.artifacts;
        } else delete m.artifacts;
        if (m.artifactsChecked === true) m.artifactsChecked = true; else delete m.artifactsChecked;
        if (Array.isArray(m.images)) {
          m.images = m.images
            .filter((a) => a && typeof a.id === 'string' && /^[a-f0-9]{20}$/.test(a.id)
              && typeof a.url === 'string' && /^\/api\/claude-images\/[a-f0-9]{20}\.(png|jpe?g|webp|gif)$/i.test(a.url))
            .map((a) => ({
              id: a.id,
              name: typeof a.name === 'string' && a.name ? a.name : 'claude-image',
              mime: a.mime || 'image/png',
              size: Number(a.size) || 0,
              kind: 'image',
              url: a.url,
            }));
          if (!m.images.length) delete m.images;
        } else delete m.images;
      }
      return { messages: clean, currentChatId: typeof raw.currentChatId === 'string' ? raw.currentChatId : '' };
    }
  } catch { /* first run */ }
  return { messages: [], currentChatId: '' };
}

let convSaveTimer = null;
function saveConversation() {
  clearTimeout(convSaveTimer);
  convSaveTimer = setTimeout(() => {
    try {
      store.writeJsonAtomic(CONV_FILE, { messages: conversation.messages, currentChatId: runtime.currentChatId || '' }, true);
    } catch { /* ignore */ }
  }, 250);
}

function log(msg, level = 'info') {
  const entry = { t: new Date().toISOString(), level, msg };
  runtime.logs.push(entry);
  if (runtime.logs.length > 80) runtime.logs.shift();
  // In terminal mode the console belongs to the TUI (or to cas.exe): writing
  // log lines to stdout would scribble over the interface.
  if (!TUI_MODE && !SERVE_ONLY) {
    try { console.log(`[${new Date().toLocaleTimeString()}] ${msg}`); } catch { /* no console in GUI exe */ }
  }
}

function findAccount(id) {
  return accounts.find((a) => a.Id === id) || null;
}

function saveAccounts() {
  if (accountsLoadFailed && !accounts.length) return; // never overwrite a damaged file with an empty list
  try { store.saveAccounts(accounts); }
  catch (e) { log('Could not save accounts: ' + (e && e.message ? e.message : e), 'error'); }
}

function saveSettings() {
  settings.currentId = currentId;
  store.saveSettings(settings);
}

function setCurrent(id) {
  if (!findAccount(id)) return false;
  currentId = id;
  const a = findAccount(id);
  if (a) a.LastUsedAt = new Date().toISOString();
  saveSettings();
  saveAccounts();
  return true;
}

/** True while an automatic switch is reading from or writing to this account. */
function switchBusyFor(id) {
  return !!(runtime.switching && (runtime.switching.from === id || runtime.switching.to === id));
}

function publicSettings() {
  const out = { ...settings };
  out.themeBgUrl = settings.themePreset === 'image' && settings.themeImage
    ? 'url("/api/theme/image?v=' + encodeURIComponent(settings.themeImage) + '")' : '';
  out.wallpaperUrl = wallpaperUrl();
  out.downloadDirResolved = downloadsDir();
  return out;
}

let updateCache = null; // { at, data }

function compareVersions(a, b) {
  const parse = (v) => {
    const s = String(v || '').trim().replace(/^v/i, '').split('+')[0];
    const dash = s.indexOf('-');
    const nums = (dash >= 0 ? s.slice(0, dash) : s).split('.').map((n) => parseInt(n, 10) || 0);
    return { nums, pre: dash >= 0 ? s.slice(dash + 1) : '' };
  };
  const va = parse(a), vb = parse(b);
  const len = Math.max(va.nums.length, vb.nums.length);
  for (let i = 0; i < len; i++) {
    const d = (va.nums[i] || 0) - (vb.nums[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  const parts = (s) => s.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p));
  const cmpPre = (a, b) => {
    const pa = parts(a), pb = parts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      if (pa[i] === undefined) return -1;
      if (pb[i] === undefined) return 1;
      if (pa[i] === pb[i]) continue;
      const an = typeof pa[i] === 'number', bn = typeof pb[i] === 'number';
      if (an && bn) return pa[i] > pb[i] ? 1 : -1;
      if (an !== bn) return an ? -1 : 1; // numeric identifiers sort below alphanumeric
      return pa[i] > pb[i] ? 1 : -1;
    }
    return 0;
  };
  if (va.pre && !vb.pre) return -1;   // a prerelease sorts below its release
  if (!va.pre && vb.pre) return 1;
  if (va.pre && vb.pre) return cmpPre(va.pre, vb.pre);
  return 0;
}

async function checkLatestRelease(force) {
  if (!force && updateCache && Date.now() - updateCache.at < 10 * 60 * 1000) return updateCache.data;
  let data;
  try {
    const r = await fetch(UPDATE_URL, {
      headers: { 'User-Agent': 'claude-auto-switcher', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) {
      const remain = r.headers.get('x-ratelimit-remaining');
      const reset = Number(r.headers.get('x-ratelimit-reset') || 0);
      if (r.status === 404) throw new Error('No published release was found yet.');
      if ((r.status === 403 || r.status === 429 || r.headers.get('retry-after')) &&
          (remain === '0' || r.status === 429 || r.headers.get('retry-after'))) {
        const retry = Number(r.headers.get('retry-after') || 0);
        const mins = reset ? Math.max(0, Math.ceil((reset * 1000 - Date.now()) / 60000)) : (retry ? Math.ceil(retry / 60) : 0);
        throw new Error('GitHub rate limit reached' + (mins ? ' — try again in about ' + mins + ' min.' : '.'));
      }
      throw new Error(`GitHub replied ${r.status}.`);
    }
    const rel = await r.json();
    const tag = String(rel.tag_name || '').replace(/^v/i, '');
    if (!tag) throw new Error('GitHub did not report a version.');
    data = {
      ok: true,
      current: APP_VERSION_NAME,
      latest: tag,
      tag: String(rel.tag_name || ('v' + tag)),
      url: String(rel.html_url || ''),
      installCommand: INSTALL_COMMAND,
      updateAvailable: compareVersions(tag, APP_VERSION_NAME) > 0,
    };
  } catch (e) {
    data = {
      ok: false,
      current: APP_VERSION_NAME,
      installCommand: INSTALL_COMMAND,
      error: e && e.name === 'TimeoutError' ? 'GitHub took too long to answer.' : (e && e.message ? e.message : 'Could not reach GitHub.'),
    };
  }
  // Only successful answers are cached for the full 10 minutes; a transient
  // failure should not hide a release for the next ten minutes.
  updateCache = data.ok ? { at: Date.now(), data } : null;
  return data;
}

function publicState() {
  return {
    app: APP_NAME,
    version: APP_VERSION,
    versionName: APP_VERSION_NAME,
    installCommand: INSTALL_COMMAND,
    accounts: accounts.map((a) => ({
      Id: a.Id,
      Name: a.Name,
      Email: a.Email || '',
      Type: a.Type || '',
      Status: a.Status || 'unknown',
      LimitedUntil: a.LimitedUntil || null,
      LastLimitDetail: a.LastLimitDetail || '',
      LastUsedAt: a.LastUsedAt || '',
      view: runtime.views[a.Id] || null,
      isCurrent: a.Id === currentId,
      loginPending: !!runtime.loginFlow[a.Id],
    })),
    currentId,
    settings: publicSettings(),
    modelChoices: store.MODEL_CHOICES,
    effortChoices: store.EFFORT_CHOICES,
    switching: runtime.switching,
    notice: runtime.notice,
    lastTurn: runtime.lastTurn,
    generating: runtime.generating,
    phase: runtime.phase || '',
    resetting: runtime.resetting || '',
    conversation: conversation.messages,
    chatHistory: history.map(({id,title,updatedAt})=>({id,title,updatedAt})),
    currentChatId: runtime.currentChatId || '',
    logs: runtime.logs,
    connectors: connectors.publicConnectors(),
    plugins: connectors.publicPlugins(),
    marketplaces: connectors.publicMarketplaces(),
    popularPlugins: connectors.listPopularPlugins(),
    workflows: connectors.listWorkflows(),
    browser: cdp.findBrowser(),
    dataDir: store.DATA_DIR,
  };
}

function broadcast() {
  if (!sseClients.size) return;
  let payload;
  try { payload = `data: ${JSON.stringify(publicState())}\n\n`; } catch { return; }
  for (const res of sseClients) {
    try {
      const ok = res.write(payload);
      // A client that stopped reading (sleeping tab, dead socket) must not
      // grow Node's write buffer forever — drop it; the UI resyncs on reconnect.
      if (!ok && res.writableLength > 2 * 1024 * 1024) {
        sseClients.delete(res);
        try { res.destroy(); } catch { /* ignore */ }
      }
    } catch (e) {
      sseClients.delete(res);
      try { res.destroy(); } catch { /* ignore */ }
    }
  }
}

connectors.configure({ log, onChange: broadcast });

let lastStreamPush = 0;
function broadcastThrottled() {
  const now = Date.now();
  if (now - lastStreamPush < 130) return;
  lastStreamPush = now;
  broadcast();
}

function addSystem(text) {
  conversation.messages.push({ id: newMsgId('s'), role: 'system', text, ts: Date.now() });
  saveConversation();
  broadcast();
}

function safeDetect(port, target) {
  return claude.detect(port, target).catch(() => null);
}

async function getLiveTarget(acc) {
  const port = await cdp.livePort(store.profileDir(acc.Id));
  if (!port) return { port: null, target: null };
  const pages = await cdp.listPages(port);
  return { port, target: claude.findClaudeTarget(pages) };
}

const AUTH_PAGE_RE = /^https?:\/\/(accounts\.google\.com|auth\.anthropic\.com)\/|^https?:\/\/claude\.(ai|com)\/(login|signin|oauth|magic-link)/i;

async function ensureClaudeTab(port, url = claude.CLAUDE_URL) {
  let pages = await cdp.listPages(port);
  for (let i = 0; i < 10 && !pages.length; i++) { await cdp.sleep(250); pages = await cdp.listPages(port); }
  let target = claude.findClaudeTarget(pages);
  if (target) return target;
  if (pages.length) {
    // Never navigate an in-progress sign-in page (Google OAuth, magic link,
    // Anthropic auth) back to claude.ai — that kills the login mid-flow.
    if (pages.some((p) => AUTH_PAGE_RE.test(String(p.url || '')))) return null;
    const blank = pages.find((p) => !p.url || p.url === 'about:blank' || /^chrome-error:/i.test(String(p.url)));
    if (!blank) return null;
    target = blank;
    await cdp.send(port, target, 'Page.navigate', { url });
    await cdp.sleep(500);
    return target;
  }
  target = await cdp.newPage(port, url);
  await cdp.sleep(500);
  return target;
}

function fmtReset(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? time : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}

function noticeNoUsable() {
  if (!accounts.length) return;
  if (accounts.some((a) => a.Status === 'expired' || a.Status === 'login')) {
    notice('expired', 'No usable account left', 'Sign in to an account (or add another one) to keep the chat going.');
    return;
  }
  const nextReset = accounts
    .filter((a) => a.Status === 'limited' && a.LimitedUntil)
    .map((a) => new Date(a.LimitedUntil).getTime())
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)[0];
  notice('exhausted', 'All accounts are out of usage', nextReset
    ? `The next limit resets at ${fmtReset(nextReset)} — your message goes through automatically after that.`
    : 'Waiting for a usage limit to reset.');
}

function markTurnDone(acc, text) {
  runtime.lastTurn = { kind: 'done', accountId: acc.Id, accountName: acc.Name, at: Date.now(), chars: (text || '').length };
  notice('done', `Done — ${acc.Name} finished answering`, '');
}

function markAccountDead(acc, det) {
  if (det.state === 'limited') {
    const now = Date.now();
    const reset = parseReset(det.text, new Date(now)) || new Date(now + settings.cooldownMinutes * 60000);
    // Repeated detection of the same banner must not push the reset further
    // into the future (relative copy like "resets in 5 hours" would otherwise
    // re-arm forever). Keep an existing later reset, but allow a sooner one.
    const prev = acc.LimitedUntil ? new Date(acc.LimitedUntil).getTime() : 0;
    const useReset = prev > now && reset.getTime() > prev ? new Date(prev) : reset;
    const changed = acc.Status !== 'limited' || !acc.LimitedUntil;
    acc.Status = 'limited';
    acc.LimitedUntil = useReset.toISOString();
    acc.LastLimitDetail = (det.detail || '').slice(0, 300);
    runtime.views[acc.Id] = { state: 'limited', detail: det.detail || '', url: det.url || '' };
    if (changed) {
      log(`${acc.Name}: out of usage${det.detail ? ' — ' + det.detail : ''} (resets ${useReset.toLocaleTimeString()})`, 'warn');
      notice('limit', `${acc.Name} is out of usage`, `Out until ${fmtReset(useReset)}${det.detail ? ' — ' + det.detail : ''}`);
    }
  } else {
    const changed = acc.Status !== 'expired';
    acc.Status = 'expired';
    acc.LimitedUntil = null;
    acc.LastLimitDetail = (det.detail || 'Sign-in required').slice(0, 300);
    runtime.views[acc.Id] = { state: 'expired', detail: det.detail || '', url: det.url || '' };
    if (changed) {
      log(`${acc.Name}: session expired — needs a re-login`, 'warn');
      notice('expired', `${acc.Name} needs a sign-in`, det.detail ? String(det.detail).slice(0, 200) : 'The session expired.');
    }
  }
  saveAccounts();
}

async function shutdownHiddenBrowser(acc) {
  if (runtime.modes[acc.Id]) {
    const live = await cdp.livePort(store.profileDir(acc.Id));
    if (live) await cdp.closeBrowser(live);
  }
  delete runtime.modes[acc.Id];
  acc.Port = null;
  saveAccounts();
}

// ------------------------------------------------------------------ browser / page management

/** Open the visible sign-in window for an account and start watching for completion. */
async function startLoginFlow(acc) {
  runtime.loginFlow[acc.Id] = Date.now();
  const profileDir = store.profileDir(acc.Id);
  try {
    // The sign-in window has to be a real visible window. Reuse it only if this
    // process already opened a visible one for the profile; anything else
    // (e.g. a hidden background browser left from chatting or a previous run)
    // is closed so a fresh visible window can open instead.
    const live = await cdp.livePort(profileDir);
    if (live && runtime.modes[acc.Id] !== 'visible') await cdp.closeBrowser(live);
    const port = await cdp.ensureBrowser(profileDir, null, claude.CLAUDE_URL, { hidden: false });
    acc.Port = port;
    runtime.modes[acc.Id] = 'visible';
    acc.Status = acc.Status === 'limited' ? 'limited' : 'login';
    saveAccounts();
    const target = await ensureClaudeTab(port);
    await cdp.bringToFront(port, target);
    runtime.views[acc.Id] = { state: 'login', detail: 'Waiting for sign-in', url: '' };
    log(`${acc.Name}: sign-in window opened — log in to Claude there.`);
    broadcast();
    return { port, target };
  } catch (e) {
    runtime.loginFlow[acc.Id] = false;
    throw e;
  }
}

async function finishLogin(acc, port, target) {
  let email = '';
  try { const info = await claude.getAccountInfo(port, target); if (info && info.email) email = info.email; } catch { /* ignore */ }
  const det = await safeDetect(port, target);
  if (det && det.state === 'limited') {
    // signed in but this account is also out of usage
    runtime.loginFlow[acc.Id] = false;
    await cdp.closeBrowser(port);
    acc.Port = null;
    delete runtime.modes[acc.Id];
    if (email && !acc.Email) acc.Email = email;
    markAccountDead(acc, det);
    log(`${acc.Name}: signed in${email ? ' as ' + email : ''}, but it is out of usage right now.`, 'warn');
    broadcast();
    if (currentId === acc.Id) {
      if (settings.autoSwitch) await switchAwayFrom(acc, det);
      else log('Auto-switch is off — staying on ' + acc.Name + '. You can switch from the sidebar.', 'warn');
    }
    return;
  }
  runtime.loginFlow[acc.Id] = false;
  if (email && !acc.Email) acc.Email = email;
  if (port && (await cdp.isAlive(port))) await cdp.closeBrowser(port);
  acc.Port = null;
  delete runtime.modes[acc.Id];
  acc.Status = 'ready';
  acc.LimitedUntil = null;
  acc.LastLimitDetail = '';
  saveAccounts();
  runtime.views[acc.Id] = { state: 'ready', detail: '', url: '' };
  log(`${acc.Name}: signed in${email ? ' as ' + email : ''} — ready.`);
  broadcast();
  // A message sent before the re-login must go out now that the account is usable.
  if (pendingUserMessage()) runtime.retryTurn = true;
  try { await maybeRetryTurn(); } catch (e) { log('Retry failed: ' + e.message, 'error'); }
}

/** Wait for the composer, but stop early if the page turns out to be a login / limit screen. */
async function waitChatReady(port, target, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    // Check the page state first: a limited/expired page can still show a composer.
    let det = null;
    try { det = await claude.detect(port, target); } catch { /* navigating */ }
    if (det && det.state === 'limited') return { limited: true, detection: det };
    if (det && det.state === 'expired') return { expired: true, detail: det.detail || 'Session expired' };
    if (det && det.state === 'login') return { login: true };

    let rd = null;
    try { rd = await claude.waitReady(port, target, 700); } catch { /* navigating */ }
    if (rd && rd.ready) return { ready: true };
    if (rd && rd.reason === 'login') return { login: true };
    last = rd;
    await cdp.sleep(250);
  }
  return { ready: false, reason: (last && last.reason) || 'timeout' };
}

/**
 * Make sure this account has a background (headless) Claude page that is ready to chat.
 * Resets runtime.synced when the page is fresh.
 */
async function ensureChatPage(acc, opts = {}) {
  const profileDir = store.profileDir(acc.Id);
  let port = await cdp.livePort(profileDir);
  let launched = false;
  let adopted = false;
  let syncReset = false;
  const resetSynced = () => { syncReset = true; runtime.synced = { accountId: acc.Id, count: 0, files: 0 }; };

  // A browser that is alive for this exact profile but unknown to this process was
  // left over by a previous app run. Adopt it as-is (don't kill it) and force a
  // handoff on the next send so the conversation still carries over.
  if (port && !runtime.modes[acc.Id]) {
    runtime.modes[acc.Id] = cdp.readProfileMode(profileDir) || 'hidden';
    resetSynced();
    adopted = true;
  }
  const mode = runtime.modes[acc.Id];
  const reuse = port && mode && (mode === 'visible' || !runtime.forceHeaded[acc.Id]);
  if (!reuse) {
    if (port) await cdp.closeBrowser(port);
    const hidden = !runtime.forceHeaded[acc.Id];
    try {
      port = await cdp.ensureBrowser(profileDir, null, claude.CLAUDE_URL, { hidden });
      runtime.modes[acc.Id] = hidden ? 'hidden' : 'visible';
      launched = true;
    } catch (e) {
      return { ok: false, reason: e.message };
    }
    resetSynced();
  }
  if (acc.Port !== port) { acc.Port = port; saveAccounts(); }

  let pages = await cdp.listPages(port);
  for (let i = 0; i < 10 && !pages.length; i++) { await cdp.sleep(250); pages = await cdp.listPages(port); }
  let target = claude.findClaudeTarget(pages);
  let justOpened = false;
  if (!target) {
    if (pages.length) {
      target = pages[0];
      await cdp.send(port, target, 'Page.navigate', { url: claude.CLAUDE_URL });
    } else {
      target = await cdp.newPage(port, claude.CLAUDE_URL);
    }
    justOpened = true;
    resetSynced();
  }

  let wait = await waitChatReady(port, target, justOpened || launched ? 30000 : 12000);

  if (!wait.ready && !wait.login && !wait.expired && !wait.limited && launched && runtime.modes[acc.Id] === 'hidden') {
    // Headless page didn't become usable — could be a browser challenge. Retry headed.
    log(`${acc.Name}: background page did not load — retrying in a normal window.`, 'warn');
    runtime.forceHeaded[acc.Id] = true;
    await cdp.closeBrowser(port);
    try {
      port = await cdp.ensureBrowser(profileDir, null, claude.CLAUDE_URL, { hidden: false });
      runtime.modes[acc.Id] = 'visible';
      acc.Port = port;
      saveAccounts();
      target = await ensureClaudeTab(port);
      wait = await waitChatReady(port, target, 25000);
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }
  if (wait.login || wait.expired) return { ok: false, needsLogin: true, reason: 'sign-in required' };
  if (wait.limited) return { ok: false, limited: true, detection: wait.detection, reason: 'usage limit' };
  if (!wait.ready) return { ok: false, reason: wait.reason || 'page did not load' };

  if (opts.fresh) {
    try {
      await cdp.send(port, target, 'Page.navigate', { url: claude.CLAUDE_URL });
      await cdp.sleep(500);
      wait = await waitChatReady(port, target, 25000);
      resetSynced();
      if (wait.login || wait.expired) return { ok: false, needsLogin: true, reason: 'sign-in required' };
      if (wait.limited) return { ok: false, limited: true, detection: wait.detection, reason: 'usage limit' };
      if (!wait.ready) return { ok: false, reason: 'could not open a new chat' };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  }

  if (clearExpiredLimit(acc)) saveAccounts();
  runtime.views[acc.Id] = { state: 'ok', detail: '', url: '' };
  return { ok: true, port, target, syncReset };
}

/** The Claude tab redirects /new to /chat/<id> on the first message; re-read
 *  the live URL so the next turn's targetChanged check compares like for like. */
async function refreshTargetUrl(page, fallback) {
  try {
    const pages = await cdp.listPages(page.port);
    const t = pages.find((p) => p.id === (page.target && page.target.id));
    if (t && t.url) {
      if (page.target) page.target.url = t.url;
      return t.url;
    }
  } catch { /* keep fallback */ }
  return fallback || '';
}

// ------------------------------------------------------------------ artifacts (files Claude writes in chat)
// Claude renders file artifacts as cards inside claude.ai; this client shows its
// own transcript, so artifacts are pulled from the chat API after each reply,
// saved under DATA_DIR/artifacts and rendered as cards with a preview and Save.

const ARTIFACTS_DIR = path.join(store.DATA_DIR, 'artifacts');
const artifactHost = { server: null, port: 0, starting: null, entries: new Map() };

function safeArtifactName(name) {
  let base = String(name || '').split(/[\\/]/).pop().replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim();
  base = base.replace(/[. ]+$/, '');
  if (!base) base = 'artifact.txt';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) base = '_' + base;
  if (base.length > 120) {
    const ext = path.extname(base).slice(0, 12);
    base = base.slice(0, 120 - ext.length) + ext;
  }
  return base;
}
function artifactKind(name, mime) {
  if (/^text\/html/i.test(mime) || /\.html?$/i.test(name)) return 'html';
  if (/^image\//i.test(mime) || /\.svg$/i.test(name)) return 'image';
  if (/^text\//i.test(mime) || /^application\/(json|xml|javascript|x-javascript|x-python|x-sh|sql|x-yaml|toml)/i.test(mime)
    || /\.(txt|md|markdown|json|csv|tsv|log|xml|ya?ml|toml|ini|cfg|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|c|h|cpp|hpp|cs|java|kt|swift|php|sh|bat|ps1|sql|css|scss)$/i.test(name)) return 'text';
  return 'binary';
}
function artifactIdFor(chatId, messageId, index, name) {
  return crypto.createHash('sha1').update([chatId || '', messageId || '', index, name].join('\u0000')).digest('hex').slice(0, 20);
}
function getChatIdFromUrl(u) {
  const m = String(u || '').match(/\/chat\/([0-9a-f-]{36})/i);
  return m ? m[1].toLowerCase() : '';
}
function restoreArtifactEntries() {
  const lists = [...conversation.messages, ...history.flatMap((c) => c.messages || [])];
  for (const m of lists) {
    if (!m || !Array.isArray(m.artifacts)) continue;
    for (const a of m.artifacts) if (a && a.id) artifactHost.entries.set(a.id, { mime: a.mime, name: a.name, kind: artifactKind(a.name, a.mime) });
  }
}
function ensureArtifactHost() {
  if (artifactHost.server && artifactHost.port) return Promise.resolve(artifactHost.port);
  if (artifactHost.starting) return artifactHost.starting;
  artifactHost.starting = new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const m = url.pathname.match(/^\/a\/([a-f0-9]{20})\/?$/);
        const entry = m ? artifactHost.entries.get(m[1]) : null;
        const gate = m ? path.join(ARTIFACTS_DIR, m[1], 'gate') : '';
        if (!entry || !fs.existsSync(gate)) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('This artifact is no longer available.');
          return;
        }
        const st = fs.statSync(gate);
        const kind = artifactKind(entry.name, entry.mime);
        const type = kind === 'html' || kind === 'text'
          ? (entry.mime || 'text/plain') + '; charset=utf-8'
          : (entry.mime || 'application/octet-stream');
        const headers = {
          'Content-Type': type,
          'Content-Length': st.size,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
        };
        if (kind === 'binary') headers['Content-Disposition'] = 'attachment; filename="' + entry.name.replace(/["\\]/g, '_') + '"';
        res.writeHead(200, headers);
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(gate).pipe(res);
      } catch {
        try { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Artifact could not be loaded.'); } catch { /* ignore */ }
      }
    });
    server.on('error', (e) => {
      artifactHost.server = null; artifactHost.port = 0; artifactHost.starting = null;
      reject(e);
    });
    server.listen(0, '127.0.0.1', () => {
      artifactHost.server = server;
      artifactHost.port = server.address().port;
      artifactHost.starting = null;
      resolve(artifactHost.port);
    });
  });
  return artifactHost.starting;
}

/** Write an artifact body under ARTIFACTS_DIR/<id>/gate atomically when changed. */
function storeArtifactBody(id, buf, i) {
  const dir = path.join(ARTIFACTS_DIR, id);
  const gate = path.join(dir, 'gate');
  let st = null;
  let same = false;
  try {
    st = fs.statSync(gate);
    same = st.size === buf.length && fs.readFileSync(gate).equals(buf);
  } catch { /* not stored yet */ }
  if (same) return;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.gate-' + process.pid + '-' + Date.now() + '-' + i + '.part');
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, gate);
}

/** Save a group's file bodies to disk and attach their metadata to a message. */
async function attachArtifacts(msg, chatId, group, page) {
  if (!msg || !group || !Array.isArray(group.artifacts) || !group.artifacts.length) return false;
  const list = [];
  for (let i = 0; i < group.artifacts.length; i++) {
    const a = group.artifacts[i];
    if (!a) continue;
    const name = safeArtifactName(a.name);
    const mime = typeof a.mime === 'string' && a.mime ? a.mime : mimeFromName(name);
    let buf = null;
    if (a.delivery && a.delivery.orgId && a.delivery.fileUuid) {
      // Delivered files (zips, docs, media) stream from Claude's files API.
      if (!page || !page.port || !page.target) continue;
      const res = await claude.fetchDelivery(page.port, page.target, a.delivery.orgId, a.delivery.fileUuid, 80 * 1024 * 1024);
      if (!res || !res.ok || !res.buf || !res.buf.length) {
        log('Could not download delivered file ' + name + (res && res.error ? ' (' + res.error + ')' : ''), 'warn');
        continue;
      }
      buf = res.buf;
    } else if (typeof a.text === 'string' && a.text.trim()) {
      buf = Buffer.from(a.text, 'utf8');
    }
    if (!buf || !buf.length || buf.length > 80 * 1024 * 1024) continue;
    const id = artifactIdFor(chatId, msg.id, i, name);
    try {
      storeArtifactBody(id, buf, i);
    } catch (e) {
      log('Could not store artifact ' + name + ': ' + e.message, 'warn');
      continue;
    }
    const kind = artifactKind(name, mime);
    artifactHost.entries.set(id, { mime, name, kind });
    list.push({
      id, name,
      title: String(a.title || name.replace(/\.[^.]+$/, '')).slice(0, 120),
      mime, size: buf.length, kind,
    });
  }
  if (!list.length) return false;
  const prev = JSON.stringify(msg.artifacts || []);
  if (prev === JSON.stringify(list)) return false;
  msg.artifacts = list;
  return true;
}

// Local replies are scraped from rendered text (curly quotes) while the API
// returns markdown (straight quotes) and `**bold**`; fold punctuation so both
// sides compare equal, then drop inline markdown noise.
const normalizeArtifactText = (s) => String(s || '')
  .replace(/[\u2018\u2019\u02bc]/g, "'")
  .replace(/[\u201c\u201d]/g, '"')
  .replace(/[\u2013\u2014]/g, '-')
  .replace(/\*\*|__|`/g, '')
  .replace(/\s+/g, ' ')
  .trim();
/**
 * Map each artifact group (one per assistant turn in the live chat) onto the
 * stored assistant message that holds the same reply text. Handoffs copy old
 * turns into the local transcript that the live page does not have, so index
 * order alone is not trusted; a text-prefix match wins. Live captures pass
 * `latest` so an artifact-only reply (no prose) lands on the reply just made.
 */
async function applyArtifactGroups(r, latest, page) {
  if (!r || !Array.isArray(r.groups) || !r.groups.length) return false;
  const msgs = conversation.messages.filter((m) => m.role === 'assistant');
  if (!msgs.length) return false;
  const latestMsg = latest ? (typeof latest === 'object' ? latest : msgs[msgs.length - 1]) : null;
  const findTarget = (g) => {
    const head = normalizeArtifactText(g.head).slice(0, 80);
    if (head) {
      const exact = msgs.find((m) => normalizeArtifactText(m.text).startsWith(head));
      if (exact) return exact;
      // Scraped text can differ slightly at the edges (UI-injected links, line breaks).
      const probe = normalizeArtifactText(g.head).slice(0, 40);
      const loose = probe ? msgs.find((m) => normalizeArtifactText(m.text).includes(probe)) : null;
      if (loose) return loose;
    }
    // Only an artifact-only reply (no prose in the group) falls back to the
    // reply that just finished on the live page.
    if (latest && !head && g === r.groups[r.groups.length - 1] && latest === msgs[msgs.length - 1]) return latestMsg;
    return null;
  };
  let changed = false;
  for (const g of r.groups) {
    const target = findTarget(g);
    if (!target) continue;
    if (await attachArtifacts(target, g.chatId || r.chatId, g, page)) changed = true;
  }
  return changed;
}

/**
 * Final pass over the pictures of the just-finished reply: the chat API lists
 * every image (tool-result previews + delivered image files) at preview size,
 * which beats the 400px DOM thumbnails polled while streaming. Replaces the
 * message's image list when the API has at least as many pictures.
 */
// Plain text a browser would show for a markdown reply — used to recognise
// which API message corresponds to a reply saved from DOM innerText.
const plainFromMarkdown = (md) => String(md || '')
  .replace(/```[^\n`]*\n([\s\S]*?)```/g, (_, code) => '\n' + code.trim() + '\n')
  .replace(/`([^`\n]+)`/g, '$1')
  .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
  .replace(/^[ \t]*>[ \t]?/gm, '')
  .replace(/^[ \t]*[-*+][ \t]+/gm, '')
  .replace(/^[ \t]*\d+\.[ \t]+/gm, '')
  .replace(/\*\*\*|___|\*\*|__|~~|\*/g, '')
  .replace(/[ \t]+\n/g, '\n');
const stripIconGlyphs = (s) => String(s || '').replace(/[\uE000-\uF8FF]/g, '');
const plainKey = (s) => stripIconGlyphs(s)
  .replace(/[\u2018\u2019\u02bc]/g, "'")
  .replace(/[\u201c\u201d]/g, '"')
  .replace(/[\u2013\u2014]/g, '-')
  .replace(/\u2026/g, '...')
  .replace(/\s+/g, ' ').trim();
const textLooksSame = (savedText, apiMarkdown) => {
  const cur = plainKey(savedText);
  const plain = plainKey(plainFromMarkdown(apiMarkdown));
  if (!cur || !plain) return false;
  if (cur === plain) return true;
  const a = cur.slice(0, 70), b = plain.slice(0, 70);
  if (a.length >= 24 && b.length >= 24 && (plain.startsWith(a) || cur.startsWith(b))) return true;
  return cur.length >= 40 && plain.includes(cur.slice(0, 60));
};

/**
 * Replace a DOM-flattened reply with the real markdown from the chat API.
 * The page innerText loses fenced code blocks (and can carry icon glyphs), so
 * the final reply text is swapped in once the stream finishes or on reload.
 */
async function refreshReplyText(sender, asst) {
  if (!sender || !sender.port || !sender.target || !asst) return false;
  const live = await claude.fetchLastReplyText(sender.port, sender.target);
  if (!live || !live.text) return false;
  const md = String(live.text).trim();
  if (!md || !textLooksSame(asst.text, md)) return false;
  if (asst.text === md) return false;
  asst.text = md;
  return true;
}

/** Upgrade older DOM-flattened replies in this chat to their markdown form. */
async function refreshStoredTexts(sender) {
  if (!sender || !sender.port || !sender.target) return false;
  const r = await claude.scrapeTranscript(sender.port, sender.target);
  if (!r || r.source !== 'api' || !Array.isArray(r.messages)) return false;
  const api = r.messages.filter((m) => m && m.role === 'assistant' && m.text);
  if (!api.length) return false;
  const used = new Set();
  let changed = false;
  for (const m of conversation.messages) {
    if (!m || m.role !== 'assistant' || m.streaming || !m.text) continue;
    const idx = api.findIndex((a, i) => !used.has(i) && textLooksSame(m.text, a.text));
    if (idx < 0) continue;
    used.add(idx);
    const md = String(api[idx].text).trim();
    if (md && md !== m.text) { m.text = md; changed = true; }
  }
  return changed;
}

async function captureReplyImages(page, asst, opts = {}) {
  if (!page || !page.port || !page.target || !asst) return false;
  let media = null;
  try {
    media = await claude.fetchReplyMedia(page.port, page.target, { maxFiles: 0 });
  } catch { return false; }
  const imgs = media && Array.isArray(media.images) ? media.images.filter((i) => i && i.data) : [];
  if (!imgs.length) return false;
  const pickText = normalizeArtifactText(media.text || '');
  const matches = (msg) => {
    const t = normalizeArtifactText((msg && msg.text) || '');
    if (!t || !pickText) return false;
    const head80 = pickText.slice(0, 80), probe40 = pickText.slice(0, 40);
    if (t.startsWith(head80)) return true;
    if (probe40.length >= 24 && t.includes(probe40)) return true;
    const tHead = t.slice(0, 80), tProbe = t.slice(0, 40);
    if (tHead.length >= 24 && pickText.startsWith(tHead)) return true;
    if (tProbe.length >= 24 && pickText.includes(tProbe)) return true;
    return false;
  };
  let target = null;
  if (pickText) {
    if (matches(asst)) target = asst;
    else if (opts.findAny) {
      target = conversation.messages.slice().reverse().find((m) => m.role === 'assistant' && matches(m)) || null;
    }
    if (!target) return false;
  } else {
    // Media turn without prose cannot be matched by text; only the reply that
    // just finished on the live page may take it.
    if (!opts.live) return false;
    target = asst;
  }
  const recs = [];
  for (const img of imgs) {
    const rec = saveClaudeImage(img);
    if (rec && !recs.some((r) => r.id === rec.id)) recs.push(rec);
  }
  if (!recs.length) return false;
  const cur = Array.isArray(target.images) ? target.images : [];
  const prev = JSON.stringify(cur);
  if (recs.length >= cur.length) target.images = recs;
  else {
    const have = new Set(cur.map((x) => x && x.id));
    for (const r of recs) if (!have.has(r.id)) cur.push(r);
    target.images = cur;
  }
  return JSON.stringify(target.images) !== prev;
}

/** Pull artifacts for the just-finished reply and store them on the message. */
async function captureArtifacts(page, asst) {
  if (!page || !page.port || !page.target || !asst) return false;
  let changed = false;
  let r = null;
  try {
    r = await claude.fetchArtifacts(page.port, page.target);
  } catch (e) {
    log('Could not read artifacts from Claude: ' + e.message, 'warn');
  }
  if (r && String(r.chatId || '')) {
    try { if (await applyArtifactGroups(r, asst, page)) changed = true; }
    catch (e) { log('Artifact capture failed: ' + e.message, 'warn'); }
  }
  try { if (await captureReplyImages(page, asst, { live: true })) changed = true; } catch { /* ignore */ }
  if (!asst.artifactsChecked) { asst.artifactsChecked = true; changed = true; }
  return changed;
}

let artifactBackfillBusy = false;
let artifactBackfillAt = 0;
// Chat/message pairs already re-checked this session when a saved reply had no
// artifacts (older builds marked the reply checked before file delivery worked).
const artifactRetried = new Set();
const imageRetried = new Set();
const textRefreshed = new Set();
/** Older chats saved before artifacts were captured get one pass from the live page. */
async function backfillArtifacts(port, target) {
  if (artifactBackfillBusy || Date.now() - artifactBackfillAt < 15000) return;
  if (runtime.generating || runtime.switching || runtime.resetting) return;
  const liveUrl = getChatIdFromUrl((target && target.url) || '');
  const lastAsst = conversation.messages.slice().reverse().find((m) => m.role === 'assistant');
  const retryKey = liveUrl && lastAsst && !(Array.isArray(lastAsst.artifacts) && lastAsst.artifacts.length)
    ? liveUrl + '|' + lastAsst.id : '';
  const needsArtifacts = conversation.messages.some((m) => m.role === 'assistant' && !m.artifactsChecked)
    || (!!retryKey && !artifactRetried.has(retryKey));
  // Saved replies that never got their pictures get one API pass per chat.
  const missingImageMsgs = liveUrl
    ? conversation.messages.filter((m) => m.role === 'assistant' && !(Array.isArray(m.images) && m.images.length))
    : [];
  const imageRetryKeys = missingImageMsgs.map((m) => liveUrl + '|img|' + m.id).filter((k) => !imageRetried.has(k));
  const needsImages = imageRetryKeys.length > 0;
  const textKey = liveUrl && lastAsst ? liveUrl + '|txt|' + lastAsst.id : '';
  const textSyncKey = liveUrl ? 'sync|' + liveUrl : '';
  const needsText = !!textKey && !textRefreshed.has(textKey);
  const needsTextSync = !!textSyncKey && !textRefreshed.has(textSyncKey);
  if (!needsArtifacts && !needsImages && !needsText && !needsTextSync) return;
  if (textKey) textRefreshed.add(textKey);
  if (textRefreshed.size > 200) { for (const k of textRefreshed) { textRefreshed.delete(k); if (textRefreshed.size <= 100) break; } }
  if (retryKey) artifactRetried.add(retryKey);
  for (const k of imageRetryKeys) imageRetried.add(k);
  if (artifactRetried.size > 200) { for (const k of artifactRetried) { artifactRetried.delete(k); if (artifactRetried.size <= 100) break; } }
  if (imageRetried.size > 300) { for (const k of imageRetried) { imageRetried.delete(k); if (imageRetried.size <= 150) break; } }
  artifactBackfillBusy = true;
  try {
    artifactBackfillAt = Date.now();
    let changed = false;
    if (needsArtifacts) {
      const r = await claude.fetchArtifacts(port, target, { scanRecent: true });
      // If the page was on a chat, the reply groups must come from that same
      // chat; groups from other recent chats would otherwise land on the wrong
      // reply (their heads do not exist in this conversation).
      if (r && (!liveUrl || String(r.chatId || '').toLowerCase() === liveUrl)) {
        const only = liveUrl
          ? { ...r, groups: (r.groups || []).filter((g) => String(g.chatId || r.chatId || '').toLowerCase() === liveUrl) }
          : r;
        // Backfill maps every group by text; it never assumes the newest group
        // belongs to the newest saved reply.
        changed = await applyArtifactGroups(only, null, { port, target });
      }
      for (const m of conversation.messages) {
        if (m.role === 'assistant' && !m.artifactsChecked) { m.artifactsChecked = true; changed = true; }
      }
    }
    if (needsImages && await captureReplyImages({ port, target }, lastAsst, { findAny: true })) changed = true;
    if (needsTextSync) {
      if (await refreshStoredTexts({ port, target })) changed = true;
      textRefreshed.add(textSyncKey);
    }
    if (needsText && lastAsst && await refreshReplyText({ port, target }, lastAsst)) changed = true;
    if (changed) {
      saveConversation();
      broadcast();
      const n = conversation.messages.reduce((sum, m) => sum + (Array.isArray(m.artifacts) ? m.artifacts.length : 0), 0);
      if (n) log(`Loaded ${n} artifact${n === 1 ? '' : 's'} from this chat.`);
    }
  } catch (e) {
    log('Artifact backfill failed: ' + e.message, 'warn');
  } finally {
    artifactBackfillBusy = false;
  }
}

restoreArtifactEntries();

// ------------------------------------------------------------------ switching / turns

function pickNext(excludeIds = new Set()) {
  if (!accounts.length) return null;
  const now = Date.now();
  const i = accounts.findIndex((a) => a.Id === currentId);
  for (let k = 1; k <= accounts.length; k++) {
    const a = accounts[(i + k + accounts.length) % accounts.length];
    if (excludeIds.has(a.Id)) continue;
    if (runtime.loginFlow[a.Id]) continue;
    if (a.Status === 'expired' || a.Status === 'login') continue;
    if (isLimitedNow(a)) continue;
    clearExpiredLimit(a);
    return a;
  }
  return null;
}

/**
 * The current account died (limit / expired session). Mark it, then move to the next
 * usable account and prepare a fresh chat there. Returns true when switched.
 */
async function switchAwayFrom(deadAcc, det) {
  if (currentId !== deadAcc.Id) return false; // a manual switch happened meanwhile
  runtime.switching = { from: deadAcc.Id, to: null, stage: 'Looking for the next account' };
  broadcast();
  try {
    // free resources of a dead hidden browser
    try { await shutdownHiddenBrowser(deadAcc); } catch { /* ignore */ }

    const tried = new Set([deadAcc.Id]);
    while (true) {
      const next = pickNext(tried);
      if (!next) {
        if (Date.now() - runtime.lastNoneLogged > 30000) {
          runtime.lastNoneLogged = Date.now();
          const anyExpired = accounts.some((a) => a.Status === 'expired' || a.Status === 'login');
          log(
            anyExpired
              ? 'No usable account left right now. Sign in to an account (or add one) to continue.'
              : 'All accounts are out of usage. Waiting for a limit to reset…',
            'warn'
          );
          noticeNoUsable();
        }
        return false;
      }
      tried.add(next.Id);
      runtime.switching = { from: deadAcc.Id, to: next.Id, stage: 'Opening ' + next.Name };
      broadcast();
      log(`Switching to ${next.Name}…`);
      const page = await ensureChatPage(next, { fresh: true });
      if (!page.ok) {
        if (page.limited) {
          markAccountDead(next, page.detection || { state: 'limited', detail: '', text: '' });
          try { await shutdownHiddenBrowser(next); } catch { /* ignore */ }
          log(`${next.Name} is out of usage too — skipping.`, 'warn');
          continue;
        }
        if (page.needsLogin) {
          next.Status = 'expired';
          next.LastLimitDetail = 'Sign-in required';
          runtime.views[next.Id] = { state: 'expired', detail: 'Sign-in required', url: '' };
          saveAccounts();
          try { await shutdownHiddenBrowser(next); } catch { /* ignore */ }
          log(`${next.Name} needs a sign-in — skipping.`, 'warn');
          continue;
        }
        log(`Could not open ${next.Name}: ${page.reason}`, 'error');
        try { await shutdownHiddenBrowser(next); } catch { /* ignore */ }
        continue;
      }
      const d2 = await safeDetect(page.port, page.target);
      if (d2 && (d2.state === 'limited' || d2.state === 'expired' || d2.state === 'login')) {
        markAccountDead(next, d2.state === 'login' ? { ...d2, state: 'expired', detail: 'Sign-in required' } : d2);
        try { await shutdownHiddenBrowser(next); } catch { /* ignore */ }
        continue;
      }
      if (!findAccount(next.Id)) {
        log(`${next.Name} was removed during the switch — skipping.`, 'warn');
        continue;
      }
      setCurrent(next.Id);
      runtime.lastDeadName = deadAcc.Name;
      const why = det.state === 'limited' ? `${deadAcc.Name} is out of usage` : `${deadAcc.Name} needs a re-login`;
      // Idle switch (no unanswered message waiting): automatically open a new chat
      // on the next account and seed it with the handoff so the thread continues.
      const waiting = !!pendingUserMessage();
      if (waiting) runtime.retryTurn = true;
      const auto = !waiting && settings.autoContinue;
      const head = det.state === 'limited'
        ? `${deadAcc.Name} is out of usage — switched to ${next.Name}`
        : `${deadAcc.Name} needs a sign-in — switched to ${next.Name}`;
      const hand = auto
        ? `Handoff sent to a fresh chat on ${next.Name}.`
        : waiting
          ? `Sending your waiting message on ${next.Name} with the handoff.`
          : `Your next message on ${next.Name} carries the chat over.`;
      notice('switched', head, (det.state === 'limited' && deadAcc.LimitedUntil ? `Out until ${fmtReset(deadAcc.LimitedUntil)}. ` : '') + hand);
      addSystem(`Switched to ${next.Name} — ${why}.` + (auto
        ? ' Carrying the conversation over to a fresh chat…'
        : waiting
          ? ' Your waiting message will be sent automatically.'
          : ' The conversation carries over with your next message.'));
      log(`Switched to ${next.Name}.`);
      if (auto) scheduleAutoContinue(next, deadAcc.Name);
      return true;
    }
  } finally {
    runtime.switching = null;
    broadcast();
  }
}

function lastUserMessage() {
  for (let i = conversation.messages.length - 1; i >= 0; i--) {
    const m = conversation.messages[i];
    if (m.role === 'user') return m;
  }
  return null;
}

/** The last real (non-system) message, if it is an unanswered user message. */
function pendingUserMessage() {
  for (let i = conversation.messages.length - 1; i >= 0; i--) {
    const m = conversation.messages[i];
    if (m.role === 'system') continue;
    // A message the user stopped stays in the transcript as history, but it
    // must never be auto-sent again (including after a restart).
    return m.role === 'user' && !m.stopped ? m : null;
  }
  return null;
}

function isLimitedNow(a) {
  if (!a || a.Status !== 'limited') return false;
  if (!a.LimitedUntil) return true;
  return new Date(a.LimitedUntil).getTime() > Date.now();
}

function clearExpiredLimit(a) {
  if (!a || a.Status !== 'limited') return false;
  if (a.LimitedUntil && new Date(a.LimitedUntil).getTime() <= Date.now()) {
    a.Status = 'ready'; a.LimitedUntil = null; a.LastLimitDetail = '';
    return true;
  }
  return false;
}

/** An account that could plausibly answer right now. */
function isUsableNow(a) {
  return !!a && !runtime.loginFlow[a.Id] && !isLimitedNow(a) && a.Status !== 'expired' && a.Status !== 'login';
}

function canEverBecomeUsable() {
  return accounts.some((a) => a.Status === 'limited' || a.Status === 'unknown' || a.Status === 'ready' || a.Status === 'expired' || a.Status === 'login' || runtime.loginFlow[a.Id]);
}

/**
 * Deliver a pending user message once an account becomes usable again
 * (a limit window ended, the user signed in, or another account is free).
 */
async function maybeRetryTurn() {
  if (!runtime.retryTurn || runtime.generating || runtime.switching || runtime.resetting) return;
  if (!pendingUserMessage()) { runtime.retryTurn = false; return; }
  if (runtime.loginFlow[currentId]) return;
  let cur = findAccount(currentId);
  if (!isUsableNow(cur)) {
    const nxt = accounts.find((a) => a.Id !== currentId && isUsableNow(a));
    if (!nxt) return;
    const prevName = cur ? cur.Name : 'previous account';
    setCurrent(nxt.Id);
    runtime.synced = { accountId: null, count: 0, files: 0 };
    addSystem(`Switched to ${nxt.Name} — ${prevName} isn't able to chat right now. The conversation carries over.`);
    log(`Switching to ${nxt.Name} to deliver the waiting message…`);
    cur = nxt;
  }
  runtime.retryTurn = false;
  log(`Sending the waiting message to ${cur.Name}…`);
  runTurn().catch((e) => log('runTurn crashed: ' + e.message, 'error'));
}

function cancelAutoContinue() {
  runtime.primeGen = (runtime.primeGen || 0) + 1;
  clearTimeout(runtime.primeTimer);
  runtime.primeTimer = null;
}

function scheduleAutoContinue(acc, deadName, opts) {
  clearTimeout(runtime.primeTimer);
  const gen = runtime.primeGen = (runtime.primeGen || 0) + 1;
  runtime.primeTimer = setTimeout(() => {
    runtime.primeTimer = null;
    if (runtime.primeGen !== gen) return;
    primeConversation(acc.Id, deadName, opts).catch((e) => log('Auto-continue failed: ' + (e && e.message ? e.message : e), 'error'));
  }, 700);
}

/**
 * After an idle account switch, open a fresh chat on the new account and seed it
 * with the handoff prompt so the conversation keeps going without the user typing.
 */
async function primeConversation(accId, deadName, opts) {
  const options = opts || {};
  if (!settings.autoContinue) return;
  const cur = findAccount(accId);
  if (!cur || currentId !== accId) return;
  if (runtime.generating || runtime.switching || runtime.resetting) return;
  if (!isUsableNow(cur)) return;
  if (pendingUserMessage()) return; // a waiting message gets its own handoff from runTurn
  const priorMsgs = conversation.messages.filter((m) =>
    (m.role === 'user' || m.role === 'assistant') && !m.hidden && !m.streaming && messagePromptText(m).trim());
  if (!priorMsgs.length) return;
  const prior = priorMsgs.map((m) => ({ role: m.role, text: messagePromptText(m) }));
  runtime.generating = true;
  const abort = { aborted: false };
  runtime.abort = abort;
  runtime.phase = 'carrying the conversation over…';
  runtime.retryTurn = false;
  broadcast();
  try {
    const page = await ensureChatPage(cur, { fresh: true });
    if (abort.aborted) return;
    if (!page.ok) {
      if (page.limited) {
        const det = page.detection && page.detection.state === 'limited' ? page.detection : { state: 'limited', detail: '', text: '' };
        markAccountDead(cur, det);
        await switchAwayFrom(cur, det);
        return;
      }
      if (page.needsLogin) {
        markAccountDead(cur, { state: 'expired', detail: 'Sign-in required' });
        await switchAwayFrom(cur, { state: 'expired', detail: 'Sign-in required' });
        return;
      }
      addSystem(`Could not start a fresh chat on ${cur.Name}: ${page.reason}`);
      return;
    }
    const h = buildHandoff({ source: 'store', messages: prior }, settings);
    if (!options.skipSave) saveHandoffCopy(deadName || runtime.lastDeadName || 'previous account', cur.Name, prior, h);
    const filesToSend = [];
    const used = new Set();
    for (let i = priorMsgs.length - 1; i >= 0 && filesToSend.length < MAX_ATTACHMENTS; i--) {
      for (const a of (Array.isArray(priorMsgs[i].attachments) ? priorMsgs[i].attachments : [])) {
        const u = a && uploads[a.id];
        if (!u || used.has(u.id)) continue;
        used.add(u.id);
        filesToSend.push(path.join(UPLOADS_DIR, u.id, u.file));
        if (filesToSend.length >= MAX_ATTACHMENTS) break;
      }
    }
    log(`Carrying ${prior.length} earlier message(s) to ${cur.Name} in a fresh chat.`);
    runtime.phase = filesToSend.length ? `uploading ${filesToSend.length} file${filesToSend.length === 1 ? '' : 's'}…` : 'sending…';
    broadcast();
    const pref = await claude.applyPreferences(page.port, page.target, settings.modelPreference || 'default', settings.effortPreference || 'default');
    // A preference the current plan doesn't offer must never block the handoff.
    if (!pref || !pref.ok) log(`${cur.Name}: model/effort preference not applied (${(pref && pref.reason) || 'unavailable'}) — continuing with Claude's current setting.`, 'warn');
    if (abort.aborted) { addSystem('Stopped.'); return; }
    const typed = await claude.typeAndSubmit(page.port, page.target, h.text, {
      files: filesToSend,
      abort,
      onProgress: (p) => {
        runtime.phase = p.done >= p.total ? 'sending…' : `uploading files… ${p.done}/${p.total}`;
        broadcastThrottled();
      },
    });
    if (abort.aborted || typed.aborted) {
      if (typed.ok) { try { await claude.stopGenerating(page.port, page.target); } catch { /* ignore */ } }
      return;
    }
    if (!typed.ok) {
      const det = await safeDetect(page.port, page.target);
      if (det && (det.state === 'limited' || det.state === 'expired' || det.state === 'login')) {
        const treat = det.state === 'login' ? { ...det, state: 'expired', detail: 'Session expired' } : det;
        markAccountDead(cur, treat);
        await switchAwayFrom(cur, treat);
        return;
      }
      addSystem(`Could not continue the conversation on ${cur.Name}: ${typed.reason}`);
      return;
    }
    // The handoff prompt went out on this page. Remember that (plus the live
    // chat URL/target, which changed from /new to /chat/<id>) before streaming
    // so a timeout/disconnect cannot trigger a duplicate handoff later.
    const hoChatUrl = await refreshTargetUrl(page, (page.target && page.target.url) || '');
    const hoTargetId = (page.target && page.target.id) || '';
    runtime.synced = { accountId: cur.Id, count: prior.length, chatUrl: hoChatUrl, targetId: hoTargetId, files: filesToSend.length };
    addSystem(`Conversation carried over to ${cur.Name} in a fresh chat — keep going.`);
    const asst = { id: newMsgId('m'), role: 'assistant', text: '', ts: Date.now(), streaming: true, accountName: cur.Name };
    conversation.messages.push(asst);
    broadcast();
    let imgChain = Promise.resolve();
    const queueImages = (imgs) => {
      imgChain = imgChain.then(() => { if (applyClaudeImages(asst, imgs)) broadcastThrottled(); }).catch(() => {});
      return imgChain;
    };
    const stream = await claude.streamReply(page.port, page.target, typed.before, {
      timeoutMs: 300000,
      headers: runtime.abort,
      onUpdate: (text) => { asst.text = text; broadcastThrottled(); },
      onImages: (imgs) => { queueImages(imgs); },
    });
    await queueImages(stream.images || []);
    if (stream.ok) {
      asst.text = stream.text;
      try { await refreshReplyText(page, asst); } catch { /* keep streamed text */ }
      asst.streaming = false;
      const asstIdx = conversation.messages.indexOf(asst);
      const knownCount = conversation.messages.slice(0, asstIdx + 1).filter((m) => m.role === 'user' || m.role === 'assistant').length;
      runtime.synced = { accountId: cur.Id, count: knownCount, chatUrl: hoChatUrl, targetId: hoTargetId, files: filesToSend.length };
      if (cur.Status !== 'ready') { cur.Status = 'ready'; cur.LimitedUntil = null; cur.LastLimitDetail = ''; saveAccounts(); }
      try { await captureArtifacts(page, asst); } catch (e) { log('Artifact capture failed: ' + e.message, 'warn'); }
      markTurnDone(cur, stream.text);
      return;
    }
    if (stream.aborted) {
      asst.streaming = false;
      asst.text = stream.text || asst.text;
      if (!asst.text) conversation.messages.splice(conversation.messages.indexOf(asst), 1);
      // The handoff prompt already went out on this page, so remember what the
      // page knows; otherwise the next message would carry the whole transcript
      // over a second time.
      runtime.synced = { accountId: cur.Id, count: prior.length + (asst.text ? 1 : 0), chatUrl: hoChatUrl, targetId: hoTargetId, files: filesToSend.length };
      broadcast();
      return;
    }
    conversation.messages.splice(conversation.messages.indexOf(asst), 1);
    broadcast();
    if (stream.limited) {
      const det = stream.detection.state === 'login' ? { ...stream.detection, state: 'expired', detail: 'Session expired' } : stream.detection;
      markAccountDead(cur, det);
      await switchAwayFrom(cur, det);
      return;
    }
    if ((stream.reason === 'disconnected' || stream.reason === 'empty reply') && !(runtime.disconnectRetryAt && runtime.disconnectRetryAt[cur.Id] && Date.now() - runtime.disconnectRetryAt[cur.Id] < 90000)) {
      runtime.disconnectRetryAt = runtime.disconnectRetryAt || {};
      runtime.disconnectRetryAt[cur.Id] = Date.now();
      asst.streaming = false;
      if (!asst.text) conversation.messages.splice(conversation.messages.indexOf(asst), 1);
      for (let i = conversation.messages.length - 1; i >= 0; i--) {
        const m = conversation.messages[i];
        if (m.role !== 'system') break;
        if (/^Conversation carried over to /.test(String(m.text || ''))) conversation.messages.splice(i, 1);
      }
      log(`${cur.Name}: connection to the Claude page dropped during the handoff — reopening a fresh chat and retrying automatically.`, 'warn');
      await shutdownHiddenBrowser(cur);
      delete runtime.modes[cur.Id];
      cur.Port = null;
      runtime.synced = { accountId: null, count: 0, files: 0 };
      broadcast();
      scheduleAutoContinue(cur, deadName, { skipSave: true });
      return;
    }
    addSystem(`Could not continue the conversation on ${cur.Name} (${stream.reason || 'no answer'}).`);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (abort.aborted) return;
    const canRetry = /CDP|websocket|socket|Target closed|No target|Session closed|context/i.test(msg)
      && !(runtime.disconnectRetryAt && runtime.disconnectRetryAt[cur.Id] && Date.now() - runtime.disconnectRetryAt[cur.Id] < 90000);
    if (canRetry) {
      runtime.disconnectRetryAt = runtime.disconnectRetryAt || {};
      runtime.disconnectRetryAt[cur.Id] = Date.now();
      for (let i = conversation.messages.length - 1; i >= 0; i--) {
        const m = conversation.messages[i];
        if (m.role === 'assistant' && m.streaming) { conversation.messages.splice(i, 1); continue; }
        if (m.role !== 'system') break;
        if (/^Conversation carried over to /.test(String(m.text || ''))) conversation.messages.splice(i, 1);
      }
      log(`${cur.Name}: connection to the Claude page dropped during the handoff — reopening a fresh chat and retrying automatically.`, 'warn');
      try { await shutdownHiddenBrowser(cur); } catch { /* ignore */ }
      delete runtime.modes[cur.Id];
      cur.Port = null;
      runtime.synced = { accountId: null, count: 0, files: 0 };
      broadcast();
      scheduleAutoContinue(cur, deadName, { skipSave: true });
    } else {
      log('Auto-continue failed: ' + msg, 'error');
    }
  } finally {
    runtime.generating = false;
    runtime.phase = '';
    for (const m of conversation.messages) if (m.streaming) m.streaming = false;
    saveConversation();
    broadcast();
  }
}

/** Process the pending user message: send it (with handoff if needed) and stream the reply. */
async function runTurn() {
  if (runtime.generating || runtime.resetting) return;
  runtime.generating = true;
  runtime.retryTurn = false;
  const abort = { aborted: false };
  runtime.abort = abort;
  broadcast();

  try {
    let attempts = 0;
    let fileLimitRetried = false;
    const maxAttempts = Math.max(2, accounts.length + 1);

    while (attempts < maxAttempts) {
      if (abort.aborted) break;
      attempts++;
      const cur = findAccount(currentId);
      if (!cur) {
        addSystem('No active account. Add an account to start chatting.');
        break;
      }
      if (abort.aborted) break;
      if (isLimitedNow(cur)) {
        // Already known to be out of usage: move on before touching its browser.
        const nxt = pickNext(new Set([cur.Id]));
        if (nxt) {
          log(`${cur.Name} is out of usage — switching to the next account.`, 'warn');
          if (await switchAwayFrom(cur, { state: 'limited', detail: cur.LastLimitDetail || '' })) continue;
        }
        noticeNoUsable();
        addSystem(accounts.some((a) => a.Status === 'limited')
          ? 'Every account is out of usage right now. Your message will go through automatically once a limit resets.'
          : 'No usable account is available right now. Sign in to an account (or add one) to continue.');
        if (canEverBecomeUsable()) runtime.retryTurn = true;
        break;
      }
      if (cur.Status === 'expired' || cur.Status === 'login' || runtime.loginFlow[cur.Id]) {
        log(`${cur.Name} is not signed in.`, 'warn');
        if (await switchAwayFrom(cur, { state: 'expired', detail: 'Sign-in required' })) continue;
        addSystem(`No signed-in account available. Sign in to ${cur.Name} (or add another account) to continue.`);
        if (canEverBecomeUsable()) runtime.retryTurn = true;
        break;
      }

      const userMsg = lastUserMessage();
      if (!userMsg) break;
      const uIdx = conversation.messages.indexOf(userMsg);
      const userAtts = Array.isArray(userMsg.attachments) ? userMsg.attachments.filter((a) => a && uploads[a.id]) : [];
      const userHasText = typeof userMsg.text === 'string' && !!userMsg.text.trim();
      if (!userHasText && !userAtts.length) {
        addSystem('The attachments for that message are no longer available. Please attach the file(s) again.');
        break;
      }

      // Does the live page already know the earlier conversation? Decide before
      // opening the page so a handoff always lands in a FRESH chat — never in
      // an adopted or navigated chat that may already hold the transcript.
      const nonSystemBefore = conversation.messages
        .slice(0, uIdx)
        .filter((m) => m.role === 'user' || m.role === 'assistant').length;
      const syncedOk = runtime.synced.accountId === cur.Id && runtime.synced.count >= nonSystemBefore;
      // claude.ai caps a chat at 20 attached files for its whole lifetime. Once
      // this chat's budget plus the new message's files would cross that, open a
      // fresh chat with the usual handoff instead of letting Claude reject the upload.
      const pendingFileIds = new Set();
      for (const a of (Array.isArray(userMsg.attachments) ? userMsg.attachments : [])) {
        const u = a && uploads[a.id];
        if (u) pendingFileIds.add(u.id);
      }
      const pendingFileCount = pendingFileIds.size;
      const syncedFiles = runtime.synced.accountId === cur.Id ? (runtime.synced.files || 0) : 0;
      const fileBudgetHit = syncedOk && pendingFileCount > 0 && syncedFiles + pendingFileCount > MAX_ATTACHMENTS;
      if (fileBudgetHit) log(`Chat is at ${syncedFiles}/${MAX_ATTACHMENTS} files — starting a fresh chat for the new attachment${pendingFileCount === 1 ? '' : 's'}.`);
      let needHandoff = !syncedOk || fileBudgetHit;
      let page = await ensureChatPage(cur, needHandoff ? { fresh: true } : undefined);
      // ensureChatPage resets the sync count when it launches/adopts a browser or
      // lands on a blank tab. That page may not hold the transcript, so decide
      // again now that the real page is known and open a fresh chat if needed.
      if (!needHandoff && page.ok) {
        const stillSynced = runtime.synced.accountId === cur.Id && runtime.synced.count >= nonSystemBefore;
        const targetChanged = !stillSynced || (
          (runtime.synced.chatUrl && page.target && page.target.url && page.target.url !== runtime.synced.chatUrl) ||
          (runtime.synced.targetId && page.target && page.target.id && page.target.id !== runtime.synced.targetId)
        );
        if (targetChanged) {
          // The tab navigated or the target changed: the page no longer holds
          // the transcript we counted. Start a fresh chat and carry the handoff.
          page = await ensureChatPage(cur, { fresh: true });
          needHandoff = true;
        }
      }
      if (!page.ok) {
        if (page.limited) {
          const det = page.detection && page.detection.state === 'limited' ? page.detection : { state: 'limited', detail: '', text: '' };
          markAccountDead(cur, det);
          if (await switchAwayFrom(cur, det)) continue;
          addSystem('Every account is out of usage right now. Your message will go through automatically once a limit resets.');
          if (canEverBecomeUsable()) runtime.retryTurn = true;
          break;
        }
        if (page.needsLogin) {
          markAccountDead(cur, { state: 'expired', detail: 'Sign-in required' });
          if (await switchAwayFrom(cur, { state: 'expired', detail: 'Sign-in required' })) continue;
          addSystem(`${cur.Name} needs a new sign-in. Click it in the sidebar to open the sign-in window.`);
          if (canEverBecomeUsable()) runtime.retryTurn = true;
          break;
        }
        addSystem(`Could not open Claude for ${cur.Name}: ${page.reason}`);
        break;
      }

      const isHandoff = needHandoff;
      let chatUrl = (page.target && page.target.url) || '';
      const targetId = (page.target && page.target.id) || '';
      let prompt = (typeof userMsg.prompt === 'string' && userMsg.prompt.trim()) ? userMsg.prompt : (userMsg.text || '');
      const filesToSend = [];
      const usedFiles = new Set();
      const addAttachments = (m) => {
        for (const a of (m && Array.isArray(m.attachments) ? m.attachments : [])) {
          const u = a && uploads[a.id];
          if (!u || usedFiles.has(u.id) || filesToSend.length >= MAX_ATTACHMENTS) continue;
          usedFiles.add(u.id);
          filesToSend.push(path.join(UPLOADS_DIR, u.id, u.file));
        }
      };
      if (isHandoff) {
        const priorMsgs = conversation.messages
          .slice(0, uIdx)
          .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.hidden && !m.streaming && messagePromptText(m));
        const prior = priorMsgs.map((m) => ({ role: m.role, text: messagePromptText(m) }));
        if (prior.length) {
          // Include the pending message as the trailing user turn so buildHandoff
          // puts it in the "pending request" block instead of only the transcript.
          const h = buildHandoff({ source: 'store', messages: [...prior, { role: 'user', text: messagePromptText(userMsg) }] }, settings);
          prompt = h.text;
          log(`Carrying ${prior.length} earlier message(s) to ${cur.Name} in the handoff prompt.`);
          saveHandoffCopy(runtime.lastDeadName || 'previous account', cur.Name, prior, h);
          // Re-upload the files those messages refer to on the new account too —
          // the pending message's files first, then the newest earlier ones.
          // A handoff only opened because this chat ran out of file slots keeps
          // just the pending files, so the fresh chat starts with room to spare.
          addAttachments(userMsg);
          if (!fileBudgetHit) for (let i = priorMsgs.length - 1; i >= 0; i--) addAttachments(priorMsgs[i]);
        }
      }
      if (!filesToSend.length) addAttachments(userMsg);

      // Connectors: auto-list any newly added ones, then tell Claude which MCP
      // tools it can call through the cas-tool bridge. Connector trouble is
      // logged and never blocks the message itself.
      let bridgeAliases = [];
      try { bridgeAliases = await connectors.prepareTurn(); } catch (e) { log('Connector setup failed: ' + e.message, 'warn'); }
      const bridge = connectors.buildBridgePrompt(bridgeAliases);
      if (bridge) prompt = prompt ? prompt + '\n\n' + bridge : bridge;

      log(`Sending to ${cur.Name} (${prompt.length} chars${filesToSend.length ? ', ' + filesToSend.length + ' file(s)' : ''})…`);
      runtime.phase = filesToSend.length ? `uploading ${filesToSend.length} file${filesToSend.length === 1 ? '' : 's'}…` : 'sending…';
      broadcast();
      const pref = await claude.applyPreferences(page.port,page.target,settings.modelPreference || 'default',settings.effortPreference || 'default');
      // A preference the current plan doesn't offer must never block the message.
      if (!pref || !pref.ok) log(`${cur.Name}: model/effort preference not applied (${(pref && pref.reason) || 'unavailable'}) — continuing with Claude's current setting.`, 'warn');
      if (abort.aborted) break;
      const typed = await claude.typeAndSubmit(page.port, page.target, prompt, {
        files: filesToSend,
        abort,
        onProgress: (p) => {
          runtime.phase = p.done >= p.total ? 'sending…' : `uploading files… ${p.done}/${p.total}`;
          broadcastThrottled();
        },
      });
      if (abort.aborted || typed.aborted) {
        if (typed.ok) { try { await claude.stopGenerating(page.port, page.target); } catch { /* ignore */ } }
        break;
      }
      if (!typed.ok) {
        const det = await safeDetect(page.port, page.target);
        if (det && (det.state === 'limited' || det.state === 'expired' || det.state === 'login')) {
          const treat = det.state === 'login' ? { ...det, state: 'expired', detail: 'Session expired' } : det;
          markAccountDead(cur, treat);
          if (await switchAwayFrom(cur, treat)) continue;
          addSystem(treat.state === 'limited'
            ? 'Every account is out of usage right now. Your message will go through automatically once a limit resets.'
            : `No signed-in account is available. Sign in to ${cur.Name} (or add another account) to continue.`);
          if (canEverBecomeUsable()) runtime.retryTurn = true;
          break;
        }
        // Claude enforces 20 files per chat. If we miscounted (e.g. the chat was
        // resumed in the browser), roll into a fresh chat once and retry with
        // the conversation carried over.
        if (typed.fileLimit && filesToSend.length && !isHandoff && !fileLimitRetried) {
          fileLimitRetried = true;
          log(`${cur.Name}: Claude refused the upload (file limit in this chat) — starting a fresh chat and retrying.`, 'warn');
          addSystem('Claude hit its file limit in that chat — opening a fresh chat and carrying the conversation over.');
          runtime.synced = { accountId: null, count: 0, files: 0 };
          continue;
        }
        if (det && det.state === 'ok' && runtime.modes[cur.Id] === 'hidden') {
          // Headless page went weird mid-flight — use a normal window for this account next time.
          runtime.forceHeaded[cur.Id] = true;
          log(`${cur.Name}: background page could not send the message — it will reopen in a normal window next time.`, 'warn');
          try { await shutdownHiddenBrowser(cur); } catch { /* ignore */ }
        }
        addSystem(`Could not send the message to Claude: ${typed.reason}`);
        break;
      }

      // The prompt is on the page now. Record that immediately: a later timeout
      // or disconnect must not make the next message re-send the whole handoff.
      // Re-read the URL: a fresh chat moves from /new to /chat/<id> on submit.
      chatUrl = await refreshTargetUrl(page, chatUrl);
      const filesBeforeThisSend = isHandoff ? 0 : syncedFiles;
      runtime.synced = { accountId: cur.Id, count: nonSystemBefore + 1, chatUrl, targetId, files: filesBeforeThisSend + filesToSend.length };
      const asst = {
        id: newMsgId('m'),
        role: 'assistant',
        text: '',
        ts: Date.now(),
        streaming: true,
        accountName: cur.Name,
      };
      conversation.messages.push(asst);
      broadcast();
      let imgChain = Promise.resolve();
      const queueImages = (imgs) => {
        imgChain = imgChain.then(() => { if (applyClaudeImages(asst, imgs)) broadcastThrottled(); }).catch(() => {});
        return imgChain;
      };

      const maxToolRounds = 3;
      const rawByRound = [];
      let stream = null;
      let round = 0;
      let before = typed.before;
      const renderedSoFar = (upTo) => {
        const parts = [];
        for (let i = 0; i <= upTo; i++) {
          const t = connectors.stripToolCalls(rawByRound[i] || '');
          if (t) parts.push(t);
        }
        return parts.join('\n\n').trim();
      };

      for (;;) {
        stream = await claude.streamReply(page.port, page.target, before, {
          timeoutMs: 300000,
          headers: runtime.abort,
          onUpdate: (text) => {
            rawByRound[round] = text;
            try { asst.text = renderedSoFar(round); } catch { asst.text = text; }
            broadcastThrottled();
          },
          onImages: (imgs) => { queueImages(imgs); },
        });
        await queueImages(stream.images || []);
        if (!stream.ok) break;
        rawByRound[round] = stream.text || '';
        const parsed = connectors.parseToolCalls(stream.text || '');
        if (parsed.found && parsed.calls.length) {
          if (round >= maxToolRounds) {
            addSystem(`Stopped after ${maxToolRounds} connector tool rounds for this message.`);
            break;
          }
          if (abort.aborted) break;
          // Run the requested MCP calls in order, then hand the results back to
          // Claude as the next prompt on the same page. Failures travel as
          // result text too, so Claude can explain or retry instead of hanging.
          const results = [];
          for (const call of parsed.calls) {
            if (abort.aborted) break;
            runtime.phase = `running connector tool (${call.alias})…`;
            broadcastThrottled();
            results.push(await connectors.executeToolCall(call));
          }
          if (!results.length) break;
          log('Connector tools: ' + results.map((r) => `${r.alias} ${r.ok ? 'ok' : 'error'}`).join(', ') + '.');
          runtime.phase = 'sending connector results…';
          broadcast();
          const nextPrompt = connectors.buildFollowUpPrompt(results, { maxRoundsLeft: maxToolRounds - round - 1 });
          const nextTyped = await claude.typeAndSubmit(page.port, page.target, nextPrompt, { abort });
          if (abort.aborted || nextTyped.aborted) {
            stream = { ok: false, aborted: true, text: renderedSoFar(round) };
            break;
          }
          if (!nextTyped.ok) {
            addSystem(`Claude asked for a connector tool and it ran, but the result could not be sent back (${nextTyped.reason}).`);
            stream = { ok: true, text: renderedSoFar(round) || '(Connector tool ran, but there was no reply text to show.)' };
            break;
          }
          // The live page now holds the extra tool-result turns; the saved
          // transcript still holds one exchange, so the synced count is unchanged.
          before = nextTyped.before;
          round++;
          continue;
        }
        if (parsed.errors && parsed.errors.length) {
          log('Connector tool block ignored: ' + parsed.errors.join(' '), 'warn');
          if (!parsed.calls.length) addSystem('Claude asked for a connector tool, but the request could not be read (' + parsed.errors[0] + ').');
        }
        break;
      }

      if (stream && stream.ok) {
        let finalText = renderedSoFar(round);
        if (!finalText) {
          const parsedFinal = connectors.parseToolCalls(stream.text || '');
          finalText = parsedFinal.found ? '' : String(stream.text || '').trim();
        }
        asst.text = finalText || '(Connector tool request could not be run.)';
        if (round === 0) { try { await refreshReplyText(page, asst); } catch { /* keep streamed text */ } }
        asst.streaming = false;
        const asstIdx = conversation.messages.indexOf(asst);
        const knownCount = conversation.messages
          .slice(0, asstIdx + 1)
          .filter((m) => m.role === 'user' || m.role === 'assistant').length;
        runtime.synced = { accountId: cur.Id, count: knownCount, chatUrl, targetId, files: runtime.synced.files || 0 };
        if (cur.Status !== 'ready') { cur.Status = 'ready'; cur.LimitedUntil = null; cur.LastLimitDetail = ''; saveAccounts(); }
        if (!cur.Email) {
          claude.getAccountInfo(page.port, page.target).then((info) => {
            if (info && info.email && !cur.Email) { cur.Email = info.email; saveAccounts(); broadcast(); }
          }).catch(() => {});
        }
        try { await captureArtifacts(page, asst); } catch (e) { log('Artifact capture failed: ' + e.message, 'warn'); }
        saveConversation();
        markTurnDone(cur, asst.text);
        break;
      }

      if (stream && stream.aborted) {
        asst.streaming = false;
        if (typeof stream.text === 'string' && stream.text) rawByRound[round] = stream.text;
        const abortedText = renderedSoFar(round) || asst.text || '';
        asst.text = abortedText;
        if (!asst.text) conversation.messages.splice(conversation.messages.indexOf(asst), 1);
        // The prompt itself went out, so the page knows everything up to this user message
        // (plus the partial reply if there is one).
        runtime.synced = { accountId: cur.Id, count: nonSystemBefore + 1 + (asst.text ? 1 : 0), chatUrl, targetId, files: runtime.synced.files || 0 };
        saveConversation();
        touchCurrentChat();
        break;
      }

      // Failed — drop the empty placeholder
      conversation.messages.splice(conversation.messages.indexOf(asst), 1);
      broadcast();
      if (abort.aborted) break;

      if (stream.limited) {
        const det = stream.detection.state === 'login' ? { ...stream.detection, state: 'expired', detail: 'Session expired' } : stream.detection;
        markAccountDead(cur, det);
        if (await switchAwayFrom(cur, det)) continue; // retry the pending message on the next account
        addSystem('Every account is out of usage right now. Your message will go through automatically once a limit resets.');
        if (canEverBecomeUsable()) runtime.retryTurn = true;
        break;
      }

      if ((stream.reason === 'disconnected' || stream.reason === 'empty reply') && !(runtime.disconnectRetryAt && runtime.disconnectRetryAt[cur.Id] && Date.now() - runtime.disconnectRetryAt[cur.Id] < 90000)) {
        // The background Claude page went away mid-answer (crash, sleep, CDP
        // timeout). Don't leave the user with an error: rebuild the page in a
        // fresh chat and resend with the handoff automatically, once.
        runtime.disconnectRetryAt = runtime.disconnectRetryAt || {};
        runtime.disconnectRetryAt[cur.Id] = Date.now();
        log(`${cur.Name}: connection to the Claude page dropped — reopening a fresh chat and retrying automatically.`, 'warn');
        await shutdownHiddenBrowser(cur);
        try {
          const lp = await cdp.livePort(store.profileDir(cur.Id));
          if (lp) await cdp.closeBrowser(lp);
        } catch { /* ignore */ }
        delete runtime.modes[cur.Id];
        cur.Port = null;
        runtime.synced = { accountId: null, count: 0, files: 0 };
        broadcast();
        continue;
      }
      if (stream.reason === 'timeout') {
        // Leave the page idle instead of still generating, so the next send works.
        try { await claude.stopGenerating(page.port, page.target); } catch { /* ignore */ }
        runtime.synced = { accountId: null, count: 0, chatUrl: '', files: 0 };
        addSystem('Claude did not finish answering in time. Try sending again.');
      } else {
        addSystem(`Claude did not answer (${stream.reason || 'unknown error'}). Try again.`);
      }
      if (pendingUserMessage() && canEverBecomeUsable()) runtime.retryTurn = true;
      break;
    }
  } catch (e) {
    log('Turn failed: ' + (e && e.message ? e.message : e), 'error');
    addSystem('Something went wrong: ' + (e && e.message ? e.message : e));
  } finally {
    runtime.generating = false;
    runtime.phase = '';
    for (const m of conversation.messages) if (m.streaming) m.streaming = false;
    saveConversation();
    broadcast();
  }
}

// ------------------------------------------------------------------ monitoring loop

let tickRunning = false;

async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  let dirty = false;
  try {
    const now = Date.now();
    // Wallpaper refresh moved off the HTTP hot path (was a blocking registry
    // query inside /api/state).
    try { refreshWallpaperIfChanged(); } catch { /* ignore */ }
    for (const a of accounts) {
      if (a.Status === 'limited' && a.LimitedUntil && new Date(a.LimitedUntil).getTime() <= now) {
        a.Status = 'unknown';
        a.LimitedUntil = null;
        a.LastLimitDetail = '';
        dirty = true;
        log(`${a.Name}: limit window ended - available again.`);
        if (a.Id === currentId && pendingUserMessage()) runtime.retryTurn = true;
      }
    }
    if (dirty) saveAccounts();

    // 1. Watch any open sign-in windows for completion.
    for (const acc of accounts) {
      if (!runtime.loginFlow[acc.Id]) continue;
      try {
        const port = await cdp.livePort(store.profileDir(acc.Id));
        if (!port) {
          // Chrome can take several seconds to start and write its port file.
          // Only treat a missing port as "window closed" after the launch grace.
          if (Date.now() - (Number(runtime.loginFlow[acc.Id]) || 0) < 15000) continue;
          // The user closed the sign-in window without finishing.
          runtime.loginFlow[acc.Id] = false;
          delete runtime.modes[acc.Id];
          acc.Port = null;
          if (acc.Status === 'login') acc.Status = 'expired';
          if (acc.Status !== 'limited') {
            acc.LastLimitDetail = acc.LastLimitDetail || 'Sign-in required';
            runtime.views[acc.Id] = { state: 'expired', detail: 'Sign-in window closed', url: '' };
          }
          dirty = true;
          log(`${acc.Name}: sign-in window closed before sign-in finished.`, 'warn');
          continue;
        }
        const pages = await cdp.listPages(port);
        let target = claude.findClaudeTarget(pages);
        // pages exist but none is claude.ai: the visible window is on a Google /
        // magic-link sign-in page. Leave it alone; do not navigate it away.
        if (!target) continue;
        const det = await safeDetect(port, target);
        if (!det) continue;
        if (det.state === 'limited') {
          await finishLogin(acc, port, target);
        } else if (det.state === 'ok') {
          // Only count it as signed in once the chat composer is actually there —
          // a page that is still redirecting/loading also reports "ok".
          const rdy = await claude.waitReady(port, target, 1500);
          if (rdy && rdy.ready) await finishLogin(acc, port, target);
        }
      } catch (e) {
        log(`Sign-in check failed for ${acc.Name}: ${e.message}`, 'error');
      }
    }

    // 2. Watch the active account when idle.
    const cur = findAccount(currentId);
    if (cur && !runtime.generating && !runtime.switching && !runtime.resetting && !runtime.loginFlow[cur.Id]) {
      try {
        if (isLimitedNow(cur) && settings.autoSwitch && pickNext(new Set([cur.Id]))) {
          // Known to be out of usage from before (e.g. previous session) — move on.
          log(`${cur.Name} is out of usage — moving to the next account.`, 'warn');
          await switchAwayFrom(cur, { state: 'limited', detail: cur.LastLimitDetail || '' });
        } else {
          if (cur.Status === 'limited' && clearExpiredLimit(cur)) dirty = true;
          const { port, target } = await getLiveTarget(cur);
          if (port && target) {
            const det = await safeDetect(port, target);
            // The user may have switched accounts while we were awaiting CDP.
            // Never act on a stale snapshot of the previous account.
            if (currentId !== cur.Id || findAccount(currentId) !== cur || runtime.generating || runtime.switching || runtime.resetting) return;
            if (det) {
              runtime.views[cur.Id] = { state: det.state, detail: det.detail, url: det.url };
              if (det.state === 'ok') {
                // A composer has to be present before calling the account ready.
                const rdy = await claude.waitReady(port, target, 900);
                if (currentId !== cur.Id || runtime.generating || runtime.switching || runtime.resetting) return;
                if (rdy && rdy.ready) {
                  if (cur.Status !== 'ready' && !runtime.loginFlow[cur.Id]) {
                    cur.Status = 'ready';
                    cur.LimitedUntil = null;
                    cur.LastLimitDetail = '';
                    dirty = true;
                    log(`${cur.Name}: signed in and ready.`);
                  }
                  if (!cur.Email) {
                    const info = await claude.getAccountInfo(port, target);
                    if (info && info.email) { cur.Email = info.email; dirty = true; }
                  }
                  try { await backfillArtifacts(port, target); } catch { /* logged inside */ }
                }
              } else if (det.state === 'limited' || det.state === 'expired' || det.state === 'login') {
                const sig = det.state + '|' + (det.detail || '');
                if (runtime.lastSig[cur.Id] !== sig || Date.now() - (runtime.lastAttempt[cur.Id] || 0) > 20000) {
                  const firstForSig = runtime.lastSig[cur.Id] !== sig;
                  runtime.lastSig[cur.Id] = sig;
                  runtime.lastAttempt[cur.Id] = Date.now();
                  const treat = det.state === 'login' ? { ...det, state: 'expired', detail: 'Session expired' } : det;
                  markAccountDead(cur, treat);
                  broadcast();
                  if (settings.autoSwitch && (treat.state !== 'expired' || settings.switchOnExpired)) {
                    await switchAwayFrom(cur, treat);
                  } else if (firstForSig) {
                    log(
                      settings.autoSwitch
                        ? `Not switching away from ${cur.Name} — "On login expired" is set to only flag it.`
                        : `Auto-switch is off — staying on ${cur.Name}. You can switch from the sidebar.`,
                      'warn'
                    );
                  }
                }
              }
            }
          } else if (cur.Status === 'ready' || cur.Status === 'unknown') {
            runtime.views[cur.Id] = { state: 'closed', detail: 'Background page not running', url: '' };
          }
        }
      } catch (e) {
        log(`Check failed for ${cur.Name}: ${e.message}`, 'error');
      }
    }

    // 2. Deliver a waiting message if an account is usable again.
    try { await maybeRetryTurn(); } catch (e) { log('Retry failed: ' + e.message, 'error'); }
  } catch (e) {
    log('Loop error: ' + (e && e.stack ? e.stack : e), 'error');
  } finally {
    // Save even when one account's check returned early (stale snapshot), so a
    // sign-in or limit change detected earlier in the same pass is not lost.
    if (dirty) saveAccounts();
    tickRunning = false;
    broadcast();
  }
}

async function loop() {
  try { await tick(); } catch { /* logged */ }
  setTimeout(loop, settings.checkIntervalMs);
}

// ------------------------------------------------------------------ app shell window

function openShell() {
  const url = `http://127.0.0.1:${APP_PORT}/`;
  const exe = cdp.findBrowser();
  if (!exe) {
    // Last resort: open the UI in whatever the default browser is.
    try {
      const p = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', (e) => log('Could not open the app window: ' + e.message, 'error')); p.unref();
      return true;
    } catch (e) {
      log('Could not open the app window: ' + e.message, 'error');
      return false;
    }
  }
  const shellDir = path.join(store.DATA_DIR, 'app-shell');
  const args = [
    `--user-data-dir=${shellDir}`,
    `--app=${url}`,
    '--window-size=1240,860',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,msEdgeSplitScreen',
    '--hide-crash-restore-bubble',
  ];
  try {
    const p = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
    p.on('error', (e) => log('Could not open the app window: ' + e.message, 'error'));
    p.unref();
    return true;
  } catch (e) {
    log('Could not open the app window: ' + e.message, 'error');
    return false;
  }
}

/** Locate cas.exe, the console launcher for the bundled terminal UI. */
function findCasExe() {
  const candidates = [
    path.join(path.dirname(process.execPath), 'cas.exe'),
    path.join(__dirname, '..', 'dist', 'cas.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'ClaudeSwitcher', 'app', 'cas.exe'),
  ];
  // Packaged exe: cas.exe sits beside the app; dev: `node src/main.js` + dist\cas.exe.
  for (const c of candidates) { try { if (c && fs.existsSync(c)) return c; } catch { /* next */ } }
  return null;
}

/** Open the Claude Code-styled terminal UI in a fresh console window. */
function openTerminal() {
  const cas = findCasExe();
  if (!cas) { log('Could not open the terminal: cas.exe was not found beside the app.', 'error'); return false; }
  try {
    const args = [];
    if (APP_PORT !== 8787) args.push('--port', String(APP_PORT));
    // detached + stdio:'ignore' gives a console-subsystem child NO console
    // (DETACHED_PROCESS), so `start` is used to open cas.exe in its own
    // visible console window instead.
    const line = `start "" "${cas}"${args.length ? ' ' + args.map((a) => `"${a}"`).join(' ') : ''}`;
    const p = spawn(process.env.COMSPEC || 'cmd.exe', ['/d', '/c', line], { cwd: path.dirname(cas), detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
    p.on('error', (e) => log('Could not open the terminal: ' + e.message, 'error'));
    p.unref();
    return true;
  } catch (e) {
    log('Could not open the terminal: ' + e.message, 'error');
    return false;
  }
}

/** Open the dedicated localhost web UI in the user's normal browser. */
function openLocalhost() {
  const url = `http://127.0.0.1:${APP_PORT}/local`;
  try {
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const bin = process.platform === 'win32' ? 'cmd' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
    const p = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', (e) => log('Could not open localhost in the browser: ' + e.message, 'error'));
    p.unref();
    return true;
  } catch (e) {
    log('Could not open localhost in the browser: ' + e.message, 'error');
    return false;
  }
}

// ------------------------------------------------------------------ http server

function readBody(req, maxBytes) {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 3e6;
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      // Keep reading so the client actually receives the 400/413 instead of a
      // connection reset mid-upload; oversized JSON is simply discarded.
      if (size > limit) { done = true; chunks.length = 0; resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      const data = Buffer.concat(chunks).toString('utf8');
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve(null); }
    });
    req.on('error', () => { if (!done) { done = true; resolve(null); } });
  });
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/** Stream an uploaded file to disk (POST /api/uploads?name=...&type=...). */
function receiveUpload(req, res, url) {
  return new Promise((resolve) => {
    const name = safeUploadName(url.searchParams.get('name') || 'file');
    const givenType = url.searchParams.get('type') || '';
    const id = crypto.randomBytes(12).toString('hex');
    const dir = path.join(UPLOADS_DIR, id);
    const finalPath = path.join(dir, name);
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      req.resume();
      sendJson(res, 413, { error: 'File is too large (the limit is 500 MB per file).' });
      return resolve();
    }
    let done = false;
    let out = null;
    const cleanup = () => {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch { /* ignore */ }
    };
    const fail = (code, message) => {
      if (done) return;
      done = true;
      try { req.unpipe(out); } catch { /* ignore */ }
      req.resume();
      const finish = () => {
        cleanup();
        if (!res.headersSent) sendJson(res, code, { error: message });
        resolve();
      };
      if (out && !out.closed) {
        out.once('close', finish);
        try { out.destroy(); } catch { finish(); }
      } else finish();
    };
    const partPath = finalPath + '.part';
    try {
      fs.mkdirSync(dir, { recursive: true });
      // Write to a .part file and rename once complete, so a crash mid-stream
      // never leaves a truncated attachment that looks finished.
      out = fs.createWriteStream(partPath);
    } catch (e) {
      cleanup();
      sendJson(res, 500, { error: 'Could not save the attachment: ' + e.message });
      return resolve();
    }
    let size = 0;
    res.on('close', () => { if (!done && !res.writableEnded) fail(400, 'Upload cancelled.'); });
    out.on('error', (e) => fail(500, 'Could not save the attachment: ' + e.message));
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_UPLOAD_BYTES) fail(413, 'File is too large (the limit is 500 MB per file).');
    });
    req.on('aborted', () => fail(400, 'Upload cancelled.'));
    req.on('error', () => fail(400, 'Upload failed.'));
    out.on('finish', () => {
      if (done) return;
      done = true;
      if (!size) {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
        sendJson(res, 400, { error: 'File is empty.' });
        return resolve();
      }
      try { fs.renameSync(partPath, finalPath); } catch (e) {
        cleanup();
        sendJson(res, 500, { error: 'Could not save the attachment: ' + e.message });
        return resolve();
      }
      const mime = mimeFromName(name, givenType);
      uploads[id] = { id, name, mime, size, file: name, createdAt: Date.now() };
      saveUploads();
      const u = publicUpload(uploads[id]);
      sendJson(res, 200, { ok: true, ...u });
      resolve();
    });
    req.pipe(out);
  });
}

/** Serve a stored attachment with HTTP Range support (needed for video/audio scrubbing). */
function serveUpload(req, res, up) {
  const filePath = path.join(UPLOADS_DIR, up.id, up.file);
  let st = null;
  try { st = fs.statSync(filePath); } catch { return sendJson(res, 404, { error: 'Attachment file is missing.' }); }
  const total = st.size;
  const headers = {
    'Content-Type': up.mime || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'Content-Disposition': `${up.mime && /^(image|video|audio)\//.test(up.mime) ? 'inline' : 'attachment'}; filename="${String(up.file).replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(up.name)}`,
  };
  let start = 0;
  let end = total - 1;
  let code = 200;
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(String(range).trim())) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    const a = m[1] === '' ? null : Number(m[1]);
    const b = m[2] === '' ? null : Number(m[2]);
    if (a === null && b === null) { /* ignore */ }
    else if (a === null) {
      // suffix range: last N bytes
      const n = Math.min(total, b || 0);
      start = total - n;
      end = total - 1;
    } else {
      start = a;
      end = b === null ? total - 1 : Math.min(b, total - 1);
    }
    if (start > end || start >= total || start < 0 || (a !== null && Number.isNaN(a)) || (b !== null && Number.isNaN(b))) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}`, 'Content-Length': 0 });
      return res.end();
    }
    code = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
  }
  headers['Content-Length'] = total === 0 ? 0 : end - start + 1;
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || total === 0) return res.end();
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  res.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
}

// ------------------------------------------------------------------ background / theme image

/** Identify an image from its magic bytes; returns the file extension or ''. */
function sniffImageExt(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (buf.toString('ascii', 0, 2) === 'BM') return 'bmp';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)$/.test(buf.toString('ascii', 8, 12))) return 'avif';
  return '';
}

function deleteThemeImageFile(name) {
  if (typeof name !== 'string' || !store.THEME_IMAGE_RE.test(name)) return;
  try { fs.rmSync(path.join(THEMES_DIR, name), { force: true }); } catch { /* ignore */ }
}

function serveThemeImage(req, res) {
  const name = settings.themeImage;
  if (!name || !store.THEME_IMAGE_RE.test(name)) return sendJson(res, 404, { error: 'No background image is set.' });
  const filePath = path.join(THEMES_DIR, name);
  let st = null;
  try { st = fs.statSync(filePath); } catch { return sendJson(res, 404, { error: 'The background image file is missing.' }); }
  const mime = THEME_EXT_MIME[extOf(name)];
  if (!mime) return sendJson(res, 404, { error: 'No background image is set.' });
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': st.size,
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Disposition': 'inline',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  res.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
}

/** Save an uploaded background image (POST /api/theme/image?name=...&type=...). */
function receiveThemeImage(req, res, url) {
  return new Promise((resolve) => {
    const givenType = String(url.searchParams.get('type') || '').toLowerCase().split(';')[0].trim();
    if (givenType && !givenType.startsWith('image/')) {
      req.resume();
      sendJson(res, 415, { error: 'Background must be an image (PNG, JPG, WebP, GIF, BMP or AVIF).' });
      return resolve();
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_THEME_BYTES) {
      req.resume();
      sendJson(res, 413, { error: 'Image is too large (the limit is 12 MB).' });
      return resolve();
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const stop = (code, error) => {
      if (done) return;
      done = true;
      chunks.length = 0;
      try { sendJson(res, code, { error }); } catch { /* ignore */ }
      resolve();
    };
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > MAX_THEME_BYTES) { req.resume(); return stop(413, 'Image is too large (the limit is 12 MB).'); }
      chunks.push(c);
    });
    req.on('aborted', () => stop(400, 'Upload cancelled.'));
    req.on('error', () => stop(400, 'Upload failed.'));
    req.on('end', () => {
      if (done) return;
      if (!size) return stop(400, 'The image is empty.');
      const buf = Buffer.concat(chunks);
      const ext = sniffImageExt(buf);
      if (!ext) return stop(415, 'That file is not a supported image (use PNG, JPG, WebP, GIF, BMP or AVIF).');
      const filename = crypto.randomBytes(12).toString('hex') + '.' + ext;
      try {
        fs.writeFileSync(path.join(THEMES_DIR, filename), buf);
      } catch (e) {
        return stop(500, 'Could not save the image: ' + e.message);
      }
      done = true;
      const old = settings.themeImage;
      const wasImage = settings.themePreset === 'image' && !!old;
      const name = safeUploadName(url.searchParams.get('name') || ('background.' + ext));
      settings.themeImage = filename;
      settings.themeImageName = name;
      settings.themeImageMime = THEME_EXT_MIME[ext];
      settings.themePreset = 'image';
      // Blur belongs to the Glass look; a fresh photo starts sharp so it reads
      // as a photo instead of a frosted smear carried over from Glass.
      if (!wasImage) { settings.themeBlur = 0; settings.themeDim = 0; }
      saveSettings();
      if (old && old !== filename) deleteThemeImageFile(old);
      log(`Background image changed (${name}).`);
      sendJson(res, 200, { ok: true, settings: publicSettings() });
      broadcast();
      resolve();
    });
  });
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method;
  // Only this machine's loopback UI may call the API. This blocks DNS
  // rebinding and cross-site form/fetch requests from random web pages.
  const hostRaw = String(req.headers.host || '').trim();
  const hostMatch = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostRaw);
  const hostName = hostMatch ? hostMatch[1].replace(/^\[|\]$/g, '').toLowerCase() : '';
  const hostPort = hostMatch && hostMatch[2] ? Number(hostMatch[2]) : 0;
  if (!hostMatch || (hostName !== '127.0.0.1' && hostName !== 'localhost' && hostName !== '::1') || hostPort !== APP_PORT) {
    return sendJson(res, 403, { error: 'Forbidden host.' });
  }
  if (method !== 'GET' && method !== 'HEAD') {
    // Only this exact app origin may mutate state. Other loopback ports (a dev
    // server, notebook, another local app) are NOT trusted: they could otherwise
    // send a CORS "simple" POST with text/plain and drive the API blindly.
    const allowedOrigins = new Set([
      `http://127.0.0.1:${APP_PORT}`,
      `http://localhost:${APP_PORT}`,
      `http://[::1]:${APP_PORT}`,
    ]);
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!allowedOrigins.has(String(origin))) return sendJson(res, 403, { error: 'Forbidden origin.' });
    }
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'none') {
      return sendJson(res, 403, { error: 'Forbidden origin.' });
    }
  }

  if (method === 'GET' && url.pathname === '/api/ping') return sendJson(res, 200, { app: APP_NAME, v: APP_VERSION, versionName: APP_VERSION_NAME, pid: process.pid });
  if (method === 'GET' && url.pathname === '/api/usage') {
    // Public download counts, straight from the public Releases API (the same
    // numbers the GitHub Pages usage page shows). Owner-only activity stays in
    // tools/usage-owner.js, which needs your token and never touches the app.
    const pageUrl = `https://${String(GITHUB_OWNER).toLowerCase()}.github.io/${GITHUB_REPO}/usage.html`;
    if (usageCacheDoc && Date.now() - usageCacheAt < 5 * 60 * 1000) return sendJson(res, 200, usageCacheDoc);
    try {
      let doc = null;
      let generatedAt = '';
      try {
        const r = await fetch(`https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases?per_page=100`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'claude-switcher-app', 'X-GitHub-Api-Version': '2022-11-28' },
          signal: AbortSignal.timeout(6000),
        });
        if (r.ok) {
          const list = await r.json();
          const rows = [];
          let total = 0, totalFull = 0, totalLite = 0;
          for (const rel of Array.isArray(list) ? list : []) {
            if (!rel || rel.draft) continue;
            const assets = [];
            let relTotal = 0;
            for (const a of rel.assets || []) {
              const n = String(a.name || '').toLowerCase();
              const kind = n.endsWith('.zip') ? (n.includes('-lite') ? 'lite' : 'full') : n.endsWith('.sha256') ? 'checksum' : 'other';
              const d = Number(a.download_count) || 0;
              assets.push({ name: a.name, kind, downloads: d, size: Number(a.size) || 0 });
              if (kind === 'checksum') continue;
              relTotal += d; total += d;
              if (kind === 'full') totalFull += d;
              if (kind === 'lite') totalLite += d;
            }
            rows.push({ tag: rel.tag_name || '', name: rel.name || rel.tag_name || '', publishedAt: rel.published_at || rel.created_at || '', downloads: relTotal, assets });
          }
          rows.sort((a, b) => String(b.publishedAt).localeCompare(String(a.publishedAt)));
          doc = { repo: GITHUB_OWNER + '/' + GITHUB_REPO, totalDownloads: total, totalFull, totalLite, releases: rows };
        }
      } catch { doc = null; }
      if (!doc) {
        // Fallback: the snapshot the Pages workflow commits when the API is
        // rate-limited or unreachable.
        const r = await fetch(`https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/main/docs/usage.json`, { signal: AbortSignal.timeout(4000) });
        if (r.ok) { doc = await r.json(); generatedAt = (doc && doc.generatedAt) || ''; }
      }
      if (!doc) return sendJson(res, 200, { ok: false, error: 'Could not load download stats from GitHub.', page: pageUrl });
      const out = {
        ok: true,
        repo: doc.repo || (GITHUB_OWNER + '/' + GITHUB_REPO),
        generatedAt,
        totalDownloads: Number(doc.totalDownloads) || 0,
        totalFull: Number(doc.totalFull) || 0,
        totalLite: Number(doc.totalLite) || 0,
        releases: Array.isArray(doc.releases) ? doc.releases.map((x) => ({
          tag: x.tag || '', name: x.name || '', publishedAt: x.publishedAt || '', downloads: Number(x.downloads) || 0,
          assets: Array.isArray(x.assets) ? x.assets.filter((a) => a && a.kind !== 'checksum').map((a) => ({ name: a.name, kind: a.kind, downloads: Number(a.downloads) || 0 })) : [],
        })) : [],
        page: pageUrl,
      };
      usageCacheDoc = out;
      usageCacheAt = Date.now();
      return sendJson(res, 200, out);
    } catch (e) {
      return sendJson(res, 200, { ok: false, error: 'Could not reach GitHub for usage stats.', page: pageUrl });
    }
  }
  if (method === 'GET' && url.pathname === '/api/artifact') {
    const id = String(url.searchParams.get('id') || '');
    const a = /^[a-f0-9]{20}$/.test(id) ? artifactHost.entries.get(id) : null;
    let st = null;
    if (a) { try { st = fs.statSync(path.join(ARTIFACTS_DIR, id, 'gate')); } catch { st = null; } }
    if (!a || !st || !st.isFile()) return sendJson(res, 404, { error: 'That artifact is no longer available.' });
    const ak = artifactKind(a.name, a.mime);
    let text = null;
    if (ak === 'html' || ak === 'text') {
      try { text = fs.readFileSync(path.join(ARTIFACTS_DIR, id, 'gate'), 'utf8'); } catch { text = null; }
      if (text == null) return sendJson(res, 404, { error: 'That artifact is no longer available.' });
    }
    let port = 0;
    if (ak === 'html' || ak === 'image') {
      try { port = await ensureArtifactHost(); } catch { port = 0; }
    }
    return sendJson(res, 200, {
      ok: true, id, name: a.name, mime: a.mime, kind: ak, size: st.size,
      text: text == null ? '' : text,
      previewUrl: port ? `http://127.0.0.1:${port}/a/${id}/` : '',
      downloadUrl: ak === 'binary' ? `/api/artifact/file?id=${id}` : '',
    });
  }
  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/api/artifact/file') {
    const id = String(url.searchParams.get('id') || '');
    const a = /^[a-f0-9]{20}$/.test(id) ? artifactHost.entries.get(id) : null;
    const fp = a ? path.join(ARTIFACTS_DIR, id, 'gate') : '';
    let st = null;
    try { st = fs.statSync(fp); } catch { st = null; }
    if (!a || !st || !st.isFile()) return sendJson(res, 404, { error: 'That file is no longer available.' });
    res.writeHead(200, {
      'Content-Type': a.mime || 'application/octet-stream',
      'Content-Length': st.size,
      'Content-Disposition': "attachment; filename*=utf-8''" + encodeURIComponent(a.name),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    if (method === 'HEAD') return res.end();
    return fs.createReadStream(fp).pipe(res);
  }
  const cimgMatch = method === 'GET' && url.pathname.match(/^\/api\/claude-images\/([a-f0-9]{20}\.(?:png|jpe?g|webp|gif))$/i);
  if (cimgMatch) {
    const file = cimgMatch[1].toLowerCase();
    const fp = path.join(CLAUDE_IMAGES_DIR, file);
    let buf;
    try { buf = fs.readFileSync(fp); } catch { return sendJson(res, 404, { error: 'Image not found.' }); }
    const ext = file.split('.').pop();
    res.writeHead(200, {
      'Content-Type': CLAUDE_IMAGE_TYPES[ext] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'private, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    return res.end(buf);
  }
  if (method === 'GET' && url.pathname === '/api/state') {
    return sendJson(res, 200, publicState());
  }

  if (method === 'GET' && url.pathname === '/api/events') {
    req.socket && req.socket.setKeepAlive && req.socket.setKeepAlive(true, 15000);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1200\n');
    res.write(`data: ${JSON.stringify(publicState())}\n\n`);
    sseClients.add(res);
    const beat = setInterval(() => {
      // SSE comment heartbeat: browsers ignore it, Node clients that parse
      // `data:` lines never mistake it for a state snapshot. A sleeping client
      // is dropped rather than buffering pings forever.
      if (res.writableLength > 65536) { clearInterval(beat); sseClients.delete(res); try { res.destroy(); } catch { /* ignore */ } return; }
      try { res.write(`: ping ${Date.now()}\n\n`); } catch { clearInterval(beat); sseClients.delete(res); try { res.destroy(); } catch { /* ignore */ } }
    }, 15000);
    const drop = () => { clearInterval(beat); sseClients.delete(res); };
    req.on('close', drop);
    req.on('aborted', drop);
    res.on('error', drop);
    return;
  }

  if (method === 'GET' && url.pathname === '/api/update') {
    const force = url.searchParams.get('force') === '1';
    const info = await checkLatestRelease(force);
    return sendJson(res, 200, info);
  }

  if (method === 'POST' && url.pathname === '/api/shell/open') {
    // Explicit request (the terminal's /app command): open even when the server
    // was started headless by cas. Startup still respects NO_SHELL.
    const ok = openShell();
    return sendJson(res, ok ? 200 : 500, ok ? { ok: true } : { error: 'Could not open the app window.' });
  }

  if (method === 'POST' && url.pathname === '/api/localhost/open') {
    const url = `http://127.0.0.1:${APP_PORT}/local`;
    const ok = NO_SHELL ? true : openLocalhost();
    return sendJson(res, 200, { ok, url });
  }

  if (method === 'POST' && url.pathname === '/api/terminal/open') {
    const ok = openTerminal();
    return sendJson(res, ok ? 200 : 500, ok ? { ok: true } : { error: 'Could not open the terminal (cas.exe not found).' });
  }

  // ---------------- accounts
  if (method === 'POST' && url.pathname === '/api/accounts') {
    const body = await readBody(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'Bad JSON' });
    const acc = store.normalizeAccount({
      Id: crypto.randomBytes(16).toString('hex'),
      Name: String(body.Name != null ? body.Name : (body.name != null ? body.name : '')).trim().slice(0, 80) || 'Account ' + (accounts.length + 1),
      Email: String(body.Email != null ? body.Email : (body.email != null ? body.email : '')).trim().slice(0, 200),
      Type: (body.Type != null ? body.Type : body.type) === 'google' ? 'google' : 'claude',
      Status: 'login',
    });
    accounts.push(acc);
    saveAccounts();
    if (!currentId) setCurrent(acc.Id);
    log(`Added ${acc.Name}${acc.Email ? ' (' + acc.Email + ')' : ''}.`);
    broadcast();
    try {
      await startLoginFlow(acc);
      return sendJson(res, 200, { ok: true, account: acc, login: true });
    } catch (e) {
      log(`Could not open the sign-in window for ${acc.Name}: ${e.message}`, 'error');
      broadcast();
      return sendJson(res, 500, { error: e.message, account: acc });
    }
  }

  if (parts[1] === 'accounts' && parts[2]) {
    const acc = findAccount(parts[2]);
    if (!acc) return sendJson(res, 404, { error: 'Account not found' });

    if (method === 'PUT' && parts.length === 3) {
      const body = await readBody(req);
      if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
      const pName = body.Name != null ? body.Name : body.name;
      const pEmail = body.Email != null ? body.Email : body.email;
      const pType = body.Type != null ? body.Type : body.type;
      if (typeof pName === 'string' && pName.trim()) acc.Name = pName.trim().slice(0, 80);
      if (typeof pEmail === 'string') acc.Email = pEmail.trim().slice(0, 200);
      if (pType === 'google' || pType === 'claude') acc.Type = pType;
      saveAccounts();
      broadcast();
      return sendJson(res, 200, { ok: true, account: acc });
    }

    if (method === 'DELETE' && parts.length === 3) {
      if (runtime.generating && currentId === acc.Id) return sendJson(res, 409, { error: 'Wait for the current reply to finish first.' });
      if (switchBusyFor(acc.Id)) return sendJson(res, 409, { error: 'Wait for the current account switch to finish first.' });
      runtime.loginFlow[acc.Id] = false;
      const live = await cdp.livePort(store.profileDir(acc.Id));
      if (live) await cdp.closeBrowser(live);
      delete runtime.modes[acc.Id];
      delete runtime.views[acc.Id];
      // Never claim the profile is gone when files are still locked on disk.
      // Keeping the account row lets the user retry instead of leaving stale
      // cookies behind with no way to clear them from the UI.
      try {
        fs.rmSync(store.profileDir(acc.Id), { recursive: true, force: true, maxRetries: 6, retryDelay: 350 });
      } catch (e) {
        log(`Could not remove ${acc.Name}'s browser profile: ${e.message}`, 'error');
        return sendJson(res, 500, { error: 'Some browser files are still open. Close the sign-in window for ' + acc.Name + ' and try again.' });
      }
      accounts = accounts.filter((a) => a.Id !== acc.Id);
      if (currentId === acc.Id) {
        currentId = null;
        for (const a of accounts) { if (a.Status !== 'expired' && a.Status !== 'login') { currentId = a.Id; break; } }
        if (!currentId && accounts[0]) currentId = accounts[0].Id;
        saveSettings();
      }
      saveAccounts();
      log(`Removed ${acc.Name} and its browser profile.`);
      broadcast();
      return sendJson(res, 200, { ok: true });
    }

    // Wipe a single account's browser profile (cookies, storage, cache) so the
    // next sign-in starts completely clean.
    if (method === 'POST' && parts.length === 4 && parts[3] === 'profile') {
      if (runtime.generating && currentId === acc.Id) return sendJson(res, 409, { error: 'Wait for the current reply to finish first.' });
      if (switchBusyFor(acc.Id)) return sendJson(res, 409, { error: 'Wait for the current account switch to finish first.' });
      runtime.loginFlow[acc.Id] = false;
      const live = await cdp.livePort(store.profileDir(acc.Id));
      if (live) await cdp.closeBrowser(live);
      delete runtime.modes[acc.Id];
      delete runtime.views[acc.Id];
      let cleared = true;
      try {
        fs.rmSync(store.profileDir(acc.Id), { recursive: true, force: true, maxRetries: 6, retryDelay: 300 });
      } catch (e) { cleared = false; }
      if (cleared) {
        acc.Status = 'login';
        acc.LimitedUntil = null;
        acc.LastLimitDetail = '';
        saveAccounts();
      }
      log(cleared ? `Cleared browser data for ${acc.Name}.` : `Could not remove every file in ${acc.Name}'s browser profile.`, cleared ? 'info' : 'error');
      broadcast();
      if (!cleared) return sendJson(res, 500, { error: 'Some browser files are still open. Close the sign-in window for ' + acc.Name + ' and try again.' });
      return sendJson(res, 200, { ok: true });
    }

    // Open the visible sign-in window (first login, re-login, or after expiry)
    if (method === 'POST' && parts[3] === 'login') {
      if (runtime.generating && currentId === acc.Id) return sendJson(res, 409, { error: 'Wait for the current reply to finish first.' });
      if (switchBusyFor(acc.Id)) return sendJson(res, 409, { error: 'Wait for the current account switch to finish first.' });
      try {
        await startLoginFlow(acc);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        log(`Could not open the sign-in window for ${acc.Name}: ${e.message}`, 'error');
        return sendJson(res, 500, { error: e.message });
      }
    }

    // Make this the active chatting account
    if (method === 'POST' && parts[3] === 'use') {
      if (runtime.generating || runtime.switching) return sendJson(res, 409, { error: 'Wait for the current reply to finish first.' });
      if (runtime.resetting) return sendJson(res, 409, { error: 'One moment — still opening the chat.' });
      try {
        if (acc.Status === 'expired' || acc.Status === 'login' || runtime.loginFlow[acc.Id]) {
          await startLoginFlow(acc);
          return sendJson(res, 200, { ok: true, login: true });
        }
        const alreadyLive = acc.Id === currentId && !isLimitedNow(acc) && runtime.modes[acc.Id] && (await cdp.livePort(store.profileDir(acc.Id)));
        if (alreadyLive) {
          return sendJson(res, 200, { ok: true, already: true });
        }
        const wasCurrent = acc.Id === currentId;
        const oldCurrent = wasCurrent ? null : findAccount(currentId);
        // Surface the manual switch through the same live switching state the
        // auto-switcher uses, so the UI shows its switch animation and other
        // requests wait instead of racing this one.
        runtime.switching = { from: wasCurrent ? null : currentId, to: acc.Id, stage: 'Opening ' + acc.Name };
        broadcast();
        let page;
        let retryAfterSwitch = false;
        try {
          page = await ensureChatPage(acc, { fresh: true });
          if (!page.ok) {
            if (page.limited) {
              markAccountDead(acc, page.detection || { state: 'limited', detail: '', text: '' });
              try { await shutdownHiddenBrowser(acc); } catch { /* ignore */ }
              return sendJson(res, 409, { error: `${acc.Name} is out of usage right now.` });
            }
            if (page.needsLogin) {
              markAccountDead(acc, { state: 'expired', detail: 'Sign-in required' });
              runtime.switching = null;
              broadcast();
              try { await startLoginFlow(acc); } catch (e) { try { await shutdownHiddenBrowser(acc); } catch { /* ignore */ } return sendJson(res, 500, { error: e.message }); }
              return sendJson(res, 200, { ok: true, login: true });
            }
            try { await shutdownHiddenBrowser(acc); } catch { /* ignore */ }
            return sendJson(res, 500, { error: page.reason || 'Could not open this account.' });
          }
          setCurrent(acc.Id);
          if (acc.Status === 'limited') { acc.Status = 'ready'; acc.LimitedUntil = null; acc.LastLimitDetail = ''; saveAccounts(); }
          if (oldCurrent && oldCurrent.Id !== acc.Id) {
            try { await shutdownHiddenBrowser(oldCurrent); } catch { /* ignore */ }
          }
          const msgs = conversation.messages.filter((m) => m.role !== 'system').length;
          if (!wasCurrent && !pendingUserMessage()) {
            addSystem(`Now using ${acc.Name}.` + (msgs ? ' Your history carries over with the next message.' : ''));
          }
          retryAfterSwitch = true;
          return sendJson(res, 200, { ok: true });
        } finally {
          if (runtime.switching && runtime.switching.to === acc.Id) runtime.switching = null;
          broadcast();
          if (retryAfterSwitch) maybeRetryTurn().catch(() => {});
        }
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }

    if (method === 'POST' && parts[3] === 'reset') {
      acc.Status = 'unknown';
      acc.LimitedUntil = null;
      acc.LastLimitDetail = '';
      delete runtime.lastAttempt[acc.Id];
      delete runtime.lastSig[acc.Id];
      saveAccounts();
      log(`${acc.Name}: limit flag cleared.`);
      broadcast();
      return sendJson(res, 200, { ok: true });
    }
  }

  // ---------------- attachments / uploads
  if (method === 'POST' && url.pathname === '/api/uploads') return receiveUpload(req, res, url);

  if (parts[1] === 'uploads' && parts[2] && parts.length === 3) {
    const id = parts[2];
    const up = /^[a-f0-9]{8,40}$/.test(id) ? uploads[id] : null;
    if (method === 'DELETE') {
      if (!up) return sendJson(res, 404, { error: 'Attachment not found.' });
      if (referencedUploadIds().has(id)) return sendJson(res, 409, { error: 'That attachment is already part of the conversation.' });
      if (runtime.generating && pendingUserMessage() && Array.isArray(pendingUserMessage().attachments) && pendingUserMessage().attachments.some((a) => a && a.id === id)) {
        return sendJson(res, 409, { error: 'That attachment is being sent right now.' });
      }
      removeUpload(id);
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET' || method === 'HEAD') {
      if (!up) return sendJson(res, 404, { error: 'Attachment not found.' });
      return serveUpload(req, res, up);
    }
  }

  // ---------------- chat
  if (method === 'POST' && url.pathname === '/api/chat/send') {
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
    // A send retried after a dropped connection must not be delivered twice.
    const clientId = typeof body.clientId === 'string' && /^[A-Za-z0-9._-]{8,90}$/.test(body.clientId) ? body.clientId : '';
    const seenBefore = clientId ? runtime.sendSeen.get(clientId) : null;
    if (seenBefore && Date.now() - seenBefore.at < 600000) {
      return sendJson(res, 200, { ok: true, duplicate: true, message: { id: seenBefore.msgId, role: 'user', text: typeof body.text === 'string' ? body.text.trim() : '' } });
    }
    if (runtime.generating || runtime.switching || runtime.resetting) {
      return sendJson(res, 409, { error: runtime.resetting ? 'Opening a chat — send again in a second.' : 'Claude is still answering — give it a moment.' });
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const rawAtts = Array.isArray(body.attachments) ? body.attachments : [];
    const attachments = [];
    const seen = new Set();
    for (const a of rawAtts) {
      const id = typeof a === 'string' ? a : (a && a.id);
      if (typeof id !== 'string' || !uploads[id] || seen.has(id)) continue;
      seen.add(id);
      const u = publicUpload(uploads[id]);
      attachments.push({ id: u.id, name: u.name, mime: u.mime, size: u.size, kind: u.kind });
    }
    if (rawAtts.length && !attachments.length) return sendJson(res, 400, { error: 'Those attachments are no longer available — attach them again.' });
    if (rawAtts.length > MAX_ATTACHMENTS) return sendJson(res, 400, { error: `Too many attachments (max ${MAX_ATTACHMENTS} per message).` });
    if (!text && !attachments.length) return sendJson(res, 400, { error: 'Empty message.' });
    const msg = {
      id: newMsgId('m'),
      role: 'user',
      text,
      ts: Date.now(),
    };
    // `/command …` from an enabled plugin is stored as the typed text for the
    // bubble, with the expanded prompt kept separately for Claude.
    const pluginHit = connectors.expandPluginCommand(text);
    if (pluginHit) {
      msg.prompt = pluginHit.prompt;
      msg.plugin = pluginHit.command;
    }
    if (attachments.length) msg.attachments = attachments;
    conversation.messages.push(msg);
    if (clientId) {
      runtime.sendSeen.set(clientId, { msgId: msg.id, at: Date.now() });
      for (const [k, v] of runtime.sendSeen) if (Date.now() - v.at > 600000) runtime.sendSeen.delete(k);
    }
    saveConversation();
    touchCurrentChat();
    broadcast();
    runTurn().catch((e) => log('runTurn crashed: ' + e.message, 'error'));
    return sendJson(res, 200, { ok: true, message: msg });
  }

  if (method === 'POST' && url.pathname === '/api/chat/stop') {
    // Stop means stop: cancel the pending auto-continue, abort the active turn
    // token, and tell the page to stop generating. Also drop the retry flag so
    // the message is not re-sent on the next account.
    cancelAutoContinue();
    if (runtime.abort) runtime.abort.aborted = true;
    runtime.retryTurn = false;
    if (runtime.phase) runtime.phase = '';
    // Mark the waiting message stopped so it is not re-sent on the next tick
    // or after an app restart. The user can send a new message to continue.
    const waiting = pendingUserMessage();
    if (waiting) { waiting.stopped = true; saveConversation(); }
    const cur = findAccount(currentId);
    if (cur) {
      getLiveTarget(cur).then(({ port, target }) => { if (port && target) claude.stopGenerating(port, target); }).catch(() => {});
    }
    broadcast();
    return sendJson(res, 200, { ok: true });
  }

  if (method === 'POST' && url.pathname === '/api/chat/restore') {
    const body = await readBody(req);
    if (runtime.generating || runtime.switching || runtime.resetting) {
      return sendJson(res, 409, { error: runtime.resetting ? 'Opening a chat — one moment…' : 'Wait for the reply to finish first.' });
    }
    const i = history.findIndex((c) => c.id === (body && body.id));
    if (i < 0) return sendJson(res, 404, { error: 'Chat not found.' });
    cancelAutoContinue();
    const selected = history[i];
    // Store whatever chat is open now (updating its own entry) without removing
    // the chat the user clicked: it stays in the list until they press New chat.
    if (conversation.messages.length) archiveChat();
    const source = history.find((c) => c.id === selected.id) || selected;
    const restored = (Array.isArray(source.messages) ? source.messages : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant' || m.role === 'system'))
      .map((m) => ({ ...m, id: newMsgId('m'), streaming: false }));
    runtime.currentChatId = selected.id;
    runtime.resetting = 'restore';
    try {
      // Fresh ids on every restore so an old conversation can never alias DOM
      // nodes / message records from the chat that was just on screen.
      conversation.messages = restored;
      runtime.synced = { accountId: null, count: 0, files: 0 };
      runtime.retryTurn = false;
      runtime.phase = '';
      saveHistory(); saveConversation();
      broadcast();
      try {
        const cur = findAccount(currentId);
        if (cur && cur.Status !== 'expired' && cur.Status !== 'login' && !runtime.loginFlow[cur.Id]) {
          const { port, target } = await getLiveTarget(cur);
          if (port && target) {
            await claude.gotoNewChat(port, target);
            runtime.synced = { accountId: cur.Id, count: 0, files: 0 };
          }
        }
      } catch { /* the next message reopens a fresh chat anyway */ }
    } finally {
      runtime.resetting = null;
      try { broadcast(); } catch { /* ignore */ }
    }
    return sendJson(res, 200, { ok: true });
  }
  if (method === 'POST' && url.pathname === '/api/chat/rename') {
    const body = await readBody(req);
    const id = body && typeof body.id === 'string' ? body.id : '';
    const title = body && typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
    if (!title) return sendJson(res, 400, { error: 'Give the chat a name first.' });
    const entry = history.find((c) => c.id === id);
    if (!entry) return sendJson(res, 404, { error: 'Chat not found.' });
    entry.title = title;
    saveHistory();
    broadcast();
    return sendJson(res, 200, { ok: true, id, title });
  }
  if (method === 'POST' && url.pathname === '/api/chat/delete') {
    const body = await readBody(req);
    const id = body && typeof body.id === 'string' ? body.id : '';
    if (runtime.generating || runtime.switching || runtime.resetting) {
      return sendJson(res, 409, { error: runtime.resetting ? 'Opening a chat — one moment…' : 'Wait for the reply to finish first.' });
    }
    const i = history.findIndex((c) => c.id === id);
    if (i < 0) return sendJson(res, 404, { error: 'Chat not found.' });
    const wasCurrent = runtime.currentChatId === id;
    history.splice(i, 1);
    saveHistory();
    if (wasCurrent) {
      // The open chat was deleted: close it and start fresh, like New chat.
      cancelAutoContinue();
      runtime.currentChatId = null;
      runtime.resetting = 'new';
      try {
        conversation.messages = [];
        runtime.synced = { accountId: null, count: 0, files: 0 };
        runtime.retryTurn = false;
        runtime.phase = '';
        saveConversation();
        sweepUploads(true);
        broadcast();
        try {
          const cur = findAccount(currentId);
          if (cur && cur.Status !== 'expired' && cur.Status !== 'login' && !runtime.loginFlow[cur.Id]) {
            const { port, target } = await getLiveTarget(cur);
            if (port && target) {
              await claude.gotoNewChat(port, target);
              runtime.synced = { accountId: cur.Id, count: 0, files: 0 };
            }
          }
        } catch { /* the next message reopens a fresh chat anyway */ }
      } finally {
        runtime.resetting = null;
        try { broadcast(); } catch { /* ignore */ }
      }
    } else {
      sweepUploads(true);
      broadcast();
    }
    return sendJson(res, 200, { ok: true, id });
  }
  if (method === 'POST' && url.pathname === '/api/chat/new') {
    if (runtime.generating || runtime.switching || runtime.resetting) {
      return sendJson(res, 409, { error: runtime.resetting ? 'Opening a chat — one moment…' : 'Wait for the current reply to finish first.' });
    }
    cancelAutoContinue();
    const hadMessages = conversation.messages.some((m) => m.role === 'user' || m.role === 'assistant');
    if (hadMessages) archiveChat();
    saveHistory();
    runtime.currentChatId = null;
    runtime.resetting = 'new';
    try {
      conversation.messages = [];
      runtime.synced = { accountId: null, count: 0, files: 0 };
      runtime.retryTurn = false;
      runtime.phase = '';
      saveConversation();
      sweepUploads(true);
      broadcast();
      try {
        const cur = findAccount(currentId);
        if (cur && cur.Status !== 'expired' && cur.Status !== 'login' && !runtime.loginFlow[cur.Id]) {
          const { port, target } = await getLiveTarget(cur);
          if (port && target) {
            await claude.gotoNewChat(port, target);
            runtime.synced = { accountId: cur.Id, count: 0, files: 0 };
          }
        }
      } catch { /* the next message reopens a fresh chat anyway */ }
    } finally {
      runtime.resetting = null;
      try { broadcast(); } catch { /* ignore */ }
    }
    return sendJson(res, 200, { ok: true });
  }

  // ---------------- downloads (saved into the configured download folder)
  if (method === 'POST' && url.pathname === '/api/download') {
    const body = await readBody(req, 25e6);
    if (!body) return sendJson(res, 400, { error: 'Bad request.' });
    const dir = downloadsDir();
    try {
      if (body.artifactId) {
        const id = String(body.artifactId);
        const ent = /^[a-f0-9]{20}$/.test(id) ? artifactHost.entries.get(id) : null;
        const src = ent ? path.join(ARTIFACTS_DIR, id, 'gate') : '';
        let st = null;
        try { st = fs.statSync(src); } catch { st = null; }
        if (!ent || !st || !st.isFile()) return sendJson(res, 404, { error: 'That file is no longer available.' });
        const nm = safeArtifactName(body.name || ent.name || 'artifact');
        fs.mkdirSync(dir, { recursive: true });
        let target = uniqueFilePath(dir, nm);
        for (let attempt = 0; ; attempt++) {
          try { fs.copyFileSync(src, target, fs.constants.COPYFILE_EXCL); break; } catch (e) {
            if (attempt >= 20 || !e || e.code !== 'EEXIST') throw e;
            target = uniqueFilePath(dir, nm);
          }
        }
        log(`Saved ${path.basename(target)} to ${dir}`);
        return sendJson(res, 200, { ok: true, path: target, name: path.basename(target), dir, size: st.size });
      }
      if (body.uploadId) {
        const id = String(body.uploadId);
        const up = /^[a-f0-9]{8,40}$/.test(id) ? uploads[id] : null;
        if (!up) return sendJson(res, 404, { error: 'That attachment is no longer available.' });
        const src = path.join(UPLOADS_DIR, up.id, up.file);
        let st = null;
        try { st = fs.statSync(src); } catch { return sendJson(res, 404, { error: 'Attachment file is missing.' }); }
        fs.mkdirSync(dir, { recursive: true });
        let target = uniqueFilePath(dir, body.name || up.name);
        for (let attempt = 0; ; attempt++) {
          try { fs.copyFileSync(src, target, fs.constants.COPYFILE_EXCL); break; } catch (e) {
            if (attempt >= 20 || !e || e.code !== 'EEXIST') throw e;
            target = uniqueFilePath(dir, body.name || up.name);
          }
        }
        log(`Saved ${path.basename(target)} to ${dir}`);
        return sendJson(res, 200, { ok: true, path: target, name: path.basename(target), dir, size: st.size });
      }
      if (typeof body.text === 'string') {
        const buf = Buffer.from(body.text, 'utf8');
        if (buf.length > 20 * 1024 * 1024) return sendJson(res, 413, { error: 'That file is too large to save from the app (20 MB max).' });
        fs.mkdirSync(dir, { recursive: true });
        const target = uniqueFilePath(dir, body.name || 'download.txt');
        fs.writeFileSync(target, buf);
        log(`Saved ${path.basename(target)} to ${dir}`);
        return sendJson(res, 200, { ok: true, path: target, name: path.basename(target), dir, size: buf.length });
      }
      if (typeof body.url === 'string' && body.url.trim()) {
        let u = null;
        try { u = new URL(body.url.trim()); } catch { return sendJson(res, 400, { error: 'That link is not valid.' }); }
        if (!/^https?:$/.test(u.protocol)) return sendJson(res, 400, { error: 'Only http and https links can be downloaded.' });
        // Never let a link fetch loopback/link-local addresses or this app's own
        // API. Redirects are followed manually so each hop is checked too.
        // (Local fixture servers are allowed only for the automated test suite.)
        const allowLocal = process.env.SWITCHER_ALLOW_LOCAL_DOWNLOAD === '1';
        const openPinned = (u, timeoutMs) => new Promise((resolve, reject) => {
          const h = String(u.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
          const isHttps = u.protocol === 'https:';
          const mod = isHttps ? require('https') : http;
          const go = (address) => {
            const opts = {
              host: address,
              port: Number(u.port || (isHttps ? 443 : 80)),
              path: (u.pathname || '/') + (u.search || ''),
              method: 'GET',
              headers: { Host: u.host, 'User-Agent': 'Mozilla/5.0 ClaudeAutoSwitcher', Accept: '*/*' },
              timeout: timeoutMs,
            };
            if (isHttps && !net.isIP(h)) opts.servername = h;
            const req = mod.request(opts, (res) => resolve(res));
            req.on('timeout', () => req.destroy(new Error('Download timed out')));
            req.on('error', reject);
            req.end();
          };
          if (net.isIP(h)) return go(h);
          // Resolve once here and connect to the checked address, so a DNS
          // rebinding between validation and connection cannot swap in 127.0.0.1.
          dns.lookup(h, { all: true }, (err, list) => {
            if (err || !list || !list.length) return reject(err || new Error('Could not resolve host'));
            go(list[0].address);
          });
        });
        const blockedIp = (ip) => {
          const h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
          if (net.isIPv4(h)) {
            const [a, b] = h.split('.').map(Number);
            return a === 0 || a === 10 || a === 127 || a >= 224 ||
              (a === 100 && b >= 64 && b <= 127) ||
              (a === 169 && b === 254) ||
              (a === 172 && b >= 16 && b <= 31) ||
              (a === 192 && b === 168) ||
              (a === 192 && b === 0) ||
              (a === 198 && (b === 18 || b === 19));
          }
          if (!net.isIPv6(h)) return false;
          // Expand any IPv6 form to 8 hextets (handles ::, leading zeroes and
          // hex IPv4-mapped forms like ::ffff:7f00:1 that URL normalisation emits).
          const [left, right] = h.split('::');
          const l = left ? left.split(':') : [];
          const r = right !== undefined ? (right ? right.split(':') : []) : null;
          let parts = r === null ? l : [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill('0'), ...r];
          if (!parts.every((p) => /^[0-9a-f]{1,4}$/.test(p))) return false;
          const g = parts.map((p) => parseInt(p, 16));
          if (g.length !== 8) return false;
          const embedded = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
          // ::ffff:0:0/96 (IPv4-mapped) and ::/96 (IPv4-compatible)
          if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 &&
              (g[5] === 0xffff || g[5] === 0)) return blockedIp(embedded);
          if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return blockedIp(embedded); // 64:ff9b::/96
          if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
          if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
          if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8
          return false;
        };
        const blocked = async (t) => {
          if (!/^https?:$/.test(t.protocol)) return true;
          const h = String(t.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
          if (!h) return true;
          if (!allowLocal) {
            if (h === 'localhost' || h.endsWith('.localhost')) return true;
            if (blockedIp(h)) return true;
            // Hostnames that resolve to private/loopback ranges are blocked too
            // (e.g. 127.0.0.1.nip.io), not just literal IP addresses.
            if (!net.isIP(h)) {
              try {
                const list = await dns.promises.lookup(h, { all: true });
                if (!list.length || list.some((x) => blockedIp(x.address))) return true;
              } catch { return true; }
            }
          }
          const p = Number(t.port || (t.protocol === 'https:' ? 443 : 80));
          return p === APP_PORT && !allowLocal;
        };
        let current = u;
        let r = null;
        for (let hop = 0; hop < 6; hop++) {
          if (await blocked(current)) return sendJson(res, 400, { error: 'That link points to a local or private address and cannot be downloaded.' });
          try {
            r = await openPinned(current, 600000);
          } catch (e) {
            return sendJson(res, 502, { error: 'Could not fetch that link: ' + (e && e.message ? e.message : e) });
          }
          if ([301, 302, 303, 307, 308].includes(r.statusCode)) {
            const loc = r.headers.location;
            r.destroy();
            if (!loc) return sendJson(res, 502, { error: 'The link redirected without a destination.' });
            try { current = new URL(loc, current); } catch { return sendJson(res, 502, { error: 'The link redirected to an invalid address.' }); }
            continue;
          }
          break;
        }
        if (!r || [301, 302, 303, 307, 308].includes(r.statusCode)) { try { if (r) r.destroy(); } catch { /* ignore */ } return sendJson(res, 502, { error: 'Too many redirects.' }); }
        if (!(r.statusCode >= 200 && r.statusCode < 300)) {
          const code = r.statusCode;
          try { r.destroy(); } catch { /* ignore */ }
          return sendJson(res, 502, { error: 'The link returned HTTP ' + code + '.' });
        }
        const len = Number(r.headers['content-length']);
        if (Number.isFinite(len) && len > MAX_UPLOAD_BYTES) {
          try { r.destroy(); } catch { /* ignore */ }
          return sendJson(res, 413, { error: 'That file is too large (500 MB max).' });
        }
        let name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) {
          const cd = r.headers['content-disposition'] || '';
          const m = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(cd);
          if (m) { try { name = decodeURIComponent(m[1].replace(/"/g, '')); } catch { name = m[1].replace(/"/g, ''); } }
        }
        if (!name) { try { name = decodeURIComponent(path.posix.basename(u.pathname)) || 'download'; } catch { name = 'download'; } }
        if (!extOf(name)) { const ext = extFromMime(r.headers['content-type']); if (ext) name += '.' + ext; }
        fs.mkdirSync(dir, { recursive: true });
        let target = uniqueFilePath(dir, name);
        // Stream straight to disk (.part then rename) so even large videos never
        // sit in memory and a failed/stopped download never leaves a half file
        // posing as a finished download. The .part name is per-request so two
        // simultaneous downloads of the same file can't corrupt each other.
        const part = target + '.' + crypto.randomBytes(4).toString('hex') + '.part';
        let size = 0;
        let fd = null;
        try {
          fd = fs.openSync(part, 'wx');
          if (r) {
            for await (const chunk of r) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              size += buf.length;
              if (size > MAX_UPLOAD_BYTES) {
                const err = new Error('That file is too large (500 MB max).');
                err.httpStatus = 413;
                throw err;
              }
              fs.writeSync(fd, buf);
            }
          }
          fs.closeSync(fd); fd = null;
          // Another download may have claimed the same target meanwhile.
          if (fs.existsSync(target)) target = uniqueFilePath(dir, name);
          fs.renameSync(part, target);
        } catch (e) {
          if (fd != null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
          try { fs.rmSync(part, { force: true }); } catch { /* ignore */ }
          if (e && e.httpStatus) return sendJson(res, e.httpStatus, { error: e.message });
          return sendJson(res, 502, { error: 'Download failed: ' + (e && e.message ? e.message : e) });
        }
        log(`Saved ${path.basename(target)} to ${dir}`);
        return sendJson(res, 200, { ok: true, path: target, name: path.basename(target), dir, size });
      }
      return sendJson(res, 400, { error: 'Nothing to download.' });
    } catch (e) {
      log('Download failed: ' + e.message, 'error');
      return sendJson(res, 500, { error: 'Could not save the download: ' + e.message });
    }
  }

  if (method === 'POST' && url.pathname === '/api/download/open') {
    const dir = downloadsDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return sendJson(res, 500, { error: 'Could not open the download folder: ' + e.message }); }
    try {
      const args = process.platform === 'win32' ? [dir] : [dir];
      const bin = process.platform === 'win32' ? 'explorer' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
      const p = spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => {});
      p.unref();
      return sendJson(res, 200, { ok: true, dir });
    } catch (e) {
      return sendJson(res, 500, { error: 'Could not open the download folder: ' + e.message });
    }
  }

  if (method === 'POST' && url.pathname === '/api/data/open') {
    const dir = store.DATA_DIR;
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return sendJson(res, 500, { error: 'Could not open the data folder: ' + e.message }); }
    if (NO_SHELL) return sendJson(res, 200, { ok: true, dir });
    try {
      const bin = process.platform === 'win32' ? 'explorer' : (process.platform === 'darwin' ? 'open' : 'xdg-open');
      const p = spawn(bin, [dir], { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => {});
      p.unref();
      return sendJson(res, 200, { ok: true, dir });
    } catch (e) {
      return sendJson(res, 500, { error: 'Could not open the data folder: ' + e.message });
    }
  }

  // ---------------- desktop wallpaper (Glass theme)
  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/api/wallpaper') {
    try { refreshWallpaperIfChanged(); } catch { /* ignore */ }
    let st = null;
    try { st = fs.statSync(WALLPAPER_FILE); } catch { /* try a fresh copy */ }
    if ((!st || !st.size) && syncWallpaper()) {
      try { st = fs.statSync(WALLPAPER_FILE); } catch { st = null; }
    }
    if (!st || !st.isFile() || !st.size) return sendJson(res, 404, { error: 'No wallpaper yet.' });
    res.writeHead(200, {
      'Content-Type': wallpaperMime(),
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    if (method === 'HEAD') return res.end();
    const stream = fs.createReadStream(WALLPAPER_FILE);
    stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
    res.on('close', () => { try { stream.destroy(); } catch { /* ignore */ } });
    return stream.pipe(res);
  }

  // ---------------- background / theme image
  if (url.pathname === '/api/theme/image') {
    if (method === 'GET' || method === 'HEAD') return serveThemeImage(req, res);
    if (method === 'POST') return receiveThemeImage(req, res, url);
    if (method === 'DELETE') {
      const old = settings.themeImage;
      settings.themeImage = '';
      settings.themeImageName = '';
      settings.themeImageMime = '';
      if (settings.themePreset === 'image') settings.themePreset = 'white';
      saveSettings();
      if (old) deleteThemeImageFile(old);
      log('Background image removed.');
      broadcast();
      return sendJson(res, 200, { ok: true, settings: publicSettings() });
    }
    return sendJson(res, 405, { error: 'Method not allowed' });
  }

  // ---------------- connectors (MCP) + slash-command plugins
  if (url.pathname === '/api/connectors' || url.pathname.startsWith('/api/connectors/') || url.pathname === '/api/plugins' || url.pathname.startsWith('/api/plugins/') || url.pathname === '/api/marketplaces' || url.pathname.startsWith('/api/marketplaces/') || url.pathname.startsWith('/api/workflows/')) {
    const sendFail = (e) => {
      const status = e && e.expose ? (e.status || 400) : 500;
      if (status >= 500) log('Connector/plugin request failed: ' + (e && e.message ? e.message : e), 'error');
      return sendJson(res, status, { error: e && e.message ? e.message : 'Request failed.' });
    };
    try {
      if (method === 'GET' && url.pathname === '/api/connectors') {
        return sendJson(res, 200, { ok: true, connectors: connectors.publicConnectors(), plugins: connectors.publicPlugins(), marketplaces: connectors.publicMarketplaces(), popularPlugins: connectors.listPopularPlugins(), workflows: connectors.listWorkflows() });
      }
      if (method === 'POST' && url.pathname === '/api/connectors') {
        const body = await readBody(req);
        if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
        let conn = connectors.addConnector(body);
        log(`Connector added: ${conn.name} (${conn.url}).`);
        if (conn.enabled && body.tryConnect !== false) conn = await connectors.refreshConnector(conn.id);
        return sendJson(res, 200, { ok: true, connector: conn });
      }
      const cm = /^\/api\/connectors\/(c_[a-f0-9]{10})(?:\/(refresh))?$/.exec(url.pathname);
      if (cm) {
        const id = cm[1];
        if (cm[2] === 'refresh' && method === 'POST') {
          const conn = await connectors.refreshConnector(id);
          return sendJson(res, 200, { ok: true, connector: conn });
        }
        if (method === 'POST' || method === 'PATCH') {
          const body = await readBody(req);
          if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
          let conn = connectors.updateConnector(id, body);
          log(`Connector updated: ${conn.name}.`);
          if (body.refresh === true && conn.enabled) conn = await connectors.refreshConnector(id);
          return sendJson(res, 200, { ok: true, connector: conn });
        }
        if (method === 'DELETE') {
          const out = connectors.deleteConnector(id);
          log('Connector removed.');
          return sendJson(res, 200, out);
        }
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      if (method === 'POST' && url.pathname === '/api/plugins/import') {
        const body = await readBody(req, 256 * 1024);
        if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
        const plugin = connectors.importPluginMarkdown(body);
        log(`Plugin imported from markdown: /${plugin.command}.`);
        return sendJson(res, 200, { ok: true, plugin });
      }
      if (method === 'POST' && url.pathname === '/api/plugins') {
        const body = await readBody(req);
        if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
        const plugin = connectors.addPlugin(body);
        log(`Plugin added: /${plugin.command}.`);
        return sendJson(res, 200, { ok: true, plugin });
      }
      if (method === 'GET' && url.pathname === '/api/marketplaces') {
        return sendJson(res, 200, { ok: true, marketplaces: connectors.publicMarketplaces() });
      }
      if (method === 'POST' && url.pathname === '/api/marketplaces') {
        const body = await readBody(req);
        if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
        const marketplace = await connectors.addMarketplace(body);
        log(`Marketplace added: ${marketplace.name} (${marketplace.pluginCount} plugin${marketplace.pluginCount === 1 ? '' : 's'}).`);
        broadcast();
        return sendJson(res, 200, { ok: true, marketplace });
      }
      const mm = /^\/api\/marketplaces\/(m_[a-f0-9]{10})(?:\/(refresh|install))?$/.exec(url.pathname);
      if (mm) {
        const id = mm[1];
        if (mm[2] === 'refresh' && method === 'POST') {
          const marketplace = await connectors.refreshMarketplace(id);
          log(`Marketplace refreshed: ${marketplace.name}.`);
          broadcast();
          return sendJson(res, 200, { ok: true, marketplace });
        }
        if (mm[2] === 'install' && method === 'POST') {
          const body = await readBody(req);
          if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
          const out = await connectors.installMarketplacePlugin(id, body.plugin);
          log(`Marketplace plugin installed: ${out.plugin} (${out.added} command${out.added === 1 ? '' : 's'}).`);
          broadcast();
          return sendJson(res, 200, { ok: true, ...out, plugins: connectors.publicPlugins() });
        }
        if (!mm[2] && method === 'DELETE') {
          const out = connectors.deleteMarketplace(id);
          log('Marketplace removed.');
          broadcast();
          return sendJson(res, 200, out);
        }
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      if (method === 'GET' && url.pathname === '/api/plugins/catalog') {
        return sendJson(res, 200, { ok: true, popularPlugins: connectors.listPopularPlugins() });
      }
      if (method === 'GET' && url.pathname === '/api/plugins/search') {
        const out = await connectors.searchDirectory(url.searchParams.get('q') || '');
        return sendJson(res, 200, out);
      }
      if (method === 'POST' && url.pathname === '/api/plugins/search/connectors/install') {
        const body = await readBody(req);
        if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
        const out = connectors.installCatalogConnector(body);
        if (!out.alreadyInstalled) {
          log(`Directory connector added: ${out.connector.name}.`);
          let conn = out.connector;
          if (conn.enabled) {
            try { conn = await connectors.refreshConnector(conn.id); } catch { /* stays listed, can refresh manually */ }
          }
          broadcast();
          return sendJson(res, 200, { ...out, ok: true, connector: conn, connectors: connectors.publicConnectors() });
        }
        return sendJson(res, 200, { ...out, connectors: connectors.publicConnectors() });
      }
      if (method === 'POST' && url.pathname === '/api/plugins/search/plugins/install') {
        const body = await readBody(req);
        if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
        const out = await connectors.installCatalogPlugin(body);
        log(`Directory plugin installed: ${out.installed && out.installed.length ? out.installed.map((p) => '/' + p.command).join(' ') : out.plugin}.`);
        broadcast();
        return sendJson(res, 200, { ok: true, ...out, plugins: connectors.publicPlugins(), marketplaces: connectors.publicMarketplaces() });
      }
      const ctm = /^\/api\/plugins\/catalog\/(pp-[a-z0-9-]{1,40})\/install$/.exec(url.pathname);
      if (ctm && method === 'POST') {
        const out = connectors.installPopularPlugin(ctm[1]);
        log(out.alreadyInstalled ? `Catalog plugin already installed: /${out.commands[0]}.` : `Catalog plugin installed: /${out.commands[0]}.`);
        if (out.added) broadcast();
        return sendJson(res, 200, { ok: true, ...out, popularPlugins: connectors.listPopularPlugins(), plugins: connectors.publicPlugins() });
      }
      const wm = /^\/api\/workflows\/(wf-[a-z0-9-]{1,40})\/install$/.exec(url.pathname);
      if (wm && method === 'POST') {
        const body = await readBody(req);
        if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
        const out = connectors.installWorkflow(wm[1], body);
        log(`Workflow commands added: ${out.added}.`);
        broadcast();
        return sendJson(res, 200, { ok: true, ...out, workflows: connectors.listWorkflows(), plugins: connectors.publicPlugins() });
      }
      const pm = /^\/api\/plugins\/(p_[a-f0-9]{10})$/.exec(url.pathname);
      if (pm) {
        const id = pm[1];
        if (method === 'POST' || method === 'PATCH') {
          const body = await readBody(req);
          if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
          const plugin = connectors.updatePlugin(id, body);
          log(`Plugin updated: /${plugin.command}.`);
          return sendJson(res, 200, { ok: true, plugin });
        }
        if (method === 'DELETE') {
          const out = connectors.deletePlugin(id);
          log('Plugin removed.');
          return sendJson(res, 200, out);
        }
        return sendJson(res, 405, { error: 'Method not allowed' });
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (e) {
      return sendFail(e);
    }
  }

  if (method === 'POST' && url.pathname === '/api/settings/export') {
    try {
      const dir = downloadsDir();
      fs.mkdirSync(dir, { recursive: true });
      const clean = { ...settings };
      delete clean.currentId;
      delete clean.themeBgUrl;
      delete clean.wallpaperUrl;
      delete clean.downloadDirResolved;
      const doc = {
        app: APP_NAME,
        kind: 'settings-export',
        version: APP_VERSION_NAME,
        exportedAt: new Date().toISOString(),
        settings: clean,
      };
      const target = uniqueFilePath(dir, 'claude-switcher-settings.json');
      fs.writeFileSync(target, JSON.stringify(doc, null, 2), 'utf8');
      log(`Exported settings to ${target}`);
      return sendJson(res, 200, { ok: true, path: target, name: path.basename(target), dir });
    } catch (e) {
      return sendJson(res, 500, { error: 'Could not export settings: ' + e.message });
    }
  }

  if (method === 'POST' && url.pathname === '/api/settings/import') {
    const body = await readBody(req);
    if (!body || body.kind !== 'settings-export' || !body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
      return sendJson(res, 400, { error: 'That file is not a Claude Switcher settings export.' });
    }
    const incoming = { ...body.settings };
    delete incoming.currentId;
    settings = store.normalizeSettings({ ...settings, ...incoming, currentId: settings.currentId });
    if (settings.themePreset === 'glass') { try { syncWallpaper(); } catch { /* ignore */ } }
    if (incoming.autoContinue === false) cancelAutoContinue();
    saveSettings();
    log('Settings imported.');
    broadcast();
    return sendJson(res, 200, { ok: true, settings: publicSettings() });
  }

  // ---------------- settings
  if (method === 'POST' && url.pathname === '/api/settings') {
    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { error: 'Bad JSON' });
    const merged = { ...settings, ...body, currentId: settings.currentId };
    settings = store.normalizeSettings(merged);
    if (settings.themePreset === 'glass') { try { syncWallpaper(); } catch { /* ignore */ } }
    if (body.autoContinue === false) cancelAutoContinue();
    saveSettings();
    syncPresence();
    log('Settings saved.');
    broadcast();
    return sendJson(res, 200, { ok: true, settings: publicSettings() });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { req.resume(); res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Bad request'); return; }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(UI_HTML());
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(200, {
        'Content-Type': 'image/x-icon', 'Content-Length': FAVICON_ICO.length,
        'Cache-Control': 'public, max-age=3600',
      });
      return res.end(FAVICON_ICO);
    }
    if (req.method === 'GET' && url.pathname === '/ui-icons.css') {
      res.writeHead(200, {
        'Content-Type': 'text/css; charset=utf-8', 'Content-Length': Buffer.byteLength(ICON_CSS),
        'Cache-Control': 'no-store',
      });
      return res.end(ICON_CSS);
    }
    if (req.method === 'GET' && (url.pathname === '/local' || url.pathname === '/localhost')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'",
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(LOCAL_HTML());
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (e) {
    try { sendJson(res, 500, { error: e.message }); } catch { /* ignore */ }
  }
});

// Long-lived local connections (SSE + slow downloads) must not be cut off by
// Node's default 5s keep-alive race while the app window sat idle.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 300000;
server.timeout = 0;

// ------------------------------------------------------------------ boot

async function bootstrap() {
  if (!cdp.findBrowser()) log('Chrome/Edge was not found — install Google Chrome first.', 'error');
  log(`Claude Switcher started. Data: ${store.DATA_DIR}`);
  if (accounts.length) log(`Loaded ${accounts.length} account(s); ${conversation.messages.length} chat message(s).`);

  const now = Date.now();
  for (const a of accounts) {
    if (a.Status === 'login' && !runtime.loginFlow[a.Id]) {
      // an unfinished sign-in from a previous run
      a.Status = 'unknown';
    }
    if (a.Status === 'limited' && a.LimitedUntil && new Date(a.LimitedUntil).getTime() <= now) {
      a.Status = 'unknown'; a.LimitedUntil = null; a.LastLimitDetail = '';
    } else if (a.Status === 'limited' && (!a.LimitedUntil || isNaN(new Date(a.LimitedUntil).getTime()))) {
      // No usable reset time (old/corrupt record): do not block the account forever.
      a.Status = 'unknown'; a.LimitedUntil = null; a.LastLimitDetail = '';
    }
  }
  if (accountsLoadFailed) {
    log('accounts.json could not be read — a backup copy was kept beside it. Add your accounts again below.', 'error');
  } else {
    saveAccounts();
  }
  // A message left unanswered before the last shutdown goes out again once an account is usable.
  if (pendingUserMessage()) runtime.retryTurn = true;
  sweepUploads(true);
  if (settings.themePreset === 'glass') { try { syncWallpaper(); } catch { /* ignore */ } }

  // Bring the active account's background page up so it can be watched.
  const cur = findAccount(currentId);
  const curLimited = cur && isLimitedNow(cur);
  if (cur && !curLimited && !runtime.loginFlow[cur.Id] && cur.Status !== 'expired' && cur.Status !== 'login' && cdp.findBrowser()) {
    try {
      const page = await ensureChatPage(cur);
      if (!page.ok) log(`Could not start ${cur.Name}'s background page: ${page.reason}`, 'warn');
      else log(`Watching ${cur.Name}.`);
    } catch (e) {
      log(`Could not start ${cur.Name}'s background page: ${e.message}`, 'warn');
    }
  }

  loop();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Show a blocking Windows message box (helps when the GUI exe would otherwise fail silently). */
function showMessage(text, title = 'Claude Switcher') {
  if (NO_SHELL) { try { console.error(text); } catch { /* ignore */ } return; }
  try {
    const q = (s) => String(s).replace(/'/g, "''");
    spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command',
      `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${q(text)}', '${q(title)}') | Out-Null`,
    ], { windowsHide: true, timeout: 120000 });
  } catch { /* ignore */ }
}

async function main() {
  // One-shot terminal runs (--help, --version, --snapshot, and a piped --demo
  // that only prints a frame) must never boot the server: answer and exit.
  const tuiArgs = process.argv.slice(2);
  const tuiConsole = process.env.CAS_TUI === '1' || (!!process.stdout.isTTY && !!process.stdin.isTTY && typeof process.stdout.columns === 'number');
  const oneShotTui = TUI_MODE && tuiArgs.some((a) => a === '--help' || a === '-h' || a === '--version' || a === '-V' || a === '--snapshot');
  if (oneShotTui) {
    const code = startTui();
    process.exit(typeof code === 'number' ? code : 0);
  }
  // `--demo` is fully offline: print the piped frame / plain transcript or run
  // the interactive demo without ever booting the local server.
  if (TUI_MODE && tuiArgs.includes('--demo')) {
    const app = startTui();
    if (app && typeof app.start === 'function') return;
    if (!tuiArgs.includes('--plain')) process.exit(typeof app === 'number' ? app : 0);
    return;
  }
  // Already running? Just bring the app window back.
  try {
    const r = await fetch(`http://127.0.0.1:${APP_PORT}/api/ping`, { signal: AbortSignal.timeout(1000) });
    const j = await r.json();
    if (j && j.app === APP_NAME) {
      // Same build, or a newer one already running: just open its window.
      // Only an OLDER build may be closed for takeover. (A stale copy in
      // Downloads must never be able to downgrade the running app.)
      const remoteName = String(j.versionName || '');
      const remoteNum = Number(j.v) || 0;
      const sameOrNewer = remoteName ? compareVersions(remoteName, APP_VERSION_NAME) >= 0 : remoteNum >= APP_VERSION;
      if (sameOrNewer) {
        if (TUI_MODE) startTui();
        else if (!SERVE_ONLY) {
          try { await fetch(`http://127.0.0.1:${APP_PORT}/api/shell/open`, { method: 'POST', signal: AbortSignal.timeout(5000) }); } catch { /* ignore */ }
        }
        return;
      }
      // An OLDER build of this app (old dashboard, no app window) is holding the port.
      // Close it so this build can take over, then continue starting.
      if (j.pid && j.pid !== process.pid) {
        try { process.kill(j.pid); } catch { /* try taskkill below */ }
        await sleep(500);
        try {
          const still = await fetch(`http://127.0.0.1:${APP_PORT}/api/ping`, { signal: AbortSignal.timeout(800) });
          if (still.ok) spawnSync('taskkill', ['/PID', String(j.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
        } catch { /* already gone */ }
        for (let i = 0; i < 16; i++) {
          try { await fetch(`http://127.0.0.1:${APP_PORT}/api/ping`, { signal: AbortSignal.timeout(300) }); } catch { break; }
          await sleep(250);
        }
      }
    }
  } catch { /* not running */ }

  server.on('error', (e) => {
    if (!TUI_MODE && !SERVE_ONLY) { try { console.error('Server error:', e.message); } catch { /* no console in GUI exe */ } }
    if (e && e.code === 'EADDRINUSE') {
      showMessage(`Port ${APP_PORT} is already in use by another program.\nClose whatever is using it, or set the SWITCHER_PORT environment variable, then start Claude Switcher again.`, 'Claude Switcher');
    } else {
      showMessage(`Claude Switcher could not start its local server:\n${e && e.message ? e.message : e}`, 'Claude Switcher');
    }
    process.exit(1);
  });
  server.listen(APP_PORT, '127.0.0.1', () => {
    if (!NO_SHELL) openShell();
    // Headless test/probe servers (--no-shell) do not announce themselves;
    // the real window and interactive TUI do.
    if ((!NO_SHELL || TUI_MODE) && !process.env.SWITCHER_PRESENCE_DISABLED) startPresence();
    // Paint the terminal interface as soon as the port is live; the account
    // checks in bootstrap() finish in the background and stream in over SSE.
    if (TUI_MODE) startTui();
    bootstrap().catch((e) => log('Startup check failed: ' + (e && e.message ? e.message : e), 'error'));
  });
}

/** Hand the console over to the bundled terminal interface (src/tui.js). */
function startTui() {
  try {
    const tui = require('./tui');
    const argv = process.argv.slice(1).filter((a) => a !== '--tui' && a !== '--tui-server' && !/\.(exe|js|cjs)$/i.test(a));
    return tui.main(argv);
  } catch (e) {
    try { console.error('cas: ' + (e && e.stack ? e.stack : e)); } catch { /* ignore */ }
    process.exit(1);
    return 1;
  }
}

main();

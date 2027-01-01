'use strict';
// Persistence. Reuses the original Claude Switcher data folder so existing
// accounts + signed-in browser profiles carry over untouched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.SWITCHER_DATA_DIR || path.join(process.env.LOCALAPPDATA || process.env.HOME || '.', 'ClaudeSwitcher');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'switcher-config.json');
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
const THEMES_DIR = path.join(DATA_DIR, 'themes');
// "white" is the clean light default; claude is the warm charcoal + terracotta
// look; paper/slate/moss/rose are flat alternatives; hall..vhs are the legacy
// liminal rooms kept for anyone who picked one; color = custom colour; image =
// own background.
const THEME_PRESETS = ['white', 'glass', 'claude', 'paper', 'slate', 'moss', 'rose', 'hall', 'pool', 'carpet', 'parking', 'overcast', 'backrooms', 'deadmall', 'motel', 'vhs', 'color', 'image'];
// Mirror the option lists in ui.html (#modelSelect / #effortSelect); these are
// the model names Claude's own picker shows, so applyPreferences can match them.
const MODEL_CHOICES = [
  'default',
  'Sonnet 5.6', 'Fable 5.2', 'Opus 5.6', 'Haiku 5.5',
  'Fable 5.1', 'Fable 5', 'Opus 5.5', 'Opus 5', 'Opus 4.8', 'Opus 4.7',
  'Opus 4.6', 'Opus 4.3', 'Opus 3', 'Sonnet 5.5', 'Sonnet 5',
];
const EFFORT_CHOICES = ['default', 'Low', 'Medium', 'High', 'Extra', 'Max'];
const DEFAULT_THEME_COLOR = '#ffffff';
const THEME_VERSION = 5;
// Accent colours that belonged to the old room presets (or the old Claude
// default). If one of these is sitting in an explicit themeAccent it was an
// inherited preset colour, not a deliberate pick, so migration clears it and
// lets the accent follow the background again.
const LEGACY_ACCENTS = new Set([
  '#d97757', '#e3c58f', '#94b3d6', '#9cc09b', '#d99aa8', '#8fb3a8', '#82b6c9',
  '#cdb385', '#e0a05a', '#a7bccb', '#d6c97a', '#b3a4d6', '#e58f9d', '#c59bf0',
]);
function defaultDownloadDir() {
  return path.join(os.homedir() || process.env.USERPROFILE || '.', 'Downloads');
}
const THEME_IMAGE_RE = /^[a-f0-9]{8,40}\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const THEME_IMAGE_MIMES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' };
const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

function asBool(v, dflt) {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(t)) return true;
    if (['false', '0', 'no', 'off'].includes(t)) return false;
  }
  return dflt;
}

function cleanText(v, fallback, max) {
  if (typeof v !== 'string') return fallback;
  const t = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  if (!t.trim()) return fallback;
  return t.length > max ? t.slice(0, max) : t;
}

const DEFAULT_HANDOFF = [
  '[Continuation handoff]',
  'The previous account hit its usage limit, so this conversation is continuing here on a fresh chat. Treat the transcript below as the full conversation so far and continue seamlessly in the same role. Do not mention or summarize this handoff unless asked.',
  '',
  '<transcript>',
  '{{transcript}}',
  '</transcript>',
].join('\n');

const DEFAULT_REQUEST_PENDING = "The user's pending request:\n<request>\n{{request}}\n</request>\n\nContinue by answering that request now.";
const DEFAULT_REQUEST_NONE = 'There is no pending request yet. Reply with a one-line "Ready to continue." so the session is primed.';

const DEFAULT_SETTINGS = {
  autoSwitch: true,
  autoContinue: true,     // after switching accounts, prime a new chat with the conversation
  checkIntervalMs: 2500,
  cooldownMinutes: 300, // fallback when the reset time can't be parsed
  handoffChars: 30000,
  handoffSaveFile: true,  // save a copy of every handoff prompt to the download folder
  handoffPrompt: DEFAULT_HANDOFF,
  requestPendingPrompt: DEFAULT_REQUEST_PENDING,
  requestNonePrompt: DEFAULT_REQUEST_NONE,
  switchOnExpired: true,
  doneSound: 'voice',
  uiSounds: true,         // subtle synthesized click/toggle sounds
  notifyDesktop: true,    // Windows notification when a reply is done or an account runs out
  animLevel: 'full',      // full | subtle | off — visual animation intensity
  updateCheck: true,      // quietly look for a newer GitHub release
  presenceShare: true,    // send a 60s heartbeat so the owner can see active installs
  presenceName: '',       // optional display name shown on the owner's usage dashboard
  chatsCollapsed: false,
  chatSortDesc: true,
  downloadDir: '',        // empty = the user's Downloads folder
  themeVersion: THEME_VERSION,
  themePreset: 'white',
  themeColor: DEFAULT_THEME_COLOR,
  themeImage: '',
  themeImageName: '',
  themeImageMime: '',
  themeAccent: 'auto',
  themeDim: 0,
  themeBlur: 0,
};

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(PROFILES_DIR, { recursive: true });
  fs.mkdirSync(THEMES_DIR, { recursive: true });
}

function readJson(file, fallback) {
  let txt;
  try {
    txt = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return fallback;
  }
  try {
    return JSON.parse(txt);
  } catch {
    // Keep the damaged file beside the original so a later save of defaults
    // never wipes whatever was still readable in it.
    try { fs.copyFileSync(file, file + '.corrupt-' + Date.now()); } catch { /* ignore */ }
    return fallback;
  }
}

const TRANSIENT_FS = /^E(PERM|BUSY|ACCES|EXIST)$/i;
const sleepSync = (ms) => { const until = Date.now() + ms; while (Date.now() < until) { /* synchronous callers */ } };

function writeJsonAtomic(file, data, compact) {
  ensureDirs();
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  fs.writeFileSync(tmp, compact ? JSON.stringify(data) : JSON.stringify(data, null, 2), 'utf8');
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      lastErr = e;
      if (!TRANSIENT_FS.test(e.code || '')) break;
      sleepSync(40 * (i + 1));
    }
  }
  // Windows can keep the destination locked past the retry window (indexer,
  // antivirus). Swap the old file aside, put the new one in place, and restore
  // the old one if the swap fails — never leave the destination half-written.
  if (TRANSIENT_FS.test((lastErr && lastErr.code) || '')) {
    const bak = file + '.' + process.pid + '.bak';
    let moved = false;
    try {
      try { fs.renameSync(file, bak); moved = true; } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
      fs.renameSync(tmp, file);
      if (moved) { try { fs.unlinkSync(bak); } catch { /* ignore */ } }
      return;
    } catch (e) {
      lastErr = e;
      if (moved) { try { fs.renameSync(bak, file); } catch { /* ignore */ } }
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw lastErr;
}

function normalizeAccount(raw) {
  const a = raw || {};
  const now = new Date().toISOString();
  return {
    Id: (typeof a.Id === 'string' && ACCOUNT_ID_RE.test(a.Id)) ? a.Id : crypto.randomBytes(16).toString('hex'),
    Name: a.Name || 'Account',
    Email: a.Email || '',
    Type: a.Type === 'google' ? 'google' : 'claude',
    CreatedAt: a.CreatedAt || now,
    LastUsedAt: a.LastUsedAt || null,
    Status: ['ready', 'limited', 'expired', 'login', 'unknown'].includes(a.Status) ? a.Status : 'unknown',
    LimitedUntil: a.LimitedUntil || null,
    LastLimitDetail: a.LastLimitDetail || '',
    Port: Number.isInteger(a.Port) && a.Port >= 1 && a.Port <= 65535 ? a.Port : null,
  };
}

function loadAccounts() {
  let txt = '';
  try { txt = fs.readFileSync(ACCOUNTS_FILE, 'utf8').replace(/^\uFEFF/, ''); }
  catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  let raw;
  try { raw = JSON.parse(txt); }
  catch {
    // Keep the damaged file beside the original instead of overwriting the
    // account list with an empty one on the next save.
    try { fs.copyFileSync(ACCOUNTS_FILE, ACCOUNTS_FILE + '.corrupt-' + Date.now()); } catch { /* ignore */ }
    throw new Error('accounts.json is not valid JSON; a backup was kept beside it.');
  }
  if (!Array.isArray(raw)) {
    // Valid JSON but not an account list: keep a copy and refuse to treat it
    // as "no accounts", which would let the next save overwrite it.
    try { fs.copyFileSync(ACCOUNTS_FILE, ACCOUNTS_FILE + '.corrupt-' + Date.now()); } catch { /* ignore */ }
    throw new Error('accounts.json does not contain an account list; a backup was kept beside it.');
  }
  // Preserve unknown per-account fields (forward compatibility) while
  // normalising the ones this version reads.
  const seen = new Set();
  const list = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const a = { ...entry, ...normalizeAccount(entry) };
    // Duplicate Ids would share one browser profile; keep the first, mint a new
    // Id for later duplicates so both accounts stay independently usable.
    while (seen.has(a.Id.toLowerCase())) a.Id = crypto.randomBytes(16).toString('hex');
    seen.add(a.Id.toLowerCase());
    list.push(a);
  }
  return list;
}

function saveAccounts(accounts) {
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
}

function normalizeSettings(raw) {
  const base = readJson(SETTINGS_FILE, {});
  const baseObj = base && typeof base === 'object' && !Array.isArray(base) ? base : {};
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const s = { ...DEFAULT_SETTINGS, ...baseObj, ...rawObj };
  // One-time migrations. Version 4 made the clean white theme the default and
  // moved anyone still on the old built-in Claude/sunset default over to it.
  // Version 5 goes further: legacy room presets (deadmall, overcast, hall,
  // pool, ...), the Claude/sunset default and explicit accents that were just
  // inherited preset colours are all reset to the clean white default with a
  // neutral automatic accent, so nothing stays stuck on the old sunset orange.
  // Accents the user really chose (anything outside the old preset palette)
  // and custom background images stay as they are.
  // Only migrate an existing settings file. A fresh install has no stored
  // version yet and must never have the user's first picked accent reset.
  const storedVersion = base && typeof base === 'object' && base.themeVersion !== undefined
    ? Number(base.themeVersion) || 0
    : 0;
  if (storedVersion < THEME_VERSION) {
    const legacyRooms = ['hall', 'pool', 'carpet', 'parking', 'overcast', 'backrooms', 'deadmall', 'motel', 'vhs'];
    const accentKey = String(s.themeAccent || '').toLowerCase();
    const accentWasPresetDefault = LEGACY_ACCENTS.has(accentKey);
    if (storedVersion < 3) {
      if (legacyRooms.includes(s.themePreset)) {
        s.themePreset = 'claude';
        if (s.themeColor === '#0c1211') s.themeColor = '#262624';
        if (s.themeDim === 30) s.themeDim = 0;
        if (s.themeAccent === undefined || s.themeAccent === null) s.themeAccent = 'auto';
      } else if (s.themeColor === '#0c1211' && storedVersion === 0 && s.themePreset !== 'color') {
        s.themeColor = '#262624';
      }
    }
    if (storedVersion < 4) {
      if (s.themePreset === 'claude') {
        s.themePreset = 'white';
        if (s.themeColor === '#262624') s.themeColor = DEFAULT_THEME_COLOR;
        if (String(s.themeAccent || '').toLowerCase() === '#d97757') s.themeAccent = 'auto';
      }
    }
    if (storedVersion < 5) {
      const oldLook = legacyRooms.includes(s.themePreset) || ['claude', 'paper', 'slate', 'moss', 'rose'].includes(s.themePreset);
      if (oldLook && s.themePreset !== 'image') {
        // Someone still sitting on an old preset look (or the old dark Claude
        // room) starts fresh on the clean white default. Explicit custom
        // backgrounds ('color' / 'image') are left untouched; a custom colour
        // they picked earlier is remembered as their custom swatch.
        const colorKey = String(s.themeColor || '').toLowerCase();
        const presetColors = ['#262624', '#0c1211', '#f6f5f2', '#2b2823', '#1f252d', '#1f2a22', '#2b2126'];
        const keptCustom = /^#[0-9a-f]{6}$/i.test(colorKey) && !presetColors.includes(colorKey) ? colorKey : '';
        s.themePreset = DEFAULT_SETTINGS.themePreset;
        s.themeColor = keptCustom || DEFAULT_THEME_COLOR;
        s.themeDim = 0;
        s.themeBlur = 0;
        s.themeImage = '';
        s.themeImageName = '';
        s.themeImageMime = '';
      }
      if (accentWasPresetDefault) s.themeAccent = 'auto';
      if (s.themePreset === 'white' || s.themePreset === 'color') {
        if (s.themeDim === 30) s.themeDim = 0;
      }
      if (s.themePreset === 'white' && String(s.themeColor || '').toLowerCase() === '#f6f5f2') s.themeColor = DEFAULT_THEME_COLOR;
    }
  }
  s.chatsCollapsed = asBool(s.chatsCollapsed, false);
  s.chatSortDesc = asBool(s.chatSortDesc, true);
  s.autoContinue = asBool(s.autoContinue, true);
  s.handoffSaveFile = asBool(s.handoffSaveFile, true);
  s.uiSounds = asBool(s.uiSounds, true);
  s.notifyDesktop = asBool(s.notifyDesktop, true);
  s.animLevel = ['full', 'subtle', 'off'].includes(s.animLevel) ? s.animLevel : 'full';
  s.updateCheck = asBool(s.updateCheck, true);
  s.presenceShare = asBool(s.presenceShare, DEFAULT_SETTINGS.presenceShare);
  s.presenceName = typeof s.presenceName === 'string' ? s.presenceName.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
  s.handoffPrompt = cleanText(s.handoffPrompt, DEFAULT_SETTINGS.handoffPrompt, 60000);
  s.requestPendingPrompt = cleanText(s.requestPendingPrompt, DEFAULT_SETTINGS.requestPendingPrompt, 20000);
  s.requestNonePrompt = cleanText(s.requestNonePrompt, DEFAULT_SETTINGS.requestNonePrompt, 8000);
  // Legacy bare family names from 2.1.0 are upgraded to the current model.
  const legacyModel = { Sonnet: 'Sonnet 5.6', Opus: 'Opus 5.6', Haiku: 'Haiku 5.5', Fable: 'Fable 5.2' };
  if (legacyModel[s.modelPreference]) s.modelPreference = legacyModel[s.modelPreference];
  s.modelPreference = MODEL_CHOICES.includes(s.modelPreference) ? s.modelPreference : 'default';
  s.effortPreference = EFFORT_CHOICES.includes(s.effortPreference) ? s.effortPreference : 'default';
  s.downloadDir = typeof s.downloadDir === 'string' ? s.downloadDir.replace(/[\x00-\x1f]/g, '').trim().slice(0, 400) : '';
  s.themeVersion = THEME_VERSION;
  const clampNum = (v, min, max, dflt) => {
    if (v === undefined || v === null || v === '') return dflt;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt;
  };
  s.checkIntervalMs = clampNum(s.checkIntervalMs, 1000, 30000, DEFAULT_SETTINGS.checkIntervalMs);
  s.cooldownMinutes = clampNum(s.cooldownMinutes, 1, 10080, DEFAULT_SETTINGS.cooldownMinutes);
  s.handoffChars = clampNum(s.handoffChars, 2000, 200000, DEFAULT_SETTINGS.handoffChars);
  s.autoSwitch = asBool(s.autoSwitch, DEFAULT_SETTINGS.autoSwitch);
  s.switchOnExpired = asBool(s.switchOnExpired, DEFAULT_SETTINGS.switchOnExpired);
  s.doneSound = ['voice', 'chime', 'off'].includes(s.doneSound) ? s.doneSound : 'voice';
  s.themePreset = THEME_PRESETS.includes(s.themePreset) ? s.themePreset : DEFAULT_SETTINGS.themePreset;
  s.themeColor = typeof s.themeColor === 'string' && /^#[0-9a-f]{6}$/i.test(s.themeColor) ? s.themeColor.toLowerCase() : DEFAULT_THEME_COLOR;
  // A background image only counts if the file really exists on disk; an API
  // caller cannot point the theme at a name that was never uploaded.
  let hasThemeFile = false;
  if (typeof s.themeImage === 'string' && THEME_IMAGE_RE.test(s.themeImage)) {
    try { hasThemeFile = fs.existsSync(path.join(THEMES_DIR, s.themeImage)); } catch { hasThemeFile = false; }
  }
  if (!hasThemeFile) s.themeImage = '';
  s.themeImageName = typeof s.themeImageName === 'string' ? s.themeImageName.slice(0, 150) : '';
  // Never trust a caller-supplied MIME type: it comes from the file extension allowlist.
  {
    const ext = s.themeImage ? String(s.themeImage).split('.').pop().toLowerCase() : '';
    s.themeImageMime = hasThemeFile ? (THEME_IMAGE_MIMES[ext] || '') : '';
  }
  s.themeAccent = typeof s.themeAccent === 'string' && /^#[0-9a-f]{6}$/i.test(s.themeAccent) ? s.themeAccent.toLowerCase() : 'auto';
  s.themeDim = Math.max(0, Math.min(85, Math.round(Number.isFinite(Number(s.themeDim)) ? Number(s.themeDim) : 0)));
  s.themeBlur = Math.max(0, Math.min(24, Math.round(Number.isFinite(Number(s.themeBlur)) ? Number(s.themeBlur) : 0)));
  if (s.themePreset === 'image' && !s.themeImage) s.themePreset = DEFAULT_SETTINGS.themePreset;
  return s;
}

function loadSettings() {
  const s = normalizeSettings(null);
  // Write the normalized file once at boot (fresh installs included) so the
  // first settings save cannot re-run the theme migrations.
  try {
    const base = readJson(SETTINGS_FILE, null);
    if (!base || typeof base !== 'object' || Number(base.themeVersion || 0) < THEME_VERSION) saveSettings(s);
  } catch { /* ignore */ }
  return s;
}

function saveSettings(settings) {
  writeJsonAtomic(SETTINGS_FILE, settings);
}

function profileDir(id) {
  if (typeof id !== 'string' || !ACCOUNT_ID_RE.test(id)) throw new Error('Invalid account id');
  const root = path.resolve(PROFILES_DIR);
  const dir = path.resolve(root, id);
  if (dir !== root && !dir.startsWith(root + path.sep)) throw new Error('Invalid account profile path');
  return dir;
}

module.exports = {
  DATA_DIR, ACCOUNTS_FILE, SETTINGS_FILE, PROFILES_DIR, THEMES_DIR,
  MODEL_CHOICES, EFFORT_CHOICES,
  THEME_PRESETS, DEFAULT_THEME_COLOR, THEME_IMAGE_RE,
  DEFAULT_SETTINGS, DEFAULT_HANDOFF, DEFAULT_REQUEST_PENDING, DEFAULT_REQUEST_NONE,
  ensureDirs, loadAccounts, saveAccounts, loadSettings, saveSettings, normalizeSettings, profileDir, normalizeAccount,
  defaultDownloadDir, writeJsonAtomic,
};

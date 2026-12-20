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
const THEME_PRESETS = ['white', 'claude', 'paper', 'slate', 'moss', 'rose', 'hall', 'pool', 'carpet', 'parking', 'overcast', 'backrooms', 'deadmall', 'motel', 'vhs', 'color', 'image'];
const DEFAULT_THEME_COLOR = '#ffffff';
const THEME_VERSION = 4;
function defaultDownloadDir() {
  return path.join(os.homedir() || process.env.USERPROFILE || '.', 'Downloads');
}
const THEME_IMAGE_RE = /^[a-f0-9]{8,40}\.[a-z0-9]{2,5}$/;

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
  try {
    const txt = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(txt);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  ensureDirs();
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function normalizeAccount(raw) {
  const a = raw || {};
  const now = new Date().toISOString();
  return {
    Id: a.Id || crypto.randomBytes(16).toString('hex'),
    Name: a.Name || 'Account',
    Email: a.Email || '',
    Type: a.Type === 'google' ? 'google' : 'claude',
    CreatedAt: a.CreatedAt || now,
    LastUsedAt: a.LastUsedAt || null,
    Status: ['ready', 'limited', 'expired', 'login', 'unknown'].includes(a.Status) ? a.Status : 'unknown',
    LimitedUntil: a.LimitedUntil || null,
    LastLimitDetail: a.LastLimitDetail || '',
    Port: typeof a.Port === 'number' ? a.Port : null,
  };
}

function loadAccounts() {
  const raw = readJson(ACCOUNTS_FILE, []);
  const list = Array.isArray(raw) ? raw.map(normalizeAccount) : [];
  return list;
}

function saveAccounts(accounts) {
  writeJsonAtomic(ACCOUNTS_FILE, accounts);
}

function normalizeSettings(raw) {
  const base = readJson(SETTINGS_FILE, {});
  const s = { ...DEFAULT_SETTINGS, ...(base && typeof base === 'object' ? base : {}), ...(raw && typeof raw === 'object' ? raw : {}) };
  // One-time migrations. Version 4 makes the clean white theme the default and
  // moves anyone still on the old built-in Claude/sunset default over to it.
  // Explicit custom colours, images and accents are kept; they can still pick
  // the Claude look again from Settings.
  const storedVersion = Number((base && typeof base === 'object' && base.themeVersion) || 0);
  if (storedVersion < THEME_VERSION) {
    const legacyRooms = ['hall', 'pool', 'carpet', 'parking', 'overcast', 'backrooms', 'deadmall', 'motel', 'vhs'];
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
  }
  s.chatsCollapsed = !!s.chatsCollapsed;
  s.chatSortDesc = s.chatSortDesc !== false;
  s.autoContinue = s.autoContinue !== false;
  s.handoffSaveFile = s.handoffSaveFile !== false;
  s.uiSounds = s.uiSounds !== false;
  s.downloadDir = typeof s.downloadDir === 'string' ? s.downloadDir.replace(/[\x00-\x1f]/g, '').trim().slice(0, 400) : '';
  s.themeVersion = THEME_VERSION;
  s.checkIntervalMs = Math.max(1000, Math.min(30000, Number(s.checkIntervalMs) || DEFAULT_SETTINGS.checkIntervalMs));
  s.cooldownMinutes = Math.max(1, Math.min(10080, Number(s.cooldownMinutes) || DEFAULT_SETTINGS.cooldownMinutes));
  s.handoffChars = Math.max(2000, Math.min(200000, Number(s.handoffChars) || DEFAULT_SETTINGS.handoffChars));
  s.autoSwitch = !!s.autoSwitch;
  s.switchOnExpired = s.switchOnExpired !== false;
  s.doneSound = ['voice', 'chime', 'off'].includes(s.doneSound) ? s.doneSound : 'voice';
  s.themePreset = THEME_PRESETS.includes(s.themePreset) ? s.themePreset : DEFAULT_SETTINGS.themePreset;
  s.themeColor = typeof s.themeColor === 'string' && /^#[0-9a-f]{6}$/i.test(s.themeColor) ? s.themeColor.toLowerCase() : DEFAULT_THEME_COLOR;
  s.themeImage = typeof s.themeImage === 'string' && THEME_IMAGE_RE.test(s.themeImage) ? s.themeImage : '';
  s.themeImageName = typeof s.themeImageName === 'string' ? s.themeImageName.slice(0, 150) : '';
  s.themeImageMime = typeof s.themeImageMime === 'string' ? s.themeImageMime.slice(0, 80) : '';
  s.themeAccent = typeof s.themeAccent === 'string' && /^#[0-9a-f]{6}$/i.test(s.themeAccent) ? s.themeAccent.toLowerCase() : 'auto';
  s.themeDim = Math.max(0, Math.min(85, Math.round(Number.isFinite(Number(s.themeDim)) ? Number(s.themeDim) : 0)));
  s.themeBlur = Math.max(0, Math.min(24, Math.round(Number.isFinite(Number(s.themeBlur)) ? Number(s.themeBlur) : 0)));
  if (s.themePreset === 'image' && !s.themeImage) s.themePreset = DEFAULT_SETTINGS.themePreset;
  return s;
}

function loadSettings() {
  const s = normalizeSettings(null);
  // Persist the migration once so later normalizations see the version.
  try {
    const base = readJson(SETTINGS_FILE, null);
    if (base && Number(base.themeVersion || 0) < THEME_VERSION) saveSettings(s);
  } catch { /* ignore */ }
  return s;
}

function saveSettings(settings) {
  writeJsonAtomic(SETTINGS_FILE, settings);
}

function profileDir(id) {
  return path.join(PROFILES_DIR, id);
}

module.exports = {
  DATA_DIR, ACCOUNTS_FILE, SETTINGS_FILE, PROFILES_DIR, THEMES_DIR,
  THEME_PRESETS, DEFAULT_THEME_COLOR, THEME_IMAGE_RE,
  DEFAULT_SETTINGS, DEFAULT_HANDOFF, DEFAULT_REQUEST_PENDING, DEFAULT_REQUEST_NONE,
  ensureDirs, loadAccounts, saveAccounts, loadSettings, saveSettings, normalizeSettings, profileDir, normalizeAccount,
  defaultDownloadDir,
};

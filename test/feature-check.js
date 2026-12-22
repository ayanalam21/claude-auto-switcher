'use strict';
// Focused regression check for: v5 theme migration + accent handling, custom
// download folder + all download paths, and the new settings fields.
// Run: node test/feature-check.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = 8793;
const FIX_PORT = 8792;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(os.tmpdir(), 'switcher-feature-data-' + Date.now());
const DL_DIR = path.join(os.tmpdir(), 'switcher-feature-dl-' + Date.now());
fs.mkdirSync(DATA, { recursive: true });

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('ok  - ' + name);
  else { failures++; console.log('FAIL- ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 400) : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(pathname, method = 'GET', body, headers) {
  const opt = { method, headers: headers || {} };
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) opt.body = body;
    else { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  }
  const r = await fetch(BASE + pathname, opt);
  let j = null;
  try { j = await r.json(); } catch { /* ignore */ }
  return { status: r.status, j };
}

(async () => {
  // ---- fixtures: old dead-mall config with stuck accent + custom colour
  const A1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const A2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify([
    { Id: A1, Name: 'Main', Email: 'main@example.com', Type: 'claude', CreatedAt: new Date().toISOString(), Status: 'ready' },
    { Id: A2, Name: 'Backup', Email: 'backup@example.com', Type: 'google', CreatedAt: new Date().toISOString(), Status: 'limited', LimitedUntil: '2099-01-01T00:00:00Z' },
  ]));
  fs.writeFileSync(path.join(DATA, 'switcher-config.json'), JSON.stringify({
    autoSwitch: false, themePreset: 'deadmall', themeColor: '#dd3131', themeAccent: '#e0a05a',
    themeDim: 0, themeBlur: 5, currentId: A1, themeVersion: 3,
  }));
  fs.writeFileSync(path.join(DATA, 'conversation.json'), JSON.stringify({ messages: [] }));
  fs.writeFileSync(path.join(DATA, 'chat-history.json'), '[]');

  // ---- fixture file server
  const VIDEO_BYTES = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(120000, 7)]);
  const HTML_BYTES = Buffer.from('<!doctype html><title>Fixture page</title><h1>Hello from fixture</h1>', 'utf8');
  const fix = http.createServer((req, res) => {
    const u = new URL(req.url, `http://127.0.0.1:${FIX_PORT}`);
    if (u.pathname === '/latest') {
      if (global.__fixLatestDown) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"message":"boom"}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://example.test/releases/v9.9.9' }));
    }
    if (u.pathname === '/video.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': VIDEO_BYTES.length });
      return res.end(VIDEO_BYTES);
    }
    if (u.pathname === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Disposition': 'attachment; filename="cool page.html"' });
      return res.end(HTML_BYTES);
    }
    if (u.pathname === '/bare') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('bare body');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('nope');
  });
  await new Promise((r) => fix.listen(FIX_PORT, '127.0.0.1', r));

  const child = spawn(process.execPath, ['src/main.js', '--no-shell'], {
    cwd: ROOT, env: { ...process.env, SWITCHER_PORT: String(PORT), SWITCHER_DATA_DIR: DATA, SWITCHER_UPDATE_URL: `http://127.0.0.1:${FIX_PORT}/latest`, SWITCHER_ALLOW_LOCAL_DOWNLOAD: '1' }, stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { const r = await fetch(BASE + '/api/ping'); up = r.ok; } catch { /* wait */ }
      if (!up) await sleep(200);
    }
    if (!up) throw new Error('server did not start');

    // ---- 1. migration v5
    let st = (await api('/api/state')).j;
    const s0 = st.settings;
    check('migration: legacy room resets to clean white', s0.themePreset === 'white', s0.themePreset);
    check('migration: stuck preset accent becomes auto', s0.themeAccent === 'auto', s0.themeAccent);
    check('migration: remembered custom colour kept', s0.themeColor === '#dd3131', s0.themeColor);
    check('migration: blur/dim reset to clean', s0.themeBlur === 0 && s0.themeDim === 0, [s0.themeBlur, s0.themeDim]);
    check('migration: version persisted on disk', JSON.parse(fs.readFileSync(path.join(DATA, 'switcher-config.json'), 'utf8')).themeVersion === 5);
    check('defaults: autoContinue + handoffSaveFile + sounds on', s0.autoContinue === true && s0.handoffSaveFile === true && s0.uiSounds !== false, s0);
    check('defaults: desktop notifications on', s0.notifyDesktop !== false, s0.notifyDesktop);
    check('defaults: animation level full + auto update check on', s0.animLevel === 'full' && s0.updateCheck === true, [s0.animLevel, s0.updateCheck]);
    check('state exposes version name + install command', /^\d+\.\d+\.\d+$/.test(st.versionName || '') && /install\.ps1/.test(st.installCommand || ''), [st.versionName, st.installCommand]);

    // ---- 2. settings round-trips + accent behaviour
    let r = await api('/api/settings', 'POST', { themePreset: 'color', themeColor: '#16324a', themeAccent: 'auto' });
    check('settings: custom bg saved', r.status === 200 && r.j.settings.themePreset === 'color' && r.j.settings.themeColor === '#16324a', r.j);
    r = await api('/api/settings', 'POST', { themeAccent: '#94b3d6' });
    check('settings: explicit accent sticks', r.j.settings.themeAccent === '#94b3d6', r.j.settings.themeAccent);
    r = await api('/api/settings', 'POST', { themePreset: 'white', themeAccent: 'auto' });
    check('settings: switching scheme with auto clears accent', r.j.settings.themePreset === 'white' && r.j.settings.themeAccent === 'auto', r.j.settings);
    r = await api('/api/settings', 'POST', { autoContinue: false });
    check('settings: autoContinue false saved', r.j.settings.autoContinue === false, r.j.settings.autoContinue);
    r = await api('/api/settings', 'POST', { autoContinue: true, handoffSaveFile: false });
    check('settings: handoffSaveFile false saved', r.j.settings.autoContinue === true && r.j.settings.handoffSaveFile === false, r.j.settings);
    r = await api('/api/settings', 'POST', { handoffSaveFile: true, downloadDir: DL_DIR });
    check('settings: downloadDir resolved', r.j.settings.downloadDir === DL_DIR && path.resolve(r.j.settings.downloadDirResolved) === path.resolve(DL_DIR), r.j.settings);
    const envDir = '%TEMP%\\switcher-env-dl';
    r = await api('/api/settings', 'POST', { downloadDir: envDir });
    check('settings: %TEMP% expands', path.resolve(r.j.settings.downloadDirResolved) === path.resolve(process.env.TEMP, 'switcher-env-dl'), r.j.settings.downloadDirResolved);
    r = await api('/api/settings', 'POST', { downloadDir: DL_DIR });
    const disk = JSON.parse(fs.readFileSync(path.join(DATA, 'switcher-config.json'), 'utf8'));
    check('settings: file persisted', disk.downloadDir === DL_DIR && disk.themePreset === 'white' && disk.themeVersion === 5, disk);

    // ---- 2b. Glass theme + desktop wallpaper endpoint + desktop notification toggle
    r = await api('/api/settings', 'POST', { themePreset: 'glass', themeAccent: 'auto' });
    check('settings: glass theme saved with wallpaper url', r.status === 200 && r.j.settings.themePreset === 'glass' && /^\/api\/wallpaper\?v=/.test(r.j.settings.wallpaperUrl || ''), r.j.settings);
    if (process.platform === 'win32') {
      const wr = await fetch(BASE + '/api/wallpaper');
      const wbuf = Buffer.from(await wr.arrayBuffer());
      check('wallpaper endpoint serves the desktop wallpaper', wr.status === 200 && /^image\//.test(wr.headers.get('content-type') || '') && wbuf.length > 4096, { status: wr.status, type: wr.headers.get('content-type'), bytes: wbuf.length });
    }
    r = await api('/api/settings', 'POST', { notifyDesktop: false });
    check('settings: desktop notifications toggle saved', r.j.settings.notifyDesktop === false && JSON.parse(fs.readFileSync(path.join(DATA, 'switcher-config.json'), 'utf8')).notifyDesktop === false, r.j.settings.notifyDesktop);
    r = await api('/api/settings', 'POST', { notifyDesktop: true, themePreset: 'white', themeAccent: 'auto' });
    check('settings: back to white + notifications on', r.j.settings.themePreset === 'white' && r.j.settings.notifyDesktop === true, r.j.settings);

    // ---- 3. download API: text (with unique naming)
    r = await api('/api/download', 'POST', { text: 'print("hi")\n', name: 'claude-code-1.py' });
    check('download text saved', r.status === 200 && r.j.ok && fs.existsSync(r.j.path), r.j);
    const textTarget = r.j.path;
    const firstSize = fs.statSync(textTarget).size;
    r = await api('/api/download', 'POST', { text: 'print("hi")\n', name: 'claude-code-1.py' });
    check('download duplicate gets (1) name, original intact', r.status === 200 && r.j.name === 'claude-code-1 (1).py' && fs.statSync(textTarget).size === firstSize, r.j);

    // ---- 4. download API: url (streaming to disk, header filename, mime)
    r = await api('/api/download', 'POST', { url: `http://127.0.0.1:${FIX_PORT}/video.mp4`, name: 'video.mp4' });
    check('download url video saved intact', r.status === 200 && r.j.ok && fs.readFileSync(r.j.path).equals(VIDEO_BYTES), r.j);
    check('download leaves no .part file', !fs.existsSync(r.j.path + '.part'));
    r = await api('/api/download', 'POST', { url: `http://127.0.0.1:${FIX_PORT}/page` });
    check('download url takes content-disposition filename', r.status === 200 && r.j.name === 'cool page.html' && fs.readFileSync(r.j.path).equals(HTML_BYTES), r.j);
    r = await api('/api/download', 'POST', { url: `http://127.0.0.1:${FIX_PORT}/bare` });
    check('download url infers name + .txt from mime', r.status === 200 && /^bare( \(\d+\))?\.txt$/.test(r.j.name), r.j);
    r = await api('/api/download', 'POST', { url: `http://127.0.0.1:${FIX_PORT}/missing.mp4`, name: 'x.mp4' });
    check('download url http error -> 502, no file', r.status === 502 && !fs.existsSync(path.join(DL_DIR, 'x.mp4')), r);
    r = await api('/api/download', 'POST', { url: 'ftp://example.com/x.zip' });
    check('download rejects non-http protocol', r.status === 400, r);

    // ---- 5. download API: uploaded attachment
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    let ur = await api('/api/uploads?name=shot.png&type=image%2Fpng', 'POST', png, { 'Content-Type': 'application/octet-stream' });
    check('upload works', ur.status === 200 && ur.j.ok && ur.j.id, ur);
    r = await api('/api/download', 'POST', { uploadId: ur.j.id, name: 'shot.png' });
    check('download attachment saved intact', r.status === 200 && r.j.ok && fs.readFileSync(r.j.path).equals(png), r.j);
    r = await api('/api/download', 'POST', { uploadId: 'deadbeefdeadbeef' });
    check('download unknown attachment -> 404', r.status === 404, r);

    // ---- 6. unsafe names stay inside the folder
    r = await api('/api/download', 'POST', { text: 'x', name: '..\\..\\escape.txt' });
    check('download name cannot escape folder', r.status === 200 && path.dirname(r.j.path) === DL_DIR, r.j);

    // ---- 7. downloadDir that is actually a file -> clean error, server alive
    const fileAsDir = path.join(DL_DIR, 'not-a-dir');
    fs.writeFileSync(fileAsDir, 'x');
    await api('/api/settings', 'POST', { downloadDir: fileAsDir });
    r = await api('/api/download', 'POST', { text: 'x', name: 'a.txt' });
    check('broken download dir returns error JSON', r.status >= 400 && r.j && typeof r.j.error === 'string', r);
    await api('/api/settings', 'POST', { downloadDir: DL_DIR });
    check('server still healthy after errors', (await api('/api/ping')).status === 200);

    // ---- 7b. animation level, settings export/import, data folder, profile clear
    r = await api('/api/settings', 'POST', { animLevel: 'subtle', updateCheck: false });
    check('settings: animation level + auto update toggle saved', r.j.settings.animLevel === 'subtle' && r.j.settings.updateCheck === false, [r.j.settings.animLevel, r.j.settings.updateCheck]);
    r = await api('/api/settings', 'POST', { animLevel: 'wild' });
    check('settings: invalid animation level falls back to full', r.j.settings.animLevel === 'full', r.j.settings.animLevel);
    r = await api('/api/settings/export', 'POST', {});
    let exported = null;
    try { exported = JSON.parse(fs.readFileSync(r.j.path, 'utf8')); } catch { /* checked below */ }
    check('settings export: writes a JSON file into the download folder', r.status === 200 && r.j.ok && fs.existsSync(r.j.path) && path.dirname(r.j.path) === DL_DIR, r);
    check('settings export: document is tagged and excludes live-only fields', exported && exported.kind === 'settings-export' && exported.settings && exported.settings.currentId === undefined && exported.settings.themeBgUrl === undefined, exported && Object.keys(exported.settings || {}));
    r = await api('/api/settings/import', 'POST', { kind: 'settings-export', settings: { doneSound: 'chime', animLevel: 'off', updateCheck: false, themePreset: 'white' } });
    check('settings import: applies exported values', r.status === 200 && r.j.settings.doneSound === 'chime' && r.j.settings.animLevel === 'off' && r.j.settings.updateCheck === false, r.j && r.j.settings);
    r = await api('/api/settings/import', 'POST', { hello: 'world' });
    check('settings import: rejects unrelated JSON', r.status === 400 && r.j && /not a Claude Auto Switcher settings export/.test(r.j.error || ''), r);
    await api('/api/settings', 'POST', { doneSound: 'voice', animLevel: 'full', updateCheck: true });
    r = await api('/api/data/open', 'POST', {});
    check('data folder: open endpoint reports the data dir', r.status === 200 && r.j.ok && path.resolve(r.j.dir) === path.resolve(DATA), r.j);
    r = await api('/api/update');
    check('update check: reports a newer release from the releases feed', r.status === 200 && r.j.ok && r.j.latest === '9.9.9' && r.j.updateAvailable === true && r.j.current === '2.0.14' && /install\.ps1/.test(r.j.installCommand || ''), r.j);
    global.__fixLatestDown = true;
    r = await api('/api/update?force=1');
    check('update check: reports a GitHub error cleanly', r.status === 200 && r.j.ok === false && /GitHub replied 500/.test(r.j.error || '') && !r.j.updateAvailable, r.j);
    global.__fixLatestDown = false;
    r = await api('/api/update?force=1');
    check('update check: recovers on a later forced check', r.status === 200 && r.j.ok === true && r.j.updateAvailable === true, r.j);

    const prof = path.join(DATA, 'profiles', A2);
    fs.mkdirSync(prof, { recursive: true });
    fs.writeFileSync(path.join(prof, 'Cookies'), 'x');
    r = await api(`/api/accounts/${A2}/profile`, 'POST', {});
    const stAfterClear = (await api('/api/state')).j;
    const a2 = stAfterClear.accounts.find((a) => a.Id === A2);
    check('account profile clear: removes browser data and marks sign-in needed', r.status === 200 && r.j.ok && !fs.existsSync(prof) && a2 && a2.Status === 'login', r);

    // ---- 8. UI page markers for the redesign + defaults
    const html = await (await fetch(BASE + '/')).text();
    check('ui: settings studio markup present', html.includes('settings-modal') && html.includes('set-badge') && html.includes('folder-row') && html.includes('sDownloadDefault') && html.includes('setClose'));
    check('ui: new v2.0.12 settings controls present', ['segAnim', 'sUpdateCheck', 'sUpdateBox', 'sDataOpen', 'sExportSettings', 'sImportSettings', 'mClearProfile', 'updateDot'].every((k) => html.includes(k)));
    check('ui: local page served', (await fetch(BASE + '/local')).status === 200);

    const names = fs.readdirSync(DL_DIR).sort();
    console.log('files saved in download dir:', names.join(', '));
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    try { fix.close(); } catch { /* ignore */ }
    await sleep(400);
    // Headless Chrome processes started for the temp profiles keep running after
    // the server child is killed; stop only those bound to this test's data dir.
    if (process.platform === 'win32') {
      try {
        const key = DATA.replace(/'/g, "''");
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${key}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
        { stdio: 'ignore', timeout: 20000 });
      } catch { /* ignore */ }
    }
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(DL_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  console.log(failures ? `FEATURE CHECK FAILED (${failures})` : 'FEATURE CHECK OK');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error('FEATURE CHECK CRASH', e); try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ } process.exit(1); });

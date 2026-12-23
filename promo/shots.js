'use strict';
// Captures real app screenshots (demo data in a temp folder) for the promo video.
// Run: node promo/shots.js
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(__dirname, 'assets');
const DATA = path.join(os.tmpdir(), 'switcher-promo-data-' + Date.now());
const PROFILE = path.join(os.tmpdir(), 'switcher-promo-profile-' + Date.now());
const DL = path.join(os.tmpdir(), 'switcher-promo-dl-' + Date.now());
const PORT = 8843;
const DEBUG = 9793;
const DPR = 3;
const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const A1 = '11111111111111111111111111111111';
const A2 = '22222222222222222222222222222222';
const A3 = '33333333333333333333333333333333';
const ART = '7c3f9a1b2d4e5f607182';
const now = Date.now();

const COFFEE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Northside Coffee</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:Georgia,'Iowan Old Style',serif;background:#f6ecd9;color:#2a211c}
header{padding:22px 28px 16px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid rgba(42,33,28,.14)}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:20px;letter-spacing:.2px}
.tile{width:30px;height:30px;border-radius:8px;background:linear-gradient(135deg,#f79f6c,#c85133);display:grid;place-items:center;color:#fff1d6;font:700 16px/1 system-ui}
.open{font:600 11px/1 system-ui;letter-spacing:.08em;text-transform:uppercase;color:#b1502f;background:rgba(217,119,87,.14);padding:7px 10px;border-radius:999px}
main{padding:26px 28px 30px;display:grid;gap:22px}
h1{margin:0;font-size:34px;line-height:1.04;letter-spacing:-.5px;max-width:11ch}
.sub{margin:8px 0 0;font:400 13px/1.5 system-ui;color:#6b5b4f;max-width:34ch}
h2{margin:0 0 10px;font:700 11px/1 system-ui;letter-spacing:.1em;text-transform:uppercase;color:#b1502f}
.menu{display:grid;grid-template-columns:1fr auto;gap:9px 12px;font:400 14px/1.35 system-ui}
.menu .n{display:flex;flex-direction:column}
.menu small{color:#7d6a5b;font-size:12px}
.menu .p{font-variant-numeric:tabular-nums;color:#2a211c;font-weight:600}
.row{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.hours{font:400 13px/1.75 system-ui;color:#3d3029}
.hours b{font-weight:600}
.btn{display:inline-flex;align-items:center;gap:8px;margin-top:10px;padding:10px 14px;border-radius:10px;background:#2a211c;color:#fff1d6;text-decoration:none;font:600 13px/1 system-ui}
</style></head>
<body>
<header><div class="brand"><span class="tile">N</span>Northside Coffee</div><span class="open">Open today</span></header>
<main>
<div><h1>Slow mornings, strong coffee.</h1><p class="sub">Small-batch roasts on the corner of 5th &amp; Pine. Walk-up window, benches outside, dogs welcome.</p></div>
<div class="row">
<div><h2>Menu</h2><div class="menu">
<div class="n">Espresso<small>double shot, house blend</small></div><div class="p">$3.25</div>
<div class="n">Cortado<small>equal parts milk</small></div><div class="p">$4.00</div>
<div class="n">Cold brew<small>18-hour steep, oat milk on request</small></div><div class="p">$4.50</div>
<div class="n">Oat latte<small>12 oz, option to add honey</small></div><div class="p">$5.00</div>
</div></div>
<div><h2>Find us</h2><div class="hours"><b>Mon–Fri</b> 7:00–18:00<br><b>Saturday</b> 8:00–16:00<br><b>Sunday</b> closed<br><br>512 Pine Street<br>Portland, OR</div><a class="btn" href="#">Directions &rarr;</a></div>
</div>
</main></body></html>`;

const accounts = [
  { Id: A1, Name: 'Main', Email: 'killywilly@yahoo.com', Type: 'claude', CreatedAt: new Date(now - 86400000 * 20).toISOString(), LastUsedAt: new Date(now - 3600000).toISOString(), Status: 'limited', LimitedUntil: new Date(now + 3 * 3600000 + 20 * 60000).toISOString(), LastLimitDetail: 'Usage limit reached', Port: null },
  { Id: A2, Name: 'Backup', Email: 'killywilly.alt@gmail.com', Type: 'google', CreatedAt: new Date(now - 86400000 * 12).toISOString(), LastUsedAt: new Date(now - 60000).toISOString(), Status: 'ready', LimitedUntil: null, LastLimitDetail: '', Port: null },
  { Id: A3, Name: 'Work', Email: 'k.williams@studio.dev', Type: 'claude', CreatedAt: new Date(now - 86400000 * 5).toISOString(), LastUsedAt: new Date(now - 7200000).toISOString(), Status: 'ready', LimitedUntil: null, LastLimitDetail: '', Port: null },
];
const config = {
  autoSwitch: true, autoContinue: true, checkIntervalMs: 86400000, cooldownMinutes: 300, handoffChars: 30000,
  handoffSaveFile: true, switchOnExpired: true, doneSound: 'off', uiSounds: false, notifyDesktop: false,
  animLevel: 'full', updateCheck: false, chatsCollapsed: false, chatSortDesc: true, downloadDir: DL,
  currentId: A2, modelPreference: '', effortPreference: '',
};
const messages = [
  { id: 'm1', role: 'user', text: 'Make me a one-page site for my coffee shop — menu board, hours, and a button that opens directions.', ts: now - 900000 },
  { id: 'm2', role: 'assistant', text: 'Here’s the plan:\n\n1. A single `index.html` with no build step.\n2. Warm cream palette, big menu type, hours and address.\n3. Responsive down to phone width.\n\nBuilding it now.', ts: now - 840000, accountName: 'Main', streaming: false },
  { id: 'm3', role: 'system', text: 'Switched to Backup — Main hit its usage limit. The conversation carries over with your next message.', ts: now - 780000 },
  { id: 'm4', role: 'assistant', text: 'Done — Northside Coffee is ready. Open it from the card to preview it live, or hit Save to drop a copy in your Downloads folder.', ts: now - 720000, accountName: 'Backup', streaming: false,
    artifacts: [{ id: ART, name: 'northside-coffee.html', title: 'Northside Coffee', mime: 'text/html', size: Buffer.byteLength(COFFEE_HTML), kind: 'html' }] },
];
const chatId = 'a1b2c3d4e5f60718293a4b5c';
const history = [
  { id: chatId, title: 'Northside Coffee landing page', updatedAt: now - 720000, messages },
  { id: 'b2c3d4e5f60718293a4b5c6d', title: 'Streaming upload refactor', updatedAt: now - 5400000, messages: [
    { id: 'h1', role: 'user', text: 'Refactor the upload endpoint to stream instead of buffering.', ts: now - 5600000 },
    { id: 'h2', role: 'assistant', text: 'Swapped multer memory storage for a pass-through stream and added JSON error replies on every failure path.', ts: now - 5500000 },
  ] },
  { id: 'c3d4e5f60718293a4b5c6d7e', title: 'Regex for log timestamps', updatedAt: now - 14400000, messages: [
    { id: 'h3', role: 'user', text: 'Regex that grabs ISO timestamps off the front of each log line?', ts: now - 14500000 },
    { id: 'h4', role: 'assistant', text: '`^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z)` — anchor to line start and pull group 1.', ts: now - 14400000 },
  ] },
  { id: 'd4e5f60718293a4b5c6d7e8f', title: 'Explain CORS preflight', updatedAt: now - 28800000, messages: [
    { id: 'h5', role: 'user', text: 'Why does my browser send an OPTIONS request before POST?', ts: now - 29000000 },
    { id: 'h6', role: 'assistant', text: 'Because `application/json` is not a CORS-safelisted content type — the preflight asks the server whether the real request is allowed.', ts: now - 28800000 },
  ] },
  { id: 'e5f60718293a4b5c6d7e8f90', title: 'Dark mode toggle in CSS', updatedAt: now - 86400000, messages: [
    { id: 'h7', role: 'user', text: 'Simplest way to do a dark mode toggle with plain CSS?', ts: now - 86500000 },
    { id: 'h8', role: 'assistant', text: 'Put `data-theme="dark"` on `<html>`, define tokens under both selectors, and flip the attribute from one small script.', ts: now - 86400000 },
  ] },
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(DATA, { recursive: true });
  const write = (n, d) => fs.writeFileSync(path.join(DATA, n), JSON.stringify(d, null, 2));
  write('accounts.json', accounts);
  write('conversation.json', { messages, currentChatId: chatId });
  write('chat-history.json', history);
  write('switcher-config.json', config);
  fs.mkdirSync(path.join(DATA, 'artifacts', ART), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'artifacts', ART, 'gate'), COFFEE_HTML, 'utf8');

  const logFd = fs.openSync(path.join(OUT, 'shots-server.log'), 'w');
  // Keep the seeded look stable: kill any Chrome the app spawns against this temp data dir.
  const watcher = spawn('powershell.exe', ['-NoProfile', '-Command',
    `$end=(Get-Date).AddSeconds(240); while((Get-Date) -lt $end){ Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*switcher-promo-data-*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 150 }`],
    { stdio: 'ignore', windowsHide: true });
  const srv = spawn(process.execPath, [path.join(ROOT, 'src', 'main.js'), '--no-shell'], {
    env: { ...process.env, SWITCHER_DATA_DIR: DATA, SWITCHER_PORT: String(PORT) },
    stdio: ['ignore', logFd, logFd], windowsHide: true,
  });
  let child = null;
  try {
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`); if (r.ok) break; } catch {}
      await sleep(250);
    }
    child = spawn(chrome, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--hide-crash-restore-bubble',
      '--force-device-scale-factor=1', '--remote-debugging-port=' + DEBUG, '--user-data-dir=' + PROFILE,
      '--window-size=1240,860', `http://127.0.0.1:${PORT}/`,
    ], { stdio: 'ignore' });
    let target = null;
    for (let i = 0; i < 80 && !target; i++) {
      await sleep(250);
      try {
        const list = await (await fetch(`http://127.0.0.1:${DEBUG}/json/list`)).json();
        target = list.find((t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${PORT}/`));
      } catch {}
    }
    if (!target) throw new Error('no page target');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0; const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
    const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
    const ev = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.result && r.result.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 600));
      return r.result && r.result.result && r.result.result.value;
    };
    const shot = async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      if (!r.result || !r.result.data) throw new Error('shot failed ' + name + ' ' + JSON.stringify(r).slice(0, 200));
      const f = path.join(OUT, name);
      fs.writeFileSync(f, Buffer.from(r.result.data, 'base64'));
      console.log('shot', name, fs.statSync(f).size);
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1240, height: 860, deviceScaleFactor: DPR, mobile: false });
    await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    for (let i = 0; i < 60; i++) {
      const n = await ev(`document.querySelectorAll('#thread .msg').length`).catch(() => 0);
      if (n >= 4) break;
      await sleep(250);
    }
    await sleep(2200);
    await ev(`document.documentElement.classList.add('anim-off'); document.activeElement && document.activeElement.blur(); 1`);

    const rects = {};
    const collect = async (key) => {
      const js = `(() => {
        const D = ${DPR};
        const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: Math.round(b.x * D), y: Math.round(b.y * D), w: Math.round(b.width * D), h: Math.round(b.height * D), cx: Math.round(b.x * D), cy: Math.round(b.y * D) }; };
        const q = (s) => r(document.querySelector(s));
        const out = {};
        out.dpr = D; out.vw = innerWidth; out.vh = innerHeight;
        out.topPill = q('#topPill');
        out.topbar = q('.topbar');
        out.sidebar = q('aside');
        out.chatCol = q('#chatCol');
        out.thread = q('#thread');
        out.messagesWrap = q('#messages');
        out.composerBox = q('#composerBox');
        out.composerDock = q('#composerDock');
        out.chatTitle = q('#chatTitle');
        out.settingsBtn = q('#settingsBtn');
        out.accountsNav = q('#navAccounts');
        out.msgs = [...document.querySelectorAll('#thread .msg')].map((m, i) => ({ i, cls: m.className, text: (m.innerText || '').replace(/\\s+/g, ' ').slice(0, 90), rect: r(m) }));
        out.sys = q('#thread .msg.system');
        const card = document.querySelector('.artifact-card');
        out.artCard = r(card);
        out.artOpenBtn = r(card && card.querySelector('button'));
        out.artBtns = card ? [...card.querySelectorAll('button')].map((b) => ({ text: b.innerText.trim(), rect: r(b) })) : [];
        out.artIco = r(card && card.querySelector('.artifact-ico'));
        out.artName = r(card && card.querySelector('.artifact-name'));
        out.artDock = q('#artifactDock');
        out.artPanel = q('#artifactPanel');
        out.artBody = q('#artifactBody');
        out.artFrame = q('.artifact-frame');
        out.artSave = q('#artifactSave');
        out.artClose = q('#artifactClose');
        out.artHead = q('.artifact-head');
        out.artResizer = q('#artifactResizer');
        const pop = document.querySelector('#accPop');
        out.accPop = r(pop);
        out.accPopOpen = !!(pop && !pop.hidden);
        out.accRows = [...document.querySelectorAll('#accPop .acc')].map((row) => ({ text: (row.innerText || '').replace(/\\s+/g, ' ').slice(0, 140), rect: r(row), pill: r(row.querySelector('.status-pill,.pill,[class*=pill]')), buttons: [...row.querySelectorAll('button')].map((b) => ({ text: (b.innerText || b.title || '').trim().slice(0, 24), rect: r(b) })) }));
        const main = document.querySelector('.main');
        out.main = r(main);
        out.body = r(document.body);
        // visible modal ids for debugging
        out.modalEls = [...document.querySelectorAll('[id*=modal],[id*=Modal],[id*=settings],[id*=Settings],.scrim,.modal')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 100 && b.height > 100 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none'; }).map((e) => ({ id: e.id, cls: String(e.className).slice(0, 40), rect: r(e) }));
        return JSON.stringify(out);
      })()`;
      rects[key] = JSON.parse(await ev(js));
      return rects[key];
    };

    // 1. white chat
    await collect('chat');
    await shot('chat.png');
    console.log('chat msgs', JSON.stringify(rects.chat.msgs.map((m) => [m.cls, m.text.slice(0, 30), m.rect && [m.rect.x, m.rect.y, m.rect.w, m.rect.h]])));

    // 2. account picker popover
    await ev(`(() => { const p = document.querySelector('#topPill'); setAccPop(true, p); return 1; })()`);
    await sleep(700);
    await ev(`document.activeElement && document.activeElement.blur(); 1`);
    await sleep(200);
    await collect('popover');
    await shot('popover.png');
    console.log('popover', JSON.stringify({ pop: rects.popover.accPop, rows: rects.popover.accRows.map((r) => ({ text: r.text.slice(0, 80), rect: r.rect, pill: r.pill, buttons: r.buttons })) }));
    await ev(`setAccPop(false); 1`);
    await sleep(300);

    // 3. settings dialog
    await ev(`document.querySelector('#settingsBtn').click(); 1`);
    await sleep(800);
    await collect('settings');
    await shot('settings.png');
    console.log('settings modals', JSON.stringify(rects.settings.modalEls.slice(0, 6)));
    await ev(`document.querySelector('#setClose').click(); 1`);
    await sleep(500);

    // 3b. docked artifact preview (real Open button, real live iframe)
    await ev(`document.querySelector('.artifact-card button').click(); 1`);
    await sleep(1600);
    await ev(`(() => { applyArtifactWidth(420, false); document.activeElement && document.activeElement.blur(); return 1; })()`);
    await sleep(1300);
    await collect('artifact');
    await shot('artifact.png');
    console.log('artifact rects', JSON.stringify({ dock: rects.artifact.artDock, panel: rects.artifact.artPanel, frame: rects.artifact.artFrame, body: rects.artifact.artBody, head: rects.artifact.artHead, save: rects.artifact.artSave, chatCol: rects.artifact.chatCol }));
    await ev(`document.querySelector('#artifactClose').click(); 1`);
    await sleep(700);

    // 4. theme screenshots (real app, same chat)
    const themes = ['hall', 'glass', 'rose', 'parking', 'claude', 'paper'];
    for (const t of themes) {
      try {
        const res = await ev(`(async () => { const j = await queueSettings({ themePreset: '${t}', themeAccent: 'auto' }); return JSON.stringify({ preset: j && j.themePreset, statePreset: state.settings.themePreset, wp: state.settings.wallpaperUrl || '' }); })()`);
        console.log('theme', t, res);
      } catch (e) { console.log('theme fail', t, e.message); }
      await sleep(1300);
      await ev(`document.activeElement && document.activeElement.blur(); 1`);
      await sleep(150);
      await collect('theme-' + t);
      await shot('theme-' + t + '.png');
    }
    try { await ev(`queueSettings({ themePreset: 'white', themeAccent: 'auto' })`); } catch {}
    await sleep(500);

    // 5. switch portal, portrait viewport, forced visible so we can grab both phases.
    await send('Emulation.setDeviceMetricsOverride', { width: 620, height: 1100, deviceScaleFactor: 2, mobile: false });
    await sleep(500);
    await ev(`(() => {
      document.documentElement.classList.remove('anim-off');
      const veil = document.querySelector('#switchVeil');
      veil.classList.remove('done');
      veil.classList.add('show');
      document.querySelector('#svKicker').textContent = 'Switching account';
      document.querySelector('#svFrom').textContent = 'Main';
      document.querySelector('#svTo').textContent = 'Backup';
      document.querySelector('#svStage').textContent = 'Opening Backup';
      return 1;
    })()`);
    await sleep(1050);
    await shot('veil-switching.png');
    await ev(`(() => {
      const veil = document.querySelector('#switchVeil');
      veil.classList.add('done');
      document.querySelector('#svKicker').textContent = 'Switched';
      document.querySelector('#svTo').textContent = 'Backup';
      document.querySelector('#svStage').textContent = 'Ready — carrying on as Backup';
      return 1;
    })()`);
    await sleep(450);
    await shot('veil-done.png');

    fs.writeFileSync(path.join(OUT, 'rects.json'), JSON.stringify(rects, null, 1));
    console.log('RECTS written', Object.keys(rects).length);
    ws.close();
    child.kill();
    srv.kill();
    watcher.kill();
    console.log('SHOTS OK');
    process.exit(0);
  } catch (e) {
    console.error('SHOTS FAIL', e);
    try { child && child.kill(); } catch {}
    try { srv.kill(); } catch {}
    try { watcher.kill(); } catch {}
    process.exit(1);
  }
})();

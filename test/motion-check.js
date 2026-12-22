'use strict';
// Temporary focused check for the UI animation pass.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const cdp = require('../src/cdp');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'switcher-motion-data-' + Date.now());
const PROFILE = path.join(os.tmpdir(), 'switcher-motion-profile-' + Date.now());
const PORT = 8797;

const A1 = '11111111111111111111111111111111';
const A2 = '22222222222222222222222222222222';
const accounts = [
  { Id: A1, Name: 'Main', Email: 'main@example.com', Type: 'claude', CreatedAt: new Date().toISOString(), LastUsedAt: new Date().toISOString(), Status: 'ready', LimitedUntil: null, LastLimitDetail: '', Port: null },
  { Id: A2, Name: 'Backup', Email: 'backup@gmail.com', Type: 'google', CreatedAt: new Date().toISOString(), LastUsedAt: new Date().toISOString(), Status: 'limited', LimitedUntil: null, LastLimitDetail: '', Port: null },
];
const now = Date.now();
const conversation = {
  messages: [
    { id: 'm1', role: 'user', text: 'Hello there', ts: now - 50000 },
    { id: 'm2', role: 'assistant', text: 'Hi! How can I help?', ts: now - 40000, accountName: 'Main', streaming: false },
  ],
};
const history = [
  { id: 'c1', title: 'First chat', updatedAt: now - 10000, messages: conversation.messages },
  { id: 'c2', title: 'Second chat', updatedAt: now - 20000, messages: conversation.messages },
];
const config = { autoSwitch: true, checkIntervalMs: 60000, cooldownMinutes: 300, handoffChars: 30000, currentId: A1, themePreset: 'claude' };

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const write = (n, d) => fs.writeFileSync(path.join(DATA, n), JSON.stringify(d, null, 2));
  write('accounts.json', accounts);
  write('conversation.json', conversation);
  write('switcher-config.json', config);
  write('chat-history.json', history);

  const srv = spawn(process.execPath, [path.join(ROOT, 'src', 'main.js'), '--no-shell'], {
    env: { ...process.env, SWITCHER_DATA_DIR: DATA, SWITCHER_PORT: String(PORT) },
    stdio: 'ignore',
    windowsHide: true,
  });

  const errors = [];
  try {
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`); if (r.ok) break; } catch (e) { /* wait */ }
      await cdp.sleep(250);
    }
    await fetch(`http://127.0.0.1:${PORT}/api/accounts/${A1}/reset`, { method: 'POST' });

    const port = await cdp.launchProfile(PROFILE, 0, `http://127.0.0.1:${PORT}/local`, { hidden: true });
    await cdp.sleep(2500);
    const watch = async (page) => {
      const c = cdp.connectRaw(port, page);
      await c.ready;
      await c.send('Runtime.enable');
      // CI runners may report prefers-reduced-motion: reduce, which switches
      // every animation off by design; emulate the normal desktop setting.
      await c.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
      });
      c.ws.addEventListener('message', (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.method === 'Runtime.exceptionThrown') {
          const d = m.params.exceptionDetails;
          errors.push((d.exception && d.exception.description) || d.text);
        }
      });
      return c;
    };
    const pages = await cdp.listPages(port);
    const localPage = pages.find((p) => p.url.includes('/local'));
    const evalLocal = (e) => cdp.evalInPage(port, localPage, e);
    await watch(localPage);

    const localCheck = await evalLocal(`(async () => {
      const cs = (sel, pseudo) => getComputedStyle(document.querySelector(sel), pseudo || null);
      const s = await (await fetch('/api/state')).json();
      const beforeAcc = document.querySelector('#accountList').innerHTML;
      const beforeChat = document.querySelector('#chatList').innerHTML;
      const beforeLog = document.querySelector('#logList').innerHTML;
      render(s);
      const stable = document.querySelector('#accountList').innerHTML === beforeAcc &&
        document.querySelector('#chatList').innerHTML === beforeChat &&
        document.querySelector('#logList').innerHTML === beforeLog;
      const s2 = JSON.parse(JSON.stringify(s));
      s2.accounts.push({ Id: 'newacc', Name: 'Fresh', Email: 'fresh@example.com', Type: 'google', Status: 'ready', isCurrent: false });
      s2.settings = Object.assign({}, s2.settings, { themePreset: 'pool' });
      render(s2);
      const items = [...document.querySelectorAll('#accountList .acc-item')];
      const newItem = items[items.length - 1];
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
      return {
        acc: document.querySelectorAll('#accountList .acc-item').length,
        chats: document.querySelectorAll('#chatList .chat-item').length,
        pv: document.querySelectorAll('#chatPreview .pv-msg').length,
        stable,
        newAnim: newItem.classList.contains('anim-in'),
        oldAnim: items[0].classList.contains('anim-in'),
        animCount: document.querySelectorAll('.anim-in').length,
        orb: cs('.orb.o1').animationName,
        ring: cs('.ring.r1').animationName,
        mark: cs('.mark svg').animationName,
        card: cs('.card').animationName,
        heroSheen: cs('.hero', '::after').animationName,
        topline: cs('.topline', '::after').animationName,
        bg,
        glow: !!document.querySelector('#cursorGlow'),
      };
    })()`);
    console.log('LOCAL', JSON.stringify(localCheck));
    if (localCheck.acc !== 3 || localCheck.chats !== 2 || localCheck.pv !== 2) throw new Error('local render failed');
    if (!localCheck.stable) throw new Error('local render not cached');
    if (!localCheck.newAnim || localCheck.oldAnim) throw new Error('local incremental animation wrong');
    if (localCheck.orb !== 'drift1' || localCheck.ring !== 'spinR' || localCheck.mark !== 'markSpin') throw new Error('local animations missing');
    if (localCheck.bg !== '#081118') throw new Error('theme apply failed: ' + localCheck.bg);
    if (!localCheck.glow) throw new Error('local glow missing');

    // Main chat UI
    const mainPage = await cdp.newPage(port, `http://127.0.0.1:${PORT}/`);
    for (let i = 0; i < 20; i++) {
      const ps = await cdp.listPages(port);
      if (ps.find((p) => p.id === mainPage.id)) break;
      await cdp.sleep(200);
    }
    await watch(mainPage);
    await cdp.sleep(2200);
    const evalMain = (e) => cdp.evalInPage(port, mainPage, e);
    const mainCheck = await evalMain(`(async () => {
      const cs = (sel, pseudo) => getComputedStyle(document.querySelector(sel), pseudo || null);
      const first = document.querySelector('#thread .msg');
      const beforeCount = document.querySelectorAll('#thread .msg').length;
      state.conversation.push({ id: 'm3', role: 'assistant', text: 'Another reply', accountName: 'Main', streaming: false });
      renderConversation();
      const after = [...document.querySelectorAll('#thread .msg')];
      const last = after[after.length - 1];
      return {
        msgs: after.length,
        beforeCount,
        msgIn: document.querySelectorAll('#thread .msg-in').length,
        sameFirst: first === after[0],
        lastAnimated: last.classList.contains('msg-in'),
        rows: document.querySelectorAll('#historyList .hist-row').length,
        rowEnter: document.querySelectorAll('#historyList .hist-row.enter').length,
        brand: cs('.brand-mark svg').animationName,
        aura: cs('.main', '::before').animationName,
        glowCss: !!document.querySelector('#uiGlow'),
        titleSwapRule: !!Array.from(document.styleSheets).some((sh) => { try { return Array.from(sh.cssRules).some((r) => r.cssText && r.cssText.includes('.chat-title.swap')); } catch (e) { return false; } }),
        sendPing: !!Array.from(document.styleSheets).some((sh) => { try { return Array.from(sh.cssRules).some((r) => r.cssText && r.cssText.includes('.send:not(:disabled)::after')); } catch (e) { return false; } }),
      };
    })()`);
    console.log('MAIN', JSON.stringify(mainCheck));
    if (mainCheck.msgs !== 3 || mainCheck.lastAnimated !== true || mainCheck.sameFirst !== true) throw new Error('message animation state wrong');
    if (mainCheck.rows < 2) throw new Error('history rows missing');
    if (mainCheck.brand !== 'markSpinSlow' || mainCheck.aura !== 'auraDrift') throw new Error('main animations missing');
    if (!mainCheck.glowCss || !mainCheck.titleSwapRule || !mainCheck.sendPing) throw new Error('main CSS additions missing');

    await cdp.sleep(600);
    if (errors.length) throw new Error('page errors: ' + errors.join(' | '));
    console.log('MOTION CHECK OK');
    await cdp.closeBrowser(port);
  } finally {
    try { srv.kill(); } catch (e) {}
    await cdp.sleep(300);
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}
    try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });

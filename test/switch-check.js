'use strict';
// Offline end-to-end check of the account-exhaustion flow against a mock Claude
// page (via SWITCHER_CLAUDE_URL):
//   1. idle switch: account A hits its limit -> app moves to B, opens a fresh
//      chat, carries the prior conversation + attachments over as a handoff,
//      streams B's reply and saves the .md handoff copy in the download folder.
//   2. waiting message: a user message sent while A is out of usage is retried
//      on B in a fresh chat with the handoff, the pending request block and the
//      attachments (pending message's files first).
//   3. autoContinue off: app still switches to B, but sends nothing and writes
//      no handoff copy until the user types.
// Run: node test/switch-check.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { spawn } = require('child_process');
const cdp = require('../src/cdp');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log('ok  - ' + name);
  else {
    failures++;
    console.log('FAIL- ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 600) : ''));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// ---- mock Claude page: composer, attachment upload chips, streaming reply ----
function pageHtml(state) {
  const slowMs = Number(state && state.slowMs) || 90;
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Mock Claude</title>',
    '<style>body{background:#1a1a18;color:#eee;font:14px sans-serif;padding:20px}',
    '.ProseMirror{min-height:40px;border:1px solid #555;padding:8px;margin-top:12px;white-space:pre-wrap}',
    '.msg{margin:6px 0;padding:6px 10px;border-radius:8px;background:#2a2a26;white-space:pre-wrap}',
    '.chip{display:inline-block;margin:4px;padding:3px 8px;background:#333;border-radius:6px}</style></head><body>',
    '<div class="ProseMirror" contenteditable="true"></div>',
    '<div id="chips"></div>',
    '<input id="fileUp" data-testid="file-upload" type="file" multiple hidden>',
    '<script>',
    'var ed = document.querySelector(".ProseMirror");',
    'var busy = false;',
    'var startPath = location.pathname;',
    'var pageId = Math.random().toString(36).slice(2);',
    'window.__files = [];',
    'function clearChips() { document.getElementById("chips").innerHTML = ""; window.__files = []; }',
    'function makeMsg(isUser, text) {',
    '  var d = document.createElement("div");',
    '  d.className = "msg" + (isUser ? "" : " font-claude-message");',
    '  if (isUser) d.setAttribute("data-testid", "user-message");',
    '  d.textContent = text;',
    '  return d;',
    '}',
    'var fi = document.getElementById("fileUp");',
    'fi.addEventListener("change", function () {',
    '  var box = document.getElementById("chips");',
    '  Array.prototype.slice.call(fi.files || []).forEach(function (f) {',
    '    var rec = { name: f.name, done: false };',
    '    window.__files.push(rec);',
    '    var chip = document.createElement("div");',
    '    chip.setAttribute("data-testid", "file-thumbnail");',
    '    chip.className = "chip";',
    '    chip.textContent = f.name + " Uploading...";',
    '    box.appendChild(chip);',
    '    setTimeout(function () { rec.done = true; chip.textContent = f.name + " 1.2 kB"; }, 650);',
    '  });',
    '  fi.value = "";',
    '});',
    'function send() {',
    '  if (busy || !ed) return;',
    '  var t = ed.innerText.trim();',
    '  var files = (window.__files || []).slice();',
    '  if (!t && !files.length) return;',
    '  if (files.some(function (f) { return !f.done; })) return;',
    '  busy = true;',
    '  var u = makeMsg(true, t || "[attached files]");',
    '  window.__lastUser = u;',
    '  u.id = "lastUser";',
    '  document.body.appendChild(u);',
    '  files.forEach(function (f) {',
    '    var chip = document.createElement("div");',
    '    chip.setAttribute("data-testid", "file-thumbnail");',
    '    chip.className = "chip";',
    '    chip.textContent = f.name;',
    '    u.appendChild(chip);',
    '  });',
    '  window.__sent = t;',
    '  window.__sentFiles = files.map(function (f) { return f.name; });',
    '  clearChips();',
    '  ed.innerText = "";',
    '  history.pushState({}, "", "/chat/12345678-1234-1234-1234-456789012345");',
    '  fetch("/__record", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({',
    '    text: t, files: window.__sentFiles, startPath: startPath, pageId: pageId, at: Date.now()',
    '  }) });',
    '  var stop = document.createElement("button");',
    '  stop.id = "stopBtn";',
    '  stop.setAttribute("aria-label", "Stop response");',
    '  stop.textContent = "Stop";',
    '  stop.style.cssText = "position:fixed;left:4px;top:4px;padding:4px";',
    '  document.body.appendChild(stop);',
    '  var a = makeMsg(false, "");',
    '  a.id = "lastAsst";',
    '  document.body.appendChild(a);',
    '  var full = /<request>/.test(t) ? "Here is the shorter intro you asked for." : "Sure, continuing from the handoff.";',
    '  var i = 0;',
    '  var iv = setInterval(function () {',
    '    i += 6;',
    '    a.textContent = full.slice(0, i);',
    '    if (i >= full.length) {',
    '      clearInterval(iv);',
    '      setTimeout(function () { stop.remove(); busy = false; window.__done = (window.__done || 0) + 1; }, 250);',
    '    }',
    '  }, ' + slowMs + ');',
    '}',
    'ed.addEventListener("keydown", function (e) {',
    '  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }',
    '});',
    '</script></body></html>',
  ].join('\n');
}

function startMock() {
  const state = { sends: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let u = null;
      try { u = new URL(req.url, 'http://127.0.0.1'); } catch { /* ignore */ }
      if (req.method === 'POST' && u && u.pathname === '/__record') {
        try {
          const rec = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          state.sends.push(rec);
        } catch { /* ignore */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"ok":true}');
      }
      if (u && u.pathname === '/__state') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(state));
      }
      if (u && u.pathname.indexOf('/api/') === 0) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end('{}');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml(state));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

async function addLimitDialog(port, origin) {
  const pages = await cdp.listPages(port);
  const target = pages.find((p) => String(p.url || '').indexOf(origin) === 0);
  if (!target) throw new Error('mock page not found for limit injection');
  const js = `(() => {
    if (document.getElementById('limitAlert')) return true;
    const d = document.createElement('div');
    d.id = 'limitAlert';
    d.setAttribute('role', 'alert');
    d.style.cssText = 'display:block;padding:12px;margin:10px;background:#332;color:#fff;font-size:14px;';
    d.textContent = "You've reached your limit for now. Resets in 5 hours.";
    document.body.appendChild(d);
    return true;
  })()`;
  return cdp.evalInPage(port, target, js);
}

async function waitFor(fn, ms, what) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try { last = await fn(); } catch { /* retry */ }
    if (last) return last;
    await sleep(200);
  }
  throw new Error('timed out waiting for ' + what);
}

function closeFd(fd) { try { fs.closeSync(fd); } catch { /* ignore */ } }

async function runScenario(name, opts) {
  console.log('\n== scenario: ' + name + ' ==');
  const DATA = path.join(os.tmpdir(), 'switcher-switch-' + name + '-' + Date.now());
  const DL = path.join(os.tmpdir(), 'switcher-switch-dl-' + name + '-' + Date.now());
  fs.mkdirSync(DATA, { recursive: true });
  const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const mock = await startMock();
  if (opts.disconnect) mock.state.slowMs = 260;
  const origin = 'http://127.0.0.1:' + mock.port;
  const mockUrl = origin + '/new';
  const PORT = await freePort();
  const BASE = 'http://127.0.0.1:' + PORT;
  let child = null;
  let fdOut = null, fdErr = null;
  let sseReq = null, sseRes = null;
  const notices = [];
  const profileA = path.join(DATA, 'profiles', A);
  const profileB = path.join(DATA, 'profiles', B);

  try {
    // ---- fixtures: uploads, conversation, accounts, config
    const uploads = {};
    const seedUpload = (id, fname, content) => {
      const dir = path.join(DATA, 'uploads', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, fname), content);
      uploads[id] = { id, name: fname, mime: 'text/plain', size: Buffer.byteLength(content), file: fname, createdAt: Date.now() };
    };
    const UP1 = 'a1b2c3d4e5f60718293a4b5c';
    const UP2 = 'b1c2d3e4f5a60718293a4b5c';
    seedUpload(UP1, 'essay-notes.txt', 'Prior essay notes.\n');
    if (opts.pending) seedUpload(UP2, 'draft.txt', 'Short intro draft.\n');
    fs.writeFileSync(path.join(DATA, 'uploads.json'), JSON.stringify(uploads));

    const now = Date.now();
    const priorUser = {
      id: 'm_prior_user', role: 'user', ts: now - 60000,
      text: 'Explain how a turbocharger works in two sentences.',
      attachments: [{ id: UP1, name: 'essay-notes.txt', mime: 'text/plain', size: uploads[UP1].size, kind: 'file' }],
    };
    const priorAsst = {
      id: 'm_prior_asst', role: 'assistant', ts: now - 50000, accountName: 'Main',
      text: 'A turbocharger uses exhaust gas to spin a turbine that drives a compressor.',
    };
    fs.writeFileSync(path.join(DATA, 'conversation.json'), JSON.stringify({ messages: [priorUser, priorAsst], currentChatId: '' }));
    // Attachments referenced by a chat (here the older archived chat) survive the
    // startup sweep; an unreferenced upload would be cleaned up by design.
    const archived = opts.pending
      ? [{ id: 'chat_old', title: 'Older chat', updatedAt: now - 3600000, messages: [{ id: 'm_old', role: 'user', text: 'Draft note.', attachments: [{ id: UP2, name: 'draft.txt', mime: 'text/plain', size: uploads[UP2].size, kind: 'file' }] }] }]
      : [];
    fs.writeFileSync(path.join(DATA, 'chat-history.json'), JSON.stringify(archived));
    fs.writeFileSync(path.join(DATA, 'accounts.json'), JSON.stringify([
      { Id: A, Name: 'Main', Email: 'main@example.com', Type: 'claude', CreatedAt: new Date(now).toISOString(), Status: 'ready' },
      { Id: B, Name: 'Backup', Email: 'backup@example.com', Type: 'google', CreatedAt: new Date(now).toISOString(), Status: 'unknown' },
    ]));
    fs.writeFileSync(path.join(DATA, 'switcher-config.json'), JSON.stringify({
      autoSwitch: true,
      autoContinue: opts.autoContinue !== false,
      checkIntervalMs: 1000,
      cooldownMinutes: 300,
      handoffChars: 30000,
      handoffSaveFile: true,
      downloadDir: DL,
      currentId: A,
      themeVersion: 5,
      themePreset: 'white',
      doneSound: 'off',
      uiSounds: false,
    }));

    // ---- start app + account A's background browser
    fdOut = fs.openSync(path.join(DATA, 'app-out.log'), 'a');
    fdErr = fs.openSync(path.join(DATA, 'app-err.log'), 'a');
    child = spawn(process.execPath, ['src/main.js', '--no-shell'], {
      cwd: ROOT,
      env: { ...process.env, SWITCHER_PORT: String(PORT), SWITCHER_DATA_DIR: DATA, SWITCHER_CLAUDE_URL: mockUrl },
      stdio: ['ignore', fdOut, fdErr],
    });
    const appUp = await waitFor(async () => (await fetch(BASE + '/api/ping')).ok, 15000, 'app ping');
    check('app started', !!appUp);

    // Watch the live event stream for in-app/desktop notifications.
    sseReq = http.get(BASE + '/api/events', (res) => {
      sseRes = res;
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split('\n')) {
            if (line.indexOf('data: ') !== 0) continue;
            try {
              const j = JSON.parse(line.slice(6));
              if (j.notice && !notices.some((n) => n.id === j.notice.id)) notices.push(j.notice);
            } catch { /* ignore */ }
          }
        }
      });
    });
    sseReq.on('error', () => {});

    const state = () => fetch(BASE + '/api/state').then((r) => r.json());
    // The app launches and watches account A's background browser during boot.
    // Wait for that browser instead of starting a competing one for the same
    // profile (a second launch bounces off the profile lock on slow runners).
    let portA = null;
    await waitFor(async () => {
      portA = await cdp.livePort(profileA);
      return portA || false;
    }, 45000, 'account A background browser');
    await waitFor(async () => {
      const pages = await cdp.listPages(portA);
      const t = pages.find((p) => String(p.url || '').indexOf(origin) === 0);
      if (!t) return false;
      try {
        return await cdp.evalInPage(portA, t, 'JSON.stringify({ ready: !!document.querySelector(".ProseMirror"), path: location.pathname })');
      } catch { return false; }
    }, 30000, 'account A mock page ready');
    // Give the app's first watch tick a moment to attach to the same page.
    await sleep(1500);

    // Exhaust account A (the limit notice shows up on its page).
    const injected = await addLimitDialog(portA, origin);
    check('limit dialog injected on account A page', injected === true);

    if (opts.pending) {
      const r = await fetch(BASE + '/api/chat/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: 'Now make the intro shorter.',
          attachments: [{ id: UP2 }],
        }),
      });
      const j = await r.json().catch(() => null);
      check('pending message accepted by /api/chat/send', r.status === 200 && j && j.ok, j);
    }

    if (opts.autoContinue === false) {
      // Switching still happens; nothing is sent automatically.
      const st = await waitFor(async () => {
        const s = await state();
        return s.currentId === B && !s.switching ? s : null;
      }, 45000, 'switch to account B');
      await sleep(3200);
      const st2 = await state();
      const sends = mock.state.sends.length;
      const files = fs.existsSync(DL) ? fs.readdirSync(DL) : [];
      check('autoContinue off: switched to Backup', st2.currentId === B, st2.currentId);
      check('autoContinue off: Main marked limited, Backup usable', st2.accounts.find((a) => a.Id === A).Status === 'limited' && st2.accounts.find((a) => a.Id === B).Status !== 'limited', st2.accounts.map((a) => [a.Name, a.Status]));
      check('autoContinue off: no handoff sent', sends === 0, mock.state.sends);
      check('autoContinue off: no handoff copy saved', files.filter((f) => /^handoff-/.test(f)).length === 0, files);
      check('autoContinue off: conversation untouched except the switch note', st2.conversation.length === 3 && st2.conversation[2].role === 'system', st2.conversation.map((m) => [m.role, String(m.text || '').slice(0, 60)]));
      check('autoContinue off: switch note explains the next message carries over', /The conversation carries over with your next message\./.test(String(st2.conversation[2] && st2.conversation[2].text)), st2.conversation[2]);
      const limN = notices.find((n) => n.kind === 'limit');
      const swN = notices.find((n) => n.kind === 'switched');
      check('autoContinue off: notified Main is out of usage with reset time', !!limN && /Main is out of usage/.test(limN.title) && /Out until/.test(limN.body), notices);
      check('autoContinue off: notified switch + waiting message carries over', !!swN && /switched to Backup/.test(swN.title) && /Your next message on Backup carries the chat over/.test(swN.body), swN);
      return;
    }

    if (opts.disconnect) {
      // Let the app send the handoff to Backup, then kill Backup's background
      // browser mid-answer. The app must recover by itself in a fresh chat.
      const first = await waitFor(async () => {
        if (mock.state.sends.length < 1) return null;
        try {
          const lp = await cdp.livePort(profileB);
          if (!lp) return null;
          const s0 = await state();
          if (!s0.generating) return null;
          await cdp.closeBrowser(lp);
          return mock.state.sends[0];
        } catch { return null; }
      }, 60000, 'first handoff send on Backup');
      check('disconnect: first handoff send started before the browser dropped', !!first && String(first.text || '').indexOf('[Continuation handoff]') === 0, first && String(first.text || '').slice(0, 80));
    }

    const expectReply = opts.pending ? 'Here is the shorter intro you asked for.' : 'Sure, continuing from the handoff.';
    const st = await waitFor(async () => {
      const s = await state();
      if (s.currentId !== B || s.generating || s.switching) return null;
      const msgs = s.conversation || [];
      const idx = msgs.findIndex((m) => m.role === 'assistant' && m.accountName === 'Backup' && m.text === expectReply && !m.streaming);
      if (idx < 0) return null;
      return s;
    }, 60000, 'handoff reply on account B (' + name + ')');
    await sleep(700); // let the debounced conversation save hit disk
    const msgs = st.conversation;
    const replyIdx = msgs.findIndex((m) => m.role === 'assistant' && m.accountName === 'Backup');
    const accA = st.accounts.find((a) => a.Id === A);
    const accB = st.accounts.find((a) => a.Id === B);

    check('current account is Backup', st.currentId === B, st.currentId);
    check('Main marked limited with future reset', accA.Status === 'limited' && !!accA.LimitedUntil && new Date(accA.LimitedUntil).getTime() > Date.now(), accA);
    check('Backup marked ready', accB.Status === 'ready', accB);
    check('handoff reply stored once from Backup', replyIdx >= 0 && msgs.filter((m) => m.role === 'assistant' && m.accountName === 'Backup').length === 1, msgs.map((m) => [m.role, m.accountName, String(m.text || '').slice(0, 40)]));
    check('no assistant message is left streaming', msgs.every((m) => !m.streaming));
    check('generation finished', st.generating === false && !st.switching);

    const mockState = mock.state;
    const wantSends = opts.disconnect ? 2 : 1;
    check(`exactly ${wantSends} message(s) sent to Claude on Backup`, mockState.sends.length === wantSends, mockState.sends.map((s) => ({ startPath: s.startPath, files: s.files, text: String(s.text || '').slice(0, 50) })));
    const send = mockState.sends[mockState.sends.length - 1] || {};
    const sent = String(send.text || '');
    if (opts.disconnect) {
      check('disconnect: retry was sent from a fresh /new chat', mockState.sends.every((s) => s.startPath === '/new') && send.pageId && send.pageId !== mockState.sends[0].pageId, mockState.sends.map((s) => ({ startPath: s.startPath, pageId: s.pageId })));
      check('disconnect: retry carries the full handoff again', sent.indexOf('[Continuation handoff]') === 0 && sent.indexOf('<transcript>') >= 0 && sent.indexOf('User: Explain how a turbocharger works in two sentences.') >= 0, sent.slice(0, 300));
      check('disconnect: no error note left in the conversation', !msgs.some((m) => m.role === 'system' && /connection|disconnected|Failed to fetch/i.test(String(m.text || '')) && !/reopening/i.test(String(m.text || ''))), msgs.filter((m) => m.role === 'system').map((m) => m.text));
    }
    check('sent from a fresh /new chat', send.startPath === '/new', send.startPath);
    check('handoff prompt sent', sent.indexOf('[Continuation handoff]') === 0, sent.slice(0, 80));
    check('handoff carries transcript', sent.indexOf('<transcript>') >= 0 && sent.indexOf('User: Explain how a turbocharger works in two sentences.') >= 0 && sent.indexOf('Assistant: A turbocharger uses exhaust gas') >= 0, sent.slice(0, 600));

    if (opts.pending) {
      check('pending request block sent', sent.indexOf("The user's pending request:") >= 0 && /<request>\nNow make the intro shorter\.[\s\S]*<\/request>/.test(sent), sent.slice(-500));
      check('pending request notes its attachment', /<request>[\s\S]*\[The user attached a file: draft\.txt\][\s\S]*<\/request>/.test(sent), sent.slice(-500));
      check('pending flow does not use the "no pending request" prompt', sent.indexOf('There is no pending request yet') < 0);
      check('files re-uploaded: pending file first, then earlier file', Array.isArray(send.files) && send.files.join(',') === 'draft.txt,essay-notes.txt', send.files);
      const uIdx = msgs.findIndex((m) => m.role === 'user' && m.text === 'Now make the intro shorter.');
      check('pending user message kept in conversation before the reply', uIdx >= 0 && uIdx < replyIdx, { uIdx, replyIdx });
      check('switch note says the pending message will be sent', msgs.some((m) => m.role === 'system' && /Switched to Backup/.test(m.text) && /waiting message will be sent automatically/.test(m.text)), msgs.filter((m) => m.role === 'system'));
    } else {
      check('idle handoff uses the "no pending request" prompt', sent.indexOf('There is no pending request yet') >= 0, sent.slice(-300));
      const noteIdx = msgs.findIndex((m) => m.role === 'system' && /Conversation carried over to Backup in a fresh chat/.test(m.text));
      check('carried-over note appears before the reply', noteIdx >= 0 && noteIdx < replyIdx, { noteIdx, replyIdx });
      check('files re-uploaded from earlier conversation', Array.isArray(send.files) && send.files.join(',') === 'essay-notes.txt', send.files);
    }

    const dlFiles = fs.existsSync(DL) ? fs.readdirSync(DL) : [];
    const mdFiles = dlFiles.filter((f) => /^handoff-.*-Backup\.md$/.test(f));
    check('one handoff .md saved in the configured download folder', mdFiles.length === 1, dlFiles);
    if (mdFiles.length) {
      const md = fs.readFileSync(path.join(DL, mdFiles[0]), 'utf8');
      check('handoff .md header + names', md.indexOf('# Claude Auto Switcher handoff') === 0 && md.indexOf('- From: Main') >= 0 && md.indexOf('- To: Backup') >= 0, md.slice(0, 200));
      check('handoff .md contains transcript', md.indexOf('**User:** Explain how a turbocharger works') >= 0 && md.indexOf('**Assistant:** A turbocharger uses exhaust gas') >= 0);
      check('handoff .md contains the handoff prompt', md.indexOf('## Handoff prompt') >= 0 && md.indexOf('[Continuation handoff]') >= 0);
      if (opts.pending) check('handoff .md contains the pending request', md.indexOf('The user\'s pending request:') >= 0 && md.indexOf('Now make the intro shorter.') >= 0);
    }

    // persisted state on disk
    const convDisk = JSON.parse(fs.readFileSync(path.join(DATA, 'conversation.json'), 'utf8'));
    check('conversation persisted with handoff reply', convDisk.messages.some((m) => m.role === 'assistant' && m.accountName === 'Backup' && m.text === expectReply), convDisk.messages.length);
    const accDisk = JSON.parse(fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8'));
    check('accounts persisted (Main limited)', accDisk.find((a) => a.Id === A).Status === 'limited');

    // notifications: out of usage + switch handoff + reply done
    await sleep(150);
    const limN = notices.find((n) => n.kind === 'limit');
    const swN = notices.find((n) => n.kind === 'switched');
    const doneN = notices.find((n) => n.kind === 'done');
    check('notified: Main out of usage with reset time', !!limN && /Main is out of usage/.test(limN.title) && /Out until/.test(limN.body), notices);
    check('notified: switched to Backup with handoff', !!swN && /switched to Backup/.test(swN.title) && /(Handoff sent to a fresh chat on Backup|Sending your waiting message on Backup with the handoff)/.test(swN.body), swN);
    check('notified: Backup finished answering', !!doneN && /Backup finished answering/.test(doneN.title), doneN);
    check('state: lastTurn records the finished reply', st.lastTurn && st.lastTurn.kind === 'done' && st.lastTurn.accountName === 'Backup', st.lastTurn);
  } catch (e) {
    failures++;
    console.log('FAIL- scenario ' + name + ' crashed: ' + (e && e.stack ? e.stack : e));
    try {
      const out = fs.readFileSync(path.join(DATA, 'app-out.log'), 'utf8');
      console.log('--- app stdout tail ---\n' + out.split('\n').slice(-25).join('\n'));
      const err = fs.readFileSync(path.join(DATA, 'app-err.log'), 'utf8');
      if (err.trim()) console.log('--- app stderr tail ---\n' + err.split('\n').slice(-15).join('\n'));
    } catch { /* ignore */ }
  } finally {
    try { if (sseReq) sseReq.destroy(); } catch { /* ignore */ }
    try { if (sseRes) sseRes.destroy(); } catch { /* ignore */ }
    try { if (child) child.kill(); } catch { /* ignore */ }
    closeFd(fdOut); closeFd(fdErr);
    await sleep(500);
    for (const prof of [profileA, profileB]) {
      try {
        const p = await cdp.livePort(prof);
        if (p) await cdp.closeBrowser(p);
      } catch { /* ignore */ }
    }
    await sleep(300);
    try { mock.server.close(); } catch { /* ignore */ }
    try { fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* ignore */ }
    try { fs.rmSync(DL, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* ignore */ }
  }
}

(async () => {
  const only = process.argv.slice(2);
  const want = (n) => !only.length || only.includes(n);
  if (want('auto-continue')) await runScenario('auto-continue', { autoContinue: true });
  if (want('pending-message')) await runScenario('pending-message', { autoContinue: true, pending: true });
  if (want('auto-continue-off')) await runScenario('auto-continue-off', { autoContinue: false });
  if (want('disconnect-recover')) await runScenario('disconnect-recover', { autoContinue: true, disconnect: true });
  console.log(failures ? '\nSWITCH CHECK FAILED (' + failures + ')' : '\nSWITCH CHECK OK');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('SWITCH CHECK CRASH', e);
  process.exit(1);
});

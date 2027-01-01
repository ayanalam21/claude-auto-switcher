'use strict';
// Offline smoke test for the claude.ai automation layer, using a local fake page.
// Run: node test/mock-test.js

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cdp = require('../src/cdp');
const claude = require('../src/claude');

const TEST_PORT = 8899;
const DEBUG_PORT = 9455;
const tmpProfile = path.join(os.tmpdir(), 'switcher-mock-profile-' + Date.now());

const pageHtml = (mode, withButton) => `<!doctype html><html><head><meta charset="utf-8"><title>Mock Claude</title>
<style>body{background:#1a1a18;color:#eee;font:14px sans-serif;padding:20px}
.ProseMirror{min-height:40px;border:1px solid #555;padding:8px;margin-top:12px;white-space:pre-wrap}
.msg{margin:6px 0;padding:6px 10px;border-radius:8px;background:#2a2a26;white-space:pre-wrap}
#err{color:#e3ad62}</style></head><body>
${mode === 'login' ? '<h1>Sign in</h1><p>Log in to Claude</p>' : ''}
${mode === 'limited' ? '<div class="msg" data-testid="user-message">hello</div><div class="msg font-claude-message">hi there</div><div role="alert" id="err">You\x27ve reached your limit for now. Resets at 5:00 PM.</div>' : ''}
${mode === 'chat' ? '<div id="chat"><div class="msg" data-testid="user-message">hello</div><div class="msg font-claude-message">hi there</div></div><div class="ProseMirror" contenteditable="true"></div>' : ''}
${mode === 'new' ? '<div class="ProseMirror" contenteditable="true"></div>' : ''}
${mode === 'new' && withButton ? '<button id="sendBtn" aria-label="Send message" onclick="send()">Send</button>' : ''}
${mode === 'limited2' ? '<div role="dialog"><div>Usage limit reached</div><div>Keep chatting with Claude Pro</div><div>Your free messages return tomorrow at 4:00 AM, or keep going now with Pro.</div><button>Not now</button></div>' : ''}
${mode === 'new' ? '<div id="chips"></div><input id="fileUp" data-testid="file-upload" type="file" multiple hidden>' : ''}
<script>
const ed = document.querySelector('.ProseMirror');
let busy = false;
const MULTI = new URLSearchParams(location.search).get('multi') === '1';
window.__files = [];
function clearChips() {
  const box = document.getElementById('chips');
  if (box) box.innerHTML = '';
  window.__files = [];
}
function makeMsg(isUser, text) {
  const d = document.createElement('div');
  d.className = 'msg' + (isUser ? '' : ' font-claude-message');
  if (isUser) d.setAttribute('data-testid', 'user-message');
  d.textContent = text;
  return d;
}
const fi = document.getElementById('fileUp');
if (fi) {
  fi.addEventListener('change', () => {
    const box = document.getElementById('chips');
    for (const f of Array.from(fi.files || [])) {
      const rec = { name: f.name, done: false };
      window.__files.push(rec);
      const chip = document.createElement('div');
      chip.setAttribute('data-testid', 'file-thumbnail');
      chip.className = 'chip';
      chip.textContent = f.name + ' Uploading…';
      box.appendChild(chip);
      setTimeout(() => { rec.done = true; chip.textContent = f.name + ' 1.2 kB'; }, 700);
    }
    fi.value = '';
  });
}
function send() {
  if (busy || !ed) return;
  const t = ed.innerText.trim();
  const files = (window.__files || []).slice();
  if (!t && !files.length) return;
  if (files.some((f) => !f.done)) return;
  busy = true;
  const u = makeMsg(true, t || '[attached files]');
  u.id = 'lastUser';
  document.body.appendChild(u);
  for (const f of files) {
    const chip = document.createElement('div');
    chip.setAttribute('data-testid', 'file-thumbnail');
    chip.className = 'chip';
    chip.textContent = f.name;
    u.appendChild(chip);
  }
  window.__sent = t;
  window.__sentFiles = files.map((f) => f.name);
  window.__sends = (window.__sends || 0) + 1;
  clearChips();
  ed.innerText = '';
  history.pushState({}, '', '/chat/12345678-1234-1234-1234-456789012345');
  const stop = document.createElement('button');
  stop.id = 'stopBtn';
  stop.setAttribute('aria-label', 'Stop response');
  stop.textContent = 'Stop';
  stop.style.cssText = 'position:fixed;left:4px;top:4px;padding:4px';
  document.body.appendChild(stop);
  const a = makeMsg(false, '');
  a.id = 'lastAsst';
  document.body.appendChild(a);
  if (MULTI) {
    // Current claude.ai layout: one assistant-message with several reply blocks
    // (preamble, tool use, final answer) and a message-actions bar at completion.
    a.textContent = '';
    a.className = '';
    a.setAttribute('data-testid', 'assistant-message');
    a.setAttribute('data-is-streaming', 'true');
    const st = document.createElement('div');
    st.setAttribute('data-testid', 'TurnStatus');
    st.textContent = 'Checking the file';
    a.appendChild(st);
    const b1 = document.createElement('div');
    b1.setAttribute('data-reply-words', 'true');
    b1.textContent = 'Preamble block.';
    a.appendChild(b1);
    const b2 = document.createElement('div');
    b2.setAttribute('data-reply-words', 'true');
    a.appendChild(b2);
    const full2 = 'Final answer block.';
    let j = 0;
    setTimeout(() => {
      const iv2 = setInterval(() => {
        j += 4;
        b2.textContent = full2.slice(0, j);
        if (j >= full2.length) {
          clearInterval(iv2);
          setTimeout(() => {
            a.setAttribute('data-is-streaming', 'false');
            const act = document.createElement('div');
            act.setAttribute('data-testid', 'message-actions');
            a.appendChild(act);
            stop.remove();
            busy = false;
          }, 300);
        }
      }, 110);
    }, 800);
    return;
  }
  const full = 'Sure, continuing from the handoff.';
  let i = 0;
  const iv = setInterval(() => {
    i += 7;
    a.textContent = full.slice(0, i);
    if (i >= full.length) {
      clearInterval(iv);
      setTimeout(() => { stop.remove(); busy = false; }, 250);
    }
  }, 160);
}
if (ed) {
  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });
}
</script></body></html>`;

function startTestServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const pathname = req.url.split('?')[0];
      if (pathname === '/prefs') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Mock Claude prefs</title>
<style>body{background:#1a1a18;color:#eee;font:14px sans-serif;padding:20px}button{display:block;margin:4px;padding:6px 10px;font:inherit;background:#333;color:#eee;border:1px solid #555}[role="menu"]{background:#2a2a26;border:1px solid #555;margin-top:4px;padding:4px;width:280px}[role="menu"][hidden]{display:none}</style></head><body>
<button id="more" type="button" aria-label="More options for Model identity and effort level">More options</button>
<button id="opener" type="button" aria-label="Model: Sonnet 5.6 Medium">Sonnet 5.6</button>
<div id="menuWrap">
  <div role="menu" id="modelMenu" hidden>
    <button role="menuitemradio" type="button" data-model="Sonnet 5.6">Sonnet 5.6</button>
    <button role="menuitemradio" type="button" data-model="Opus 5.6">Opus 5.6</button>
    <button role="menuitem" type="button" id="effortRow">Effort Medium</button>
  </div>
  <div role="menu" id="effortMenu" hidden>
    <button role="menuitemradio" type="button">Low</button>
    <button role="menuitemradio" type="button">Medium Recommended</button>
    <button role="menuitemradio" type="button">High</button>
    <button role="menuitemradio" type="button">Extra</button>
    <button role="menuitemradio" type="button">Max 4× or more usage</button>
  </div>
</div>
<script>
(function () {
  var curModel = 'Sonnet 5.6', curEffort = 'Medium';
  var opener = document.getElementById('opener');
  var more = document.getElementById('more');
  var mm = document.getElementById('modelMenu');
  var em = document.getElementById('effortMenu');
  window.__taps = [];
  function sync() { opener.setAttribute('aria-label', 'Model: ' + curModel + ' ' + curEffort); opener.textContent = curModel; }
  function closeAll() { mm.hidden = true; em.hidden = true; }
  more.addEventListener('click', function () { window.__taps.push('more'); document.body.dataset.moreClicked = '1'; });
  opener.addEventListener('click', function () { closeAll(); mm.hidden = false; window.__taps.push('opener'); });
  document.getElementById('effortRow').addEventListener('click', function () { mm.hidden = true; em.hidden = false; window.__taps.push('effort-row'); });
  mm.querySelectorAll('[data-model]').forEach(function (b) {
    b.addEventListener('click', function () { curModel = b.dataset.model; sync(); closeAll(); window.__taps.push('model:' + curModel); });
  });
  em.querySelectorAll('button').forEach(function (b) {
    b.addEventListener('click', function () { curEffort = b.textContent.trim(); sync(); closeAll(); window.__taps.push('effort:' + curEffort); });
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeAll(); window.__taps.push('esc'); } });
  sync();
})();
</script></body></html>`);
        return;
      }
      if (pathname === '/api/organizations') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify([{ uuid: 'org-test', name: 'Test Org' }]));
        return;
      }
      if (pathname === '/api/organizations/org-test/chat_conversations') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify([{ uuid: '99999999-9999-4999-8999-999999999999' }, { uuid: '12345678-1234-1234-1234-456789012345' }]));
        return;
      }
      if (pathname === '/api/organizations/org-test/chat_conversations/12345678-1234-1234-1234-456789012346') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          name: 'Markdown reply',
          chat_messages: [
            { sender: 'human', created_at: '2026-01-01T00:00:00Z', content: [{ type: 'text', text: 'how do I build it' }] },
            {
              sender: 'assistant', created_at: '2026-01-01T00:00:01Z',
              text: 'Paste this:\n\ue056\npowershell\npowershell -File build.ps1',
              content: [
                { type: 'text', text: 'Paste this:\n```powershell\npowershell -File build.ps1\n```' },
              ],
            },
          ],
        }));
        return;
      }
      if (pathname === '/api/organizations/org-test/chat_conversations/12345678-1234-1234-1234-456789012345') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          name: 'Zombie game',
          chat_messages: [
            { sender: 'human', created_at: '2026-01-01T00:00:00Z', content: [{ type: 'text', text: 'make a game' }] },
            {
              sender: 'assistant', created_at: '2026-01-01T00:00:01Z',
              content: [
                { type: 'text', text: 'Here is your game.' },
                { type: 'tool_use', name: 'create_file', input: { path: '/mnt/user-data/outputs/zombie.html', file_text: '<!doctype html><h1>Zombie</h1>' } },
                { type: 'tool_use', name: 'create_file', input: { path: '/mnt/skills/public/design.md', file_text: '# not an output' } },
                { type: 'tool_use', name: 'Artifact', input: { action: 'publish', file_path: '/mnt/user-data/outputs/zombie.html', title: 'Zombie Game' } },
              ],
            },
          ],
        }));
        return;
      }
      let mode = 'new';
      if (req.url.startsWith('/limited2')) mode = 'limited2';
      else if (req.url.startsWith('/limited')) mode = 'limited';
      else if (req.url.startsWith('/chat/')) mode = 'chat';
      else if (req.url.startsWith('/login')) mode = 'login';
      const withButton = req.url.includes('btn=1');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml(mode, withButton));
    });
    srv.listen(TEST_PORT, '127.0.0.1', () => resolve(srv));
  });
}

const assert = (cond, msg) => {
  if (!cond) { console.error('  FAIL: ' + msg); process.exitCode = 1; throw new Error(msg); }
  console.log('  ok: ' + msg);
};

(async () => {
  const srv = await startTestServer();
  let port = null;
  try {
    console.log('Launching test Chrome (background/headless, like the app)...');
    port = await cdp.launchProfile(tmpProfile, DEBUG_PORT, `http://127.0.0.1:${TEST_PORT}/new`, { hidden: true });
    await cdp.sleep(1500);
    const pages = await cdp.listPages(port);
    const target = pages.find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    assert(!!target, 'test page target found');

    // 1a. typeAndSubmit on /new (no send button -> Enter fallback) + streamReply
    console.log('Test: typeAndSubmit (Enter fallback) + streamReply');
    const handoff = '[Continuation handoff]\nThe previous account hit its usage limit.\n\n<transcript>\nUser: hello\n\nAssistant: hi there\n</transcript>';
    const sent = await claude.typeAndSubmit(port, target, handoff);
    console.log('  result:', JSON.stringify({ ok: sent.ok, method: sent.method, reason: sent.reason, before: sent.before }));
    assert(sent.ok, 'typeAndSubmit reports success');
    const posted = await cdp.evalInPage(port, target, 'window.__sent');
    assert(typeof posted === 'string' && posted.includes('[Continuation handoff]') && posted.includes('User: hello'), 'message text arrived intact');
    const url1 = await cdp.evalInPage(port, target, 'location.pathname');
    assert(/^\/chat\//.test(url1), 'page navigated to a chat URL after send');

    // Snapshot for the second send: stale `before` from the first send would show
    // an already-existing assistant message, so streamReply must only trust new ones.
    const updates = [];
    const stream = await claude.streamReply(port, target, sent.before, { timeoutMs: 15000, onUpdate: (t, st) => updates.push([t, st]) });
    console.log('  stream:', JSON.stringify({ ok: stream.ok, reason: stream.reason, text: stream.text, updates: updates.length }));
    assert(stream.ok, 'streamReply completed');
    assert(/Sure, continuing/.test(stream.text || ''), 'streamed reply text captured');
    assert(updates.length >= 2, 'got incremental updates (' + updates.length + ')');

    // 1b. typeAndSubmit with a real Send button (click path)
    console.log('Test: typeAndSubmit (Send button click) + streamReply');
    await cdp.send(port, target, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/new?btn=1` });
    await cdp.sleep(1000);
    const t2 = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const sent2 = await claude.typeAndSubmit(port, t2, 'second message please');
    console.log('  result:', JSON.stringify({ ok: sent2.ok, method: sent2.method, reason: sent2.reason }));
    assert(sent2.ok, 'typeAndSubmit (button) reports success');
    assert(/^button/.test(sent2.method || ''), 'used the Send button (got ' + sent2.method + ')');
    const stream2 = await claude.streamReply(port, t2, sent2.before, { timeoutMs: 15000 });
    assert(stream2.ok && /Sure, continuing/.test(stream2.text || ''), 'streamReply completed for second send');

    // 1c. attachment upload (DOM.setFileInputFiles) + empty-text submit
    console.log('Test: typeAndSubmit with attachments (photo + txt, no text)');
    await cdp.send(port, target, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/new?btn=1` });
    await cdp.sleep(1000);
    const tu = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const filesDir = path.join(os.tmpdir(), 'switcher-mock-files-' + Date.now());
    fs.mkdirSync(filesDir, { recursive: true });
    const pngFile = path.join(filesDir, 'test-photo.png');
    const txtFile = path.join(filesDir, 'notes.txt');
    fs.writeFileSync(pngFile, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
    fs.writeFileSync(txtFile, 'hello attachment\nsecond line\n');
    const prog = [];
    const upSent = await claude.typeAndSubmit(port, tu, '', { files: [pngFile, txtFile], onProgress: (p) => prog.push(p.done + '/' + p.total) });
    console.log('  result:', JSON.stringify({ ok: upSent.ok, method: upSent.method, reason: upSent.reason, progress: prog }));
    assert(upSent.ok, 'attachment-only send reports success');
    const sentFiles = await cdp.evalInPage(port, tu, 'window.__sentFiles');
    assert(Array.isArray(sentFiles) && sentFiles.join(',') === 'test-photo.png,notes.txt', 'both files reached the page: ' + JSON.stringify(sentFiles));
    assert(prog.includes('2/2'), 'upload progress reached 2/2');
    const streamUp = await claude.streamReply(port, tu, upSent.before, { timeoutMs: 15000 });
    assert(streamUp.ok && /Sure, continuing/.test(streamUp.text || ''), 'streamReply completed after attachment send');
    try { fs.rmSync(filesDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }

    // 1d. multi-block assistant turn (preamble + tool phase + final answer)
    console.log('Test: streamReply joins multi-block assistant turns');
    await cdp.send(port, target, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/new?btn=1&multi=1` });
    await cdp.sleep(1000);
    const tm = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const sentM = await claude.typeAndSubmit(port, tm, 'Please inspect the attached file and answer.');
    assert(sentM.ok, 'typeAndSubmit on multi-block page reports success');
    const upM = [];
    const streamM = await claude.streamReply(port, tm, sentM.before, { timeoutMs: 15000, onUpdate: (t) => upM.push(t) });
    console.log('  multi stream:', JSON.stringify({ ok: streamM.ok, reason: streamM.reason, text: streamM.text }));
    assert(streamM.ok, 'streamReply completed on multi-block turn');
    assert(/Preamble block\./.test(streamM.text || '') && /Final answer block\./.test(streamM.text || ''), 'both reply blocks captured');
    assert((streamM.text || '').indexOf('Preamble block.') < (streamM.text || '').indexOf('Final answer block.'), 'blocks joined in order');

    // 2. DOM fallback transcript scrape on /chat page
    console.log('Test: scrapeTranscript (DOM fallback)');
    await cdp.send(port, t2, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/chat/12345678-1234-1234-1234-123456789012` });
    await cdp.sleep(1000);
    const t3 = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const tr = await claude.scrapeTranscript(port, t3);
    assert(tr.source === 'dom' && tr.messages.length >= 2, 'scraped messages from DOM (' + tr.messages.length + ')');
    assert(tr.messages[0].role === 'user' && tr.messages[0].text === 'hello', 'first message user/hello');
    assert(tr.messages[1].role === 'assistant' && tr.messages[1].text === 'hi there', 'second message assistant/hi there');

    console.log('Test: scrapeTranscript prefers markdown content blocks over flat API text');
    await cdp.send(port, t3, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/chat/12345678-1234-1234-1234-456789012346` });
    await cdp.sleep(800);
    const tMd = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const trMd = await claude.scrapeTranscript(port, tMd);
    assert(trMd.source === 'api', 'markdown scrape reads the chat API');
    const mdReply = trMd.messages[trMd.messages.length - 1];
    assert(/```powershell/.test(mdReply.text) && /powershell -File build\.ps1/.test(mdReply.text), 'fenced code block survives in reply markdown');
    assert(!/[\uE000-\uF8FF]/.test(mdReply.text) && !/[\uE000-\uF8FF]/.test(mdReply.flat || ''), 'private-use icon glyphs stripped from text');
    const lastMd = await claude.fetchLastReplyText(port, tMd);
    assert(lastMd && /```powershell/.test(lastMd.text), 'fetchLastReplyText returns the markdown reply');

    console.log('Test: fetchArtifacts (files Claude writes in chat)');
    await cdp.send(port, t3, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/chat/12345678-1234-1234-1234-456789012345` });
    await cdp.sleep(800);
    const tArt = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const arts = await claude.fetchArtifacts(port, tArt);
    console.log('  result:', JSON.stringify({ chatId: arts.chatId, groups: (arts.groups || []).map((g) => ({ head: g.head, files: g.artifacts.map((a) => a.name) })) }));
    assert(arts.chatId === '12345678-1234-1234-1234-456789012345', 'artifact chat id matches the page URL');
    assert(arts.groups.length === 1, 'one artifact group for one assistant turn');
    assert(arts.groups[0].artifacts.length === 1, 'only the published output file is selected (skills file skipped)');
    assert(arts.groups[0].artifacts[0].name === 'zombie.html' && arts.groups[0].artifacts[0].title === 'Zombie Game', 'artifact name + published title kept');
    assert(arts.groups[0].artifacts[0].mime === 'text/html' && /<h1>Zombie<\/h1>/.test(arts.groups[0].artifacts[0].text), 'artifact body + mime captured');
    assert(arts.groups[0].head === 'Here is your game.', 'assistant prose kept on the group for message matching');
    assert(arts.groups[0].chatId === '12345678-1234-1234-1234-456789012345', 'group carries its own chat id');
    await cdp.send(port, tArt, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/new` });
    await cdp.sleep(700);
    const tNew = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const bare = await claude.fetchArtifacts(port, tNew);
    assert(bare.groups.length === 0 && !bare.chatId, 'on /new without scanRecent nothing is fetched');
    const recent = await claude.fetchArtifacts(port, tNew, { scanRecent: true });
    console.log('  recent scan:', JSON.stringify({ chatId: recent.chatId, groups: recent.groups.map((g) => ({ chatId: g.chatId, files: g.artifacts.map((a) => a.name) })) }));
    assert(!recent.chatId && recent.groups.length === 1 && recent.groups[0].artifacts[0].name === 'zombie.html' && recent.groups[0].chatId === '12345678-1234-1234-1234-456789012345', 'recent-chat scan recovers artifacts on /new via the list endpoint');

    // 3. limit detection
    console.log('Test: detect (limited)');
    await cdp.send(port, t3, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/limited` });
    await cdp.sleep(1000);
    const t4 = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const det = await claude.detect(port, t4);
    assert(det.state === 'limited', 'detect returns limited (got ' + det.state + ')');
    assert(/Resets at 5/.test(det.text), 'reset text captured: ' + det.detail);
    const { parseReset } = require('../src/handoff');
    assert(!!parseReset(det.text), 'reset time parsed from detection text');

    // 3b. free-tier limit dialog ("free messages return tomorrow at 4:00 AM")
    console.log('Test: detect (limited free-tier dialog)');
    await cdp.send(port, t4, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/limited2` });
    await cdp.sleep(1000);
    const t4b = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const det2b = await claude.detect(port, t4b);
    assert(det2b.state === 'limited', 'detect returns limited on free-tier dialog (got ' + det2b.state + ')');
    assert(/return tomorrow at 4:00 AM/i.test(det2b.text), 'free-tier reset text captured: ' + det2b.detail);
    const reset2b = parseReset(det2b.text);
    const exp2b = new Date(); exp2b.setDate(exp2b.getDate() + 1); exp2b.setHours(4, 0, 0, 0);
    assert(!!reset2b && reset2b.getTime() === exp2b.getTime(), 'tomorrow 4:00 AM parsed: ' + (reset2b && reset2b.toString()));

    // 4. ok state + composer ready
    console.log('Test: ready / ok');
    await cdp.send(port, t4b, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/new` });
    await cdp.sleep(1000);
    const t5 = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const rdy = await claude.waitReady(port, t5, 5000);
    assert(rdy.ready === true, 'composer is ready on /new');
    const det2 = await claude.detect(port, t5);
    assert(det2.state === 'ok', 'detect returns ok on clean page');

    // 5. login detection
    console.log('Test: detect (login)');
    await cdp.send(port, t5, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/login` });
    await cdp.sleep(800);
    const t6 = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    const det3 = await claude.detect(port, t6);
    assert(det3.state === 'login', 'detect returns login on /login (got ' + det3.state + ')');

    console.log('Test: applyPreferences picks the Effort row, not the options decoy');
    await cdp.send(port, t6, 'Page.navigate', { url: `http://127.0.0.1:${TEST_PORT}/prefs` });
    await cdp.sleep(800);
    const tPrefs = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}/prefs`));
    const prefOne = await claude.applyPreferences(port, tPrefs, 'Opus 5.6', 'Extra');
    console.log('  apply Opus 5.6 Extra ->', JSON.stringify(prefOne));
    const prefsState = async () => JSON.parse(await cdp.evalInPage(port, tPrefs, 'JSON.stringify({ label: document.getElementById("opener").getAttribute("aria-label"), taps: window.__taps.slice(), more: document.body.dataset.moreClicked || "", menuHidden: document.getElementById("modelMenu").hidden && document.getElementById("effortMenu").hidden })'));
    const ps1 = await prefsState();
    console.log('  state:', JSON.stringify(ps1));
    assert(prefOne.ok, 'applyPreferences skipped the decoy and succeeded (got ' + JSON.stringify(prefOne) + ')');
    assert(ps1.label === 'Model: Opus 5.6 Extra', 'model and effort both applied (label: ' + ps1.label + ')');
    assert(!ps1.more && !ps1.taps.includes('more'), 'the "More options for ... effort level" button was never clicked');
    assert(ps1.menuHidden, 'menus are closed after a successful apply');
    const prefTwo = await claude.applyPreferences(port, tPrefs, 'Sonnet 5.6', 'Ultra');
    console.log('  apply Sonnet 5.6 Ultra ->', JSON.stringify(prefTwo));
    const ps2 = await prefsState();
    console.log('  state:', JSON.stringify(ps2));
    assert(!prefTwo.ok && /Requested effort unavailable/.test(prefTwo.reason || ''), 'unknown effort returns the clear unavailable reason');
    assert(ps2.label === 'Model: Sonnet 5.6 Extra' && ps2.menuHidden, 'a failed effort lookup still closes the menu and leaves effort unchanged');

    console.log('\nALL MOCK TESTS PASSED');
  } catch (e) {
    console.error('TEST ERROR:', e.message);
    process.exitCode = 1;
  } finally {
    try { if (port) await cdp.closeBrowser(port); } catch { /* ignore */ }
    srv.close();
    await cdp.sleep(500);
    try { fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch { /* ignore */ }
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  }
})();

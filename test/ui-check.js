'use strict';
// Dev-only visual/UI smoke check for the custom chat window. Run: node test/ui-check.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const cdp = require('../src/cdp');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'switcher-ui-data-' + Date.now());
const PROFILE = path.join(os.tmpdir(), 'switcher-ui-profile-' + Date.now());
const DL_DIR = path.join(os.tmpdir(), 'switcher-ui-dl-' + Date.now());
const PORT = 8795;
const DEBUG = 9456;

const A1 = '11111111111111111111111111111111';
const A2 = '22222222222222222222222222222222';
const A3 = '33333333333333333333333333333333';

const accounts = [
  { Id: A1, Name: 'Main', Email: 'sigmaboit@yahoo.com', Type: 'claude', CreatedAt: new Date().toISOString(), LastUsedAt: new Date().toISOString(), Status: 'expired', LimitedUntil: null, LastLimitDetail: '', Port: null },
  { Id: A2, Name: 'Backup', Email: 'backup@gmail.com', Type: 'google', CreatedAt: new Date().toISOString(), LastUsedAt: new Date().toISOString(), Status: 'ready', LimitedUntil: null, LastLimitDetail: '', Port: null },
  { Id: A3, Name: 'Work', Email: 'work@company.com', Type: 'claude', CreatedAt: new Date().toISOString(), LastUsedAt: null, Status: 'expired', LimitedUntil: null, LastLimitDetail: 'Sign-in required', Port: null },
];
const ART_ID = 'abcdef0123456789abcd';
const ART_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>Artifact Test</title></head><body><h1>Artifact Test</h1><script>document.body.dataset.ran="1";</script></body></html>';
const conversation = {
  messages: [
    { id: 'm1', role: 'user', text: 'Hey, can you help me refactor the upload endpoint in server.js to stream files instead of buffering them in memory?', ts: Date.now() - 600000 },
    { id: 'm2', role: 'assistant', text: 'Sure — here is the plan:\n\n1. Replace multer memory storage with a streaming pass-through.\n2. Pipe the request straight into the S3 upload.\n3. Clean up partial uploads if the client disconnects.\n\nWant me to start with the route handler?', ts: Date.now() - 580000, accountName: 'Main', streaming: false },
    { id: 'm3', role: 'user', text: 'Also make sure errors come back as JSON instead of HTML.', ts: Date.now() - 300000 },
    { id: 'm4', role: 'system', text: 'Switched to Backup — Main is out of usage. The conversation carries over with your next message.', ts: Date.now() - 200000 },
    { id: 'm5', role: 'assistant', text: 'Done. The upload route now streams the file, returns { error } JSON on every failure path, and aborts the S3 upload when the request closes.', ts: Date.now() - 180000, accountName: 'Backup', streaming: false,
      artifacts: [{ id: ART_ID, name: 'artifact-test.html', title: 'Artifact Test', mime: 'text/html', size: Buffer.byteLength(ART_HTML), kind: 'html' }] },
  ],
};
const config = { autoSwitch: true, checkIntervalMs: 2500, cooldownMinutes: 300, handoffChars: 30000, currentId: A1, downloadDir: DL_DIR, uiSounds: false, doneSound: 'off' };

(async () => {
  fs.mkdirSync(DATA, { recursive: true });
  const write = (n, d) => fs.writeFileSync(path.join(DATA, n), JSON.stringify(d, null, 2));
  write('accounts.json', accounts);
  write('conversation.json', conversation);
  write('switcher-config.json', config);
  fs.mkdirSync(path.join(DATA, 'artifacts', ART_ID), { recursive: true });
  fs.writeFileSync(path.join(DATA, 'artifacts', ART_ID, 'gate'), ART_HTML, 'utf8');

  const srv = spawn(process.execPath, [path.join(ROOT, 'src', 'main.js'), '--no-shell'], {
    env: { ...process.env, SWITCHER_DATA_DIR: DATA, SWITCHER_PORT: String(PORT), SWITCHER_ALLOW_LOCAL_DOWNLOAD: '1' },
    stdio: 'ignore',
    windowsHide: true,
  });

  let port = null;
  try {
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`); if (r.ok) break; } catch (e) { /* wait */ }
      await cdp.sleep(250);
    }
    // Keep the seeded accounts stable (no claude.ai browser launches): Main starts expired.
    await fetch(`http://127.0.0.1:${PORT}/api/accounts/${A1}/reset`, { method: 'POST' });

    port = await cdp.launchProfile(PROFILE, DEBUG, `http://127.0.0.1:${PORT}/`, { hidden: true });
    await cdp.sleep(2000);
    const page = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${PORT}/`));
    const evalIn = (expr) => cdp.evalInPage(port, page, expr);

    // Emulate the app window size for screenshots.
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    let id = 1; const pending = new Map();
    ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } });
    const call = (method, params = {}) => new Promise((r) => { const i = id++; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    // Some CI runners report reduced motion at the OS/browser level, which
    // intentionally turns off animations, ripples and the switch portal. This
    // suite checks those visuals, so emulate the standard desktop setting.
    await call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    });
    await call('Emulation.setDeviceMetricsOverride', { width: 1240, height: 860, deviceScaleFactor: 1, mobile: false });
    // Reload so load-time feature checks (ripples) observe the emulated media.
    await call('Page.reload', { ignoreCache: true });
    await cdp.sleep(2500);
    const shot = async (name) => {
      const s = await call('Page.captureScreenshot', { format: 'png' });
      const file = path.join(os.tmpdir(), name);
      fs.writeFileSync(file, Buffer.from(s.data, 'base64'));
      console.log('saved', file);
    };

    console.log('accounts rendered:', await evalIn('document.querySelectorAll(".acc").length'));
    console.log('messages rendered:', await evalIn('document.querySelectorAll("#thread .msg").length'));
    console.log('title:', await evalIn('document.querySelector("#chatTitle").textContent'));
    console.log('status:', await evalIn('document.querySelector("#topPill").textContent'));
    console.log('composer placeholder:', await evalIn('document.querySelector("#input").placeholder'));
    console.log('media query ok:', await evalIn('window.innerWidth + "x" + window.innerHeight'));
    await shot('switcher-chat.png');

    // ---------------- attachments API + composer checks
    const base = `http://127.0.0.1:${PORT}`;
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const TXT = Buffer.from('hello from the attachment test\nsecond line\n', 'utf8');
    const realMp4 = path.join(os.tmpdir(), 'cas-media', 'test-video.mp4');
    const hasRealMp4 = fs.existsSync(realMp4) && fs.statSync(realMp4).size > 10000;
    const MP4 = hasRealMp4 ? fs.readFileSync(realMp4) : Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(2048, 7)]);
    const upload = async (name, type, buf) => {
      const r = await fetch(`${base}/api/uploads?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: buf,
      });
      let j = null; try { j = await r.json(); } catch (e) { /* ignore */ }
      return { status: r.status, j };
    };
    const upPng = await upload('photo test.png', 'image/png', PNG);
    console.log('upload png:', JSON.stringify(upPng));
    if (upPng.status !== 200 || !upPng.j.ok || upPng.j.kind !== 'image' || upPng.j.size !== PNG.length || upPng.j.name !== 'photo test.png') throw new Error('png upload failed');
    const upTxt = await upload('notes.txt', 'text/plain', TXT);
    console.log('upload txt:', JSON.stringify(upTxt));
    if (upTxt.status !== 200 || upTxt.j.kind !== 'file') throw new Error('txt upload failed');
    const upMp4 = await upload('clip.mp4', 'video/mp4', MP4);
    if (upMp4.status !== 200 || upMp4.j.kind !== 'video') throw new Error('mp4 upload failed');
    // A real (tiny, silent) WAV so Chrome loads metadata in the custom audio player.
    const wavSamples = 4000, wavRate = 8000;
    const WAV = Buffer.alloc(44 + wavSamples);
    WAV.write('RIFF', 0); WAV.writeUInt32LE(36 + wavSamples, 4); WAV.write('WAVE', 8);
    WAV.write('fmt ', 12); WAV.writeUInt32LE(16, 16); WAV.writeUInt16LE(1, 20); WAV.writeUInt16LE(1, 22);
    WAV.writeUInt32LE(wavRate, 24); WAV.writeUInt32LE(wavRate, 28); WAV.writeUInt16LE(1, 32); WAV.writeUInt16LE(8, 34);
    WAV.write('data', 36); WAV.writeUInt32LE(wavSamples, 40); WAV.fill(128, 44);
    const upWav = await upload('voice clip.wav', 'audio/wav', WAV);
    if (upWav.status !== 200 || upWav.j.kind !== 'audio') throw new Error('wav upload failed');

    const full = await fetch(`${base}/api/uploads/${upPng.j.id}`);
    const fullBuf = Buffer.from(await full.arrayBuffer());
    console.log('get full:', full.status, full.headers.get('content-type'), fullBuf.length);
    if (full.status !== 200 || full.headers.get('content-type') !== 'image/png' || fullBuf.length !== PNG.length) throw new Error('full attachment fetch failed');
    if (full.headers.get('x-content-type-options') !== 'nosniff') throw new Error('missing nosniff header');
    const part = await fetch(`${base}/api/uploads/${upMp4.j.id}`, { headers: { Range: 'bytes=0-9' } });
    const partBuf = Buffer.from(await part.arrayBuffer());
    console.log('range:', part.status, part.headers.get('content-range'), partBuf.length);
    if (part.status !== 206 || part.headers.get('content-range') !== `bytes 0-9/${MP4.length}` || partBuf.length !== 10) throw new Error('range fetch failed');
    const badRange = await fetch(`${base}/api/uploads/${upTxt.j.id}`, { headers: { Range: 'bytes=999999-' } });
    if (badRange.status !== 416) throw new Error('bad range should be 416 (got ' + badRange.status + ')');
    const del = await fetch(`${base}/api/uploads/${upTxt.j.id}`, { method: 'DELETE' });
    if (del.status !== 200) throw new Error('delete unreferenced upload failed');
    const gone = await fetch(`${base}/api/uploads/${upTxt.j.id}`);
    if (gone.status !== 404) throw new Error('deleted upload should be 404');
    const badSend = await fetch(`${base}/api/chat/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x', attachments: ['deadbeefdeadbeefdeadbeef'] }) });
    const badSendJ = await badSend.json();
    console.log('send unknown attachment:', badSend.status, JSON.stringify(badSendJ));
    if (badSend.status !== 400 || !/no longer available/i.test(badSendJ.error || '')) throw new Error('unknown attachment should be rejected');
    // ---------------- artifacts (files Claude writes in chat)
    const artCard = await evalIn('JSON.stringify(Array.from(document.querySelectorAll(".artifact-card")).map((c) => ({ title: c.querySelector(".artifact-name").textContent, meta: c.querySelector(".artifact-meta").textContent, btns: Array.from(c.querySelectorAll("button")).map((b) => b.textContent) })))');
    console.log('artifact cards:', artCard);
    const artCards = JSON.parse(artCard);
    if (artCards.length !== 1 || artCards[0].title !== 'Artifact Test' || artCards[0].btns.join(',') !== 'Open,Save') throw new Error('artifact card did not render on the assistant reply');
    const artApi = await fetch(`${base}/api/artifact?id=${ART_ID}`);
    const artJ = await artApi.json();
    console.log('artifact api:', artApi.status, artJ.name, artJ.mime, artJ.size, artJ.previewUrl);
    if (artApi.status !== 200 || artJ.name !== 'artifact-test.html' || artJ.mime !== 'text/html' || artJ.text !== ART_HTML || !/^http:\/\/127\.0\.0\.1:\d+\/a\/[a-f0-9]{20}\/$/.test(artJ.previewUrl || '')) throw new Error('artifact api response wrong');
    const preview = await fetch(artJ.previewUrl);
    const previewText = await preview.text();
    if (preview.status !== 200 || !/text\/html/.test(preview.headers.get('content-type') || '') || previewText !== ART_HTML) throw new Error('artifact preview host did not serve the html');
    const artBad = await fetch(`${base}/api/artifact?id=../../etc/passwd`);
    if (artBad.status !== 404) throw new Error('invalid artifact id should be 404');
    const artMissing = await fetch(`${base}/api/artifact?id=00000000000000000000`);
    if (artMissing.status !== 404) throw new Error('unknown artifact id should be 404');
    await evalIn('Array.from(document.querySelectorAll(".artifact-card button")).find((b) => b.textContent === "Save").click(); "save clicked"');
    let savedArt = null;
    for (let i = 0; i < 40; i++) {
      await cdp.sleep(150);
      const savedPath = path.join(DL_DIR, 'artifact-test.html');
      if (fs.existsSync(savedPath) && fs.readFileSync(savedPath, 'utf8') === ART_HTML) { savedArt = ART_HTML; break; }
    }
    if (savedArt !== ART_HTML) throw new Error('Save button did not write the artifact into the download folder');
    const dockBefore = JSON.parse(await evalIn('JSON.stringify((() => { const d = document.querySelector("#artifactDock"); return { hidden: d.hidden, hasOverlay: !!document.querySelector("#artifactOverlay") }; })())'));
    if (!dockBefore.hidden || dockBefore.hasOverlay) throw new Error('artifact sidebar should start closed and replace the old modal overlay');
    await evalIn('document.querySelector(".artifact-card button").click(); "opened"');
    await cdp.sleep(900);
    const artOpen = JSON.parse(await evalIn('JSON.stringify((() => { const d = document.querySelector("#artifactDock"); const c = document.querySelector("#chatCol"); const fr = d.querySelector("iframe"); const m = document.querySelector("main"); const dr = d.getBoundingClientRect(); const cr = c.getBoundingClientRect(); const mr = m.getBoundingClientRect(); const card = document.querySelector(".artifact-card"); return { open: !d.hidden, title: document.querySelector("#artifactTitle").textContent, src: fr && fr.src, w: fr ? fr.getBoundingClientRect().width : 0, h: fr ? fr.getBoundingClientRect().height : 0, ext: !document.querySelector("#artifactExternal").hidden, sideBySide: dr.left >= cr.right - 1, dockRight: Math.round(dr.right) <= Math.round(mr.right) + 1, dockH: Math.round(dr.height), mainH: Math.round(mr.height), chatW: Math.round(cr.width), chatStillVisible: !!document.querySelector(".msg.assistant") && document.querySelector(".msg.assistant").getBoundingClientRect().width > 100, activeCard: card.classList.contains("active") }; })())'));
    console.log('artifact sidebar:', JSON.stringify(artOpen));
    if (!artOpen.open || artOpen.title !== 'Artifact Test' || !artOpen.src || !artOpen.w || !artOpen.h || !artOpen.ext) throw new Error('artifact preview did not open in the sidebar');
    if (!artOpen.sideBySide || !artOpen.dockRight || artOpen.dockH !== artOpen.mainH) throw new Error('artifact sidebar should dock beside the chat column at full height: ' + JSON.stringify(artOpen));
    if (!artOpen.chatStillVisible || !artOpen.activeCard) throw new Error('chat should stay visible beside the dock and the active card marked');
    await shot('switcher-artifact.png');
    const wBefore = await evalIn('document.querySelector("#artifactDock").getBoundingClientRect().width');
    await evalIn('document.querySelector("#artifactResizer").focus(); "focused"');
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await cdp.sleep(150);
    const wAfter = await evalIn('document.querySelector("#artifactDock").getBoundingClientRect().width');
    const dockSaved = await evalIn('Number(localStorage.getItem("cas.artifactDock.width"))');
    console.log('dock resize:', JSON.stringify({ wBefore, wAfter, dockSaved }));
    if (!(wAfter > wBefore) || !(dockSaved === Math.round(wAfter))) throw new Error('arrow key should resize the artifact sidebar and persist width');
    await shot('switcher-artifact-resized.png');
    await evalIn('document.querySelector("#artifactClose").focus(); "focused"');
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.sleep(400);
    const artClosed = JSON.parse(await evalIn('JSON.stringify({ open: !document.querySelector("#artifactDock").hidden, focus: document.activeElement && document.activeElement.textContent, chat: document.querySelectorAll(".msg").length })'));
    console.log('artifact closed:', JSON.stringify(artClosed));
    if (artClosed.open || artClosed.focus !== 'Open' || artClosed.chat < 2) throw new Error('Escape should close the artifact sidebar, keep the chat, and return focus');
    await evalIn('localStorage.removeItem("cas.artifactDock.width"); "cleared"');
    console.log('API attachment checks OK');

    // Composer: pick a real file through the hidden input (XHR upload -> pending chip).
    const pngPath = path.join(DATA, 'ui-upload.png');
    fs.writeFileSync(pngPath, PNG);
    const fileObj = await call('Runtime.evaluate', { expression: 'document.querySelector("#fileInput")' });
    await call('DOM.setFileInputFiles', { files: [pngPath], objectId: fileObj.result.objectId });
    let chipReady = false;
    for (let i = 0; i < 30; i++) {
      await cdp.sleep(150);
      chipReady = await evalIn('document.querySelectorAll("#pending .pchip.ready").length === 1');
      if (chipReady) break;
    }
    const chipInfo = JSON.parse(await evalIn('JSON.stringify({ chips: document.querySelectorAll("#pending .pchip").length, ready: document.querySelectorAll("#pending .pchip.ready").length, name: (document.querySelector("#pending .pname") || {}).textContent || "", id: (document.querySelector("#pending .pchip") || {dataset:{}}).dataset.id || "", sendDisabled: document.querySelector("#sendBtn").disabled, inputVal: document.querySelector("#input").value })'));
    console.log('pending chip:', JSON.stringify(chipInfo));
    if (!chipReady || chipInfo.name !== 'ui-upload.png' || !chipInfo.id || chipInfo.sendDisabled !== false) throw new Error('pending attachment chip not ready / send not enabled');
    await shot('switcher-attachment-pending.png');
    const chipId = chipInfo.id;
    await evalIn('document.querySelector("#pending .premove").click()');
    await cdp.sleep(500);
    if (await evalIn('document.querySelectorAll("#pending .pchip").length !== 0')) throw new Error('pending chip not removed');
    if (await evalIn('document.querySelector("#sendBtn").disabled !== true')) throw new Error('send should be disabled with empty composer');
    const rmCheck = await fetch(`${base}/api/uploads/${chipId}`);
    if (rmCheck.status !== 404) throw new Error('removed pending upload still on server (status ' + rmCheck.status + ')');
    console.log('Composer pending/remove checks OK');

    // Render a message with image + video + audio attachments (client-side state injection).
    const st = await (await fetch(`${base}/api/state`)).json();
    st.conversation = [
      { id: 'mtest1', role: 'user', text: '', ts: Date.now(), attachments: [{ id: upPng.j.id, name: 'photo test.png', mime: 'image/png', size: PNG.length, kind: 'image' }] },
      { id: 'mtest2', role: 'user', text: 'Watch this clip and read the notes', ts: Date.now(), attachments: [{ id: upMp4.j.id, name: 'clip.mp4', mime: 'video/mp4', size: MP4.length, kind: 'video' }] },
      { id: 'mtest3', role: 'user', text: '', ts: Date.now(), attachments: [{ id: upWav.j.id, name: 'voice clip.wav', mime: 'audio/wav', size: WAV.length, kind: 'audio' }] },
    ];
    const inj = await call('Runtime.evaluate', { expression: `(function(){ if (!window.__origOnState) { window.__origOnState = onState; onState = function(s){ if (window.__holdState) return; window.__origOnState(s); }; } window.__holdState = true; window.__origOnState(${JSON.stringify(st)}); })()` });
    if (inj.exceptionDetails) throw new Error('state injection failed: ' + JSON.stringify((inj.exceptionDetails.exception && inj.exceptionDetails.exception.description) || inj.exceptionDetails.text));
    await cdp.sleep(1400);
    const rendered = JSON.parse(await evalIn(`JSON.stringify({
      msgs: document.querySelectorAll("#thread .msg").length,
      imgs: document.querySelectorAll("#thread .att-img").length,
      imgOk: (document.querySelector("#thread .att-img") || {}).naturalWidth || 0,
      vids: document.querySelectorAll("#thread .cmp-video").length,
      auds: document.querySelectorAll("#thread .cmp-audio").length,
      nativeControls: document.querySelectorAll('#thread video[controls], #thread audio[controls]').length,
      mediaBtns: document.querySelectorAll('#thread .cmp-video .cmp-btn, #thread .cmp-audio .cmp-btn').length,
      scrubs: document.querySelectorAll('#thread .cmp-scrub[role="slider"]').length,
      onlyAtts: document.querySelectorAll("#thread .bubble.only-atts").length,
      title: document.querySelector("#chatTitle").textContent,
    })`));
    console.log('attachment render:', JSON.stringify(rendered), 'realMp4:', hasRealMp4);
    // The placeholder MP4 used when no local test-video.mp4 exists is not
    // decodable, so the browser falls back to a file card and there is no
    // custom video transport to assert on CI machines without the fixture.
    const vidOk = hasRealMp4 ? rendered.vids === 1 : rendered.vids === 0;
    if (rendered.msgs !== 3 || rendered.imgs !== 1 || !vidOk || rendered.auds !== 1 || rendered.onlyAtts !== 2) throw new Error('attachment message rendering failed');
    if (rendered.nativeControls !== 0) throw new Error('native media controls leaked into the chat: ' + JSON.stringify(rendered));
    const wantScrubs = hasRealMp4 ? 2 : 1;
    const minBtns = hasRealMp4 ? 3 : 1;
    if (rendered.scrubs !== wantScrubs || rendered.mediaBtns < minBtns) throw new Error('custom media transport missing: ' + JSON.stringify(rendered));
    if (rendered.title !== 'photo test.png') throw new Error('attachment-only chat title wrong: ' + rendered.title);
    await shot('switcher-attachment-message.png');
    // put the real conversation back
    const st2 = await (await fetch(`${base}/api/state`)).json();
    await call('Runtime.evaluate', { expression: `window.__holdState = false; onState(${JSON.stringify(st2)})` });
    await cdp.sleep(300);
    console.log('Attachment render checks OK');

    // Images Claude shares while working: thumbnails render as progress and
    // clicking opens the lightbox where a click toggles full-size zoom.
    const CIMG_ID = '0123456789abcdef0123';
    fs.mkdirSync(path.join(DATA, 'claude-images'), { recursive: true });
    fs.writeFileSync(path.join(DATA, 'claude-images', CIMG_ID + '.png'), PNG);
    const cimgRes = await fetch(`${base}/api/claude-images/${CIMG_ID}.png`);
    if (cimgRes.status !== 200 || cimgRes.headers.get('content-type') !== 'image/png') throw new Error('claude image route failed: ' + cimgRes.status);
    const st4 = JSON.parse(JSON.stringify(st2));
    st4.conversation = [
      { id: 'm_cimg_u', role: 'user', text: 'take a screenshot while you work', ts: Date.now() },
      { id: 'm_cimg_a', role: 'assistant', text: '', ts: Date.now(), accountName: 'Main', streaming: true,
        images: [{ id: CIMG_ID, name: 'progress.png', mime: 'image/png', size: PNG.length, kind: 'image', url: `/api/claude-images/${CIMG_ID}.png` }] },
    ];
    const inj4 = await call('Runtime.evaluate', { expression: `(function(){ window.__holdState = true; window.__origOnState(${JSON.stringify(st4)}); })()` });
    if (inj4.exceptionDetails) throw new Error('claude image state injection failed');
    await cdp.sleep(900);
    const cimgUi = JSON.parse(await evalIn(`JSON.stringify({
      thumbs: document.querySelectorAll('#thread .cimgs .cimg').length,
      working: document.querySelectorAll('#thread .cimgs.working').length,
      tag: (document.querySelector('#thread .cimgs-tag') || {}).textContent || '',
      loaded: (document.querySelector('#thread .cimg-img') || {}).naturalWidth || 0,
    })`));
    if (cimgUi.thumbs !== 1 || cimgUi.working !== 1 || !/while working/.test(cimgUi.tag) || !cimgUi.loaded) throw new Error('claude progress images not rendered: ' + JSON.stringify(cimgUi));
    await evalIn(`document.querySelector('#thread .cimg').click()`);
    await cdp.sleep(350);
    const lb1 = JSON.parse(await evalIn(`JSON.stringify({ show: document.querySelector('#lightbox').classList.contains('show'), zoomed: document.querySelector('#lightbox').classList.contains('zoomed'), src: document.querySelector('#lightboxImg').getAttribute('src') || '' })`));
    if (!lb1.show || lb1.zoomed || !/claude-images/.test(lb1.src)) throw new Error('lightbox did not open fitted: ' + JSON.stringify(lb1));
    await evalIn(`document.querySelector('#lightboxImg').click()`);
    await cdp.sleep(200);
    const lb2 = JSON.parse(await evalIn(`JSON.stringify({ zoomed: document.querySelector('#lightbox').classList.contains('zoomed'), imgZoomed: document.querySelector('#lightboxImg').classList.contains('zoomed'), w: document.querySelector('#lightboxImg').getBoundingClientRect().width })`));
    if (!lb2.zoomed || !lb2.imgZoomed || !(lb2.w > 0)) throw new Error('lightbox did not zoom in: ' + JSON.stringify(lb2));
    await evalIn(`document.querySelector('#lightboxImg').click()`);
    await cdp.sleep(200);
    if (await evalIn(`document.querySelector('#lightbox').classList.contains('zoomed')`)) throw new Error('lightbox did not shrink back');
    await evalIn(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await cdp.sleep(250);
    if (await evalIn(`document.querySelector('#lightbox').classList.contains('show')`)) throw new Error('Escape did not close lightbox');
    await shot('switcher-claude-images.png');
    await call('Runtime.evaluate', { expression: `window.__holdState = false; onState(${JSON.stringify(st2)})` });
    await cdp.sleep(300);
    console.log('Claude progress image checks OK');

    // Downloads: reply with code blocks, an HTML page, markdown file links and a
    // raw URL gets one-click chips plus a "Download reply" button, and clicking
    // them saves the real files into the configured download folder.
    const replyText = [
      'Here is everything you asked for.',
      '',
      '```js',
      'console.log("hi from claude");',
      '```',
      '',
      '```',
      '<!doctype html><html><body><h1>Standalone page</h1></body></html>',
      '```',
      '',
      'Grab [notes.pdf](' + base + '/api/ping) or [clip.mp4](' + base + '/api/ping?clip=1).',
      'Direct link: ' + base + '/archive.zip',
    ].join('\n');
    const st3 = JSON.parse(JSON.stringify(st2));
    st3.conversation = [
      { id: 'm_dl_u', role: 'user', text: 'make me files', ts: Date.now() },
      { id: 'm_dl_a', role: 'assistant', text: replyText, ts: Date.now(), accountName: 'Main' },
    ];
    const inj3 = await call('Runtime.evaluate', { expression: `(function(){ window.__holdState = true; window.__origOnState(${JSON.stringify(st3)}); })()` });
    if (inj3.exceptionDetails) throw new Error('download state injection failed');
    await cdp.sleep(900);
    const dlUi = JSON.parse(await evalIn(`JSON.stringify({
      chips: Array.from(document.querySelectorAll('#thread .dl-chip')).map((b) => b.textContent.trim()),
      replyBtn: Array.from(document.querySelectorAll('#thread .reply-dl')).map((b) => b.textContent.trim()),
      msgCount: document.querySelectorAll('#thread .msg').length,
    })`));
    console.log('download ui:', JSON.stringify(dlUi));
    const wantChips = ['claude-code-1.js', 'claude-page-2.html', 'notes.pdf', 'clip.mp4', 'archive.zip'];
    if (dlUi.chips.join('|') !== wantChips.join('|')) throw new Error('download chips mismatch: ' + JSON.stringify(dlUi.chips));
    if (dlUi.replyBtn.length !== 1 || dlUi.replyBtn[0] !== 'Download reply') throw new Error('reply download button missing');
    await shot('switcher-downloads.png');
    // Click every chip + the reply button, waiting for each toast to say it saved.
    const clickAndWait = async (selector, needle) => {
      const before = await evalIn('document.querySelector("#toast").textContent');
      await evalIn(`document.querySelector(${JSON.stringify(selector)}).click()`);
      let t = null;
      for (let i = 0; i < 50; i++) {
        await cdp.sleep(100);
        const now = JSON.parse(await evalIn('JSON.stringify({ t: document.querySelector("#toast").textContent, err: document.querySelector("#toast").classList.contains("err") })'));
        if (now.t !== before || now.err) { t = now; break; }
        if (!before && now.t) { t = now; break; }
      }
      if (!t) throw new Error('no toast after clicking ' + selector);
      if (t.err && needle && t.t.indexOf(needle) < 0) throw new Error('download failed for ' + selector + ': ' + t.t);
      if (needle && t.t.indexOf(needle) < 0) throw new Error('unexpected toast for ' + selector + ': ' + t.t);
      if (/could not|failed|error|too large/i.test(t.t)) throw new Error('download error for ' + selector + ': ' + t.t);
      await cdp.sleep(350);
    };
    await clickAndWait('#thread .dl-chip', 'claude-code-1.js');
    await evalIn(`document.querySelectorAll('#thread .dl-chip')[1].click()`);
    await cdp.sleep(700);
    await evalIn(`document.querySelectorAll('#thread .dl-chip')[2].click()`);
    await cdp.sleep(700);
    await evalIn(`document.querySelectorAll('#thread .dl-chip')[3].click()`);
    await cdp.sleep(700);
    await evalIn(`document.querySelector('#thread .reply-dl').click()`);
    await cdp.sleep(900);
    const dlFiles = fs.existsSync(DL_DIR) ? fs.readdirSync(DL_DIR).sort() : [];
    console.log('saved downloads:', JSON.stringify(dlFiles));
    const expectFiles = ['claude-code-1.js', 'claude-page-2.html', 'claude-reply.txt', 'clip.mp4', 'notes.pdf'];
    for (const f of expectFiles) {
      if (!dlFiles.includes(f)) throw new Error('missing downloaded file: ' + f + ' (have ' + dlFiles.join(', ') + ')');
    }
    const jsSaved = fs.readFileSync(path.join(DL_DIR, 'claude-code-1.js'), 'utf8');
    if (jsSaved !== 'console.log("hi from claude");') throw new Error('code file content wrong: ' + jsSaved);
    const htmlSaved = fs.readFileSync(path.join(DL_DIR, 'claude-page-2.html'), 'utf8');
    if (!htmlSaved.includes('Standalone page') || !htmlSaved.startsWith('<!doctype html>')) throw new Error('html file content wrong');
    const replySaved = fs.readFileSync(path.join(DL_DIR, 'claude-reply.txt'), 'utf8');
    if (replySaved !== replyText) throw new Error('reply file content wrong');
    const pdfSaved = fs.readFileSync(path.join(DL_DIR, 'notes.pdf'), 'utf8');
    if (!/"app"/.test(pdfSaved)) throw new Error('url file content wrong: ' + pdfSaved.slice(0, 80));
    // Second click of a code chip must not overwrite the first file.
    await evalIn(`document.querySelectorAll('#thread .dl-chip')[0].click()`);
    await cdp.sleep(800);
    const dlFiles2 = fs.readdirSync(DL_DIR).sort();
    if (dlFiles2.filter((f) => /^claude-code-1( \(\d+\))?\.js$/.test(f)).length !== 2) throw new Error('chip re-download did not save a numbered copy: ' + dlFiles2.join(', '));
    await call('Runtime.evaluate', { expression: `window.__holdState = false; onState(${JSON.stringify(st2)})` });
    await cdp.sleep(300);
    console.log('Downloads checks OK');

    // Resilience: a transient fetch failure is retried automatically instead
    // of surfacing "Failed to fetch"; a lasting outage gets a clear message.
    const retryOut = JSON.parse(await evalIn(`(async () => {
      const of = window.fetch;
      let n = 0;
      window.fetch = function (...a) {
        if (n++ < 2) return Promise.reject(new TypeError('Failed to fetch'));
        return of.apply(this, a);
      };
      let ok = null, err = '';
      try { ok = await api('GET', '/api/ping', null, { retries: 2, retryDelay: 20 }); }
      catch (e) { err = e.message; }
      let finalErr = '';
      window.fetch = function () { return Promise.reject(new TypeError('Failed to fetch')); };
      try { await api('POST', '/api/chat/send', { text: 'x' }, { retries: 0 }); }
      catch (e) { finalErr = e.message; }
      window.fetch = of;
      return JSON.stringify({ ok, err, finalErr, attempts: n });
    })()`));
    console.log('api retry:', JSON.stringify(retryOut), 'raw attempts:', retryOut.attempts);
    if (!retryOut.ok || !retryOut.ok.app) throw new Error('transient fetch failure was not retried: ' + JSON.stringify(retryOut));
    if (/Failed to fetch/i.test(retryOut.finalErr) || !/Connection to the app blipped/i.test(retryOut.finalErr)) throw new Error('connection error message is not clear: ' + retryOut.finalErr);

    // Notice rail: renders account-switch / limit notifications with reset time.
    const noticeState = JSON.parse(JSON.stringify(st2));
    noticeState.notice = { id: 987654, kind: 'switched', title: 'Main is out of usage — switched to Backup', body: 'Out until 9:30 PM. Handoff sent to a fresh chat on Backup.', at: Date.now() };
    await evalIn(`(function(){ window.__holdState = true; (window.__origOnState || onState)(${JSON.stringify(noticeState)}); })()`);
    await cdp.sleep(250);
    const noticeUi = JSON.parse(await evalIn(`JSON.stringify({
      hidden: document.querySelector('#noticeRail').hidden,
      cls: document.querySelector('#noticeRail').className,
      title: document.querySelector('#noticeTitle').textContent,
      body: document.querySelector('#noticeBody').textContent,
      ico: !!document.querySelector('#noticeIco .ic'),
    })`));
    console.log('notice rail:', JSON.stringify(noticeUi));
    if (noticeUi.hidden || !/switched/.test(noticeUi.cls) || !/Main is out of usage/.test(noticeUi.title) || !/Out until 9:30 PM/.test(noticeUi.body) || !noticeUi.ico) throw new Error('notice rail did not render: ' + JSON.stringify(noticeUi));
    await shot('switcher-notice.png');
    await evalIn(`document.querySelector('#noticeClose').click()`);
    await cdp.sleep(150);
    if (!(await evalIn(`document.querySelector('#noticeRail').hidden`))) throw new Error('notice rail did not dismiss');
    await evalIn(`(function(){ seenNoticeId = 0; window.__holdState = false; (window.__origOnState || onState)(${JSON.stringify(st2)}); })()`);
    await cdp.sleep(250);

    // Glass theme: frosted panels over the desktop wallpaper / glossy fallback.
    const setGlass = await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ themePreset: 'glass', themeAccent: 'auto' }) });
    if (!setGlass.ok) throw new Error('could not switch to glass theme');
    await cdp.sleep(900);
    const glassUi = JSON.parse(await evalIn(`JSON.stringify({
      cls: document.documentElement.classList.contains('theme-glass'),
      roomBg: document.querySelector('#room').style.backgroundImage,
      sideBg: getComputedStyle(document.querySelector('.sidebar')).backgroundColor,
      sideBlur: getComputedStyle(document.querySelector('.sidebar')).backdropFilter || getComputedStyle(document.querySelector('.sidebar')).webkitBackdropFilter,
      mainBg: getComputedStyle(document.querySelector('.main')).backgroundColor,
      mainBlur: getComputedStyle(document.querySelector('.main')).backdropFilter || getComputedStyle(document.querySelector('.main')).webkitBackdropFilter,
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      presets: Array.from(document.querySelectorAll('#bgPresets .swatch')).map((b) => b.dataset.preset),
    })`));
    console.log('glass ui:', JSON.stringify(glassUi));
    if (!glassUi.cls) throw new Error('glass theme class missing');
    if (!/blur\(/.test(glassUi.sideBlur) || !/blur\(/.test(glassUi.mainBlur)) throw new Error('glass panels have no glass filter: ' + JSON.stringify(glassUi));
    const glassPx = (v) => Math.max(0, ...Array.from(String(v).matchAll(/blur\(([\d.]+)px\)/g), (m) => Number(m[1])));
    console.log('glass blur px:', glassPx(glassUi.sideBlur), glassPx(glassUi.mainBlur));
    if (glassPx(glassUi.sideBlur) > 2 || glassPx(glassUi.mainBlur) > 2) throw new Error('glass blur is too heavy (should stay nearly sharp, <= 2px): ' + JSON.stringify(glassUi));
    if (!/translucent|rgba\(/.test(glassUi.sideBg) && !/rgba\(/.test(glassUi.sideBg)) throw new Error('sidebar in glass mode is not translucent: ' + glassUi.sideBg);
    if (!/wallpaper|gradient/.test(glassUi.roomBg)) throw new Error('glass background has neither wallpaper nor glossy fallback: ' + glassUi.roomBg);
    if (!glassUi.presets.includes('glass') || glassUi.presets[0] !== 'white') throw new Error('glass preset missing from settings: ' + glassUi.presets.join(','));
    await shot('switcher-glass.png');
    await evalIn('document.querySelector("#settingsBtn").click()');
    await cdp.sleep(500);
    await shot('switcher-glass-settings.png');
    await evalIn('document.querySelector("#setCancel").click()');
    await cdp.sleep(200);
    await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ themePreset: 'white', themeAccent: 'auto' }) });
    await cdp.sleep(700);
    if (await evalIn(`document.documentElement.classList.contains('theme-glass')`)) throw new Error('glass theme class stuck after leaving glass');
    console.log('Glass + retry + notice checks OK');

    // open settings modal
    await evalIn('document.querySelector("#settingsBtn").click()');
    await cdp.sleep(300);
    await shot('switcher-settings.png');
    console.log('settings open:', await evalIn('document.querySelector("#setOverlay").classList.contains("show")'));
    // Settings layout: section headings and the footer buttons must line up with
    // the card column, not hug the modal's left/right edge; the header close
    // shares the same right inset as Save.
    const setGeo = JSON.parse(await evalIn(`JSON.stringify((function () {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const m = r('.settings-modal');
      const sw = r('#bgPresets');
      const close = r('#setClose'), cancel = r('#setCancel'), save = r('#saveSettings');
      return {
        over: document.querySelector('#setOverlay').classList.contains('show'),
        modalL: Math.round(m.left), modalR: Math.round(m.right),
        headL: Math.round(r('.settings-modal .set-head').left), headR: Math.round(r('.settings-modal .set-head').right),
        swL: Math.round(sw.left), swR: Math.round(sw.right),
        titlesL: Array.from(document.querySelectorAll('.settings-modal .section-title')).map((e) => Math.round(e.getBoundingClientRect().left)),
        closeL: Math.round(close.left), closeR: Math.round(close.right),
        cancelL: Math.round(cancel.left), cancelR: Math.round(cancel.right),
        saveL: Math.round(save.left), saveR: Math.round(save.right),
        actL: Math.round(r('.settings-modal .modal-actions').left), actR: Math.round(r('.settings-modal .modal-actions').right),
      };
    })())`));
    console.log('settings geometry:', JSON.stringify(setGeo));
    if (!setGeo.over) throw new Error('settings modal not open');
    if (setGeo.titlesL.some((x) => Math.abs(x - setGeo.swL) > 1)) throw new Error('settings section titles misaligned: ' + JSON.stringify(setGeo));
    if (Math.abs(setGeo.cancelL - setGeo.swL) > 1) throw new Error('footer Close misaligned: ' + JSON.stringify(setGeo));
    if (Math.abs(setGeo.saveR - setGeo.swR) > 1) throw new Error('Save settings misaligned: ' + JSON.stringify(setGeo));
    if (Math.abs(setGeo.closeR - setGeo.swR) > 1) throw new Error('header Close misaligned: ' + JSON.stringify(setGeo));
    // The modal's scrollbar takes the last ~10px of its width, so the header's
    // right edge sits one 22px inset past the card column, same as its left.
    if (Math.abs((setGeo.swL - setGeo.headL) - 22) > 1 || Math.abs((setGeo.headR - setGeo.swR) - 22) > 1 || Math.abs(setGeo.headL - setGeo.modalL) > 1) {
      throw new Error('settings header padding/inset wrong: ' + JSON.stringify(setGeo));
    }
    await evalIn('document.querySelector("#setCancel").click()');
    await cdp.sleep(200);

    // Model menu: full Claude roster + all effort levels, and scrolling the
    // long list must not close the menu.
    await evalIn('document.querySelector("#modelBtn").click()');
    await cdp.sleep(300);
    const modelUi = JSON.parse(await evalIn(`JSON.stringify((function () {
      const m = document.querySelector('#modelMenu');
      const vals = (s) => Array.from(document.querySelectorAll(s + ' .cs-opt')).map((o) => o.dataset.value);
      const b = document.querySelector('#modelBtn').getBoundingClientRect();
      const mr = m.getBoundingClientRect();
      return {
        open: !m.hidden, models: vals('#modelSelect'), efforts: vals('#effortSelect'),
        top: Math.round(mr.top), bottom: Math.round(mr.bottom), vh: window.innerHeight,
        btnTop: Math.round(b.top), btnBottom: Math.round(b.bottom),
      };
    })())`));
    console.log('model menu:', JSON.stringify(modelUi));
    const wantModels = ['default', 'Sonnet 5.6', 'Fable 5.2', 'Opus 5.6', 'Haiku 5.5', 'Fable 5.1', 'Fable 5', 'Opus 5.5', 'Opus 5', 'Opus 4.8', 'Opus 4.7', 'Opus 4.6', 'Opus 4.3', 'Opus 3', 'Sonnet 5.5', 'Sonnet 5'];
    if (!modelUi.open || JSON.stringify(modelUi.models) !== JSON.stringify(wantModels)) throw new Error('model roster mismatch: ' + JSON.stringify(modelUi.models));
    if (JSON.stringify(modelUi.efforts) !== JSON.stringify(['default', 'Low', 'Medium', 'High', 'Extra', 'Max'])) throw new Error('effort list mismatch: ' + JSON.stringify(modelUi.efforts));
    if (modelUi.top < 0 || modelUi.bottom > modelUi.vh) throw new Error('model menu leaves the viewport: ' + JSON.stringify(modelUi));
    await evalIn('document.querySelector("#modelSelect .cs-trigger").click()');
    await cdp.sleep(350);
    const listState = JSON.parse(await evalIn(`(function () {
      const l = document.querySelector('#modelSelect .cs-list');
      const before = !l.hidden && !document.querySelector('#modelMenu').hidden;
      l.scrollTop = 140;
      return JSON.stringify({ before, scrollH: l.scrollHeight, clientH: l.clientHeight });
    })()`));
    await cdp.sleep(300);
    const afterScroll = JSON.parse(await evalIn(`JSON.stringify((function () {
      const l = document.querySelector('#modelSelect .cs-list');
      const m = document.querySelector('#modelMenu');
      return { menuOpen: !m.hidden, listOpen: !l.hidden, scrollTop: l.scrollTop, top: Math.round(m.getBoundingClientRect().top), bottom: Math.round(m.getBoundingClientRect().bottom), vh: window.innerHeight };
    })())`));
    console.log('model list scroll:', JSON.stringify({ listState, afterScroll }));
    if (!listState.before || listState.scrollH <= listState.clientH) throw new Error('model list did not expand into a scrollable list');
    if (!afterScroll.menuOpen || !afterScroll.listOpen || afterScroll.scrollTop <= 0) throw new Error('scrolling the model list closed the menu: ' + JSON.stringify(afterScroll));
    if (afterScroll.top < 0 || afterScroll.bottom > afterScroll.vh) throw new Error('expanded model menu leaves the viewport: ' + JSON.stringify(afterScroll));
    await evalIn('document.querySelector("#modelClose").click()');
    await cdp.sleep(200);
    if (!(await evalIn('document.querySelector("#modelMenu").hidden'))) throw new Error('model menu close button did not close it');
    await evalIn('document.querySelector("#modelBtn").click()');
    await cdp.sleep(200);
    await evalIn('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    await cdp.sleep(200);
    if (!(await evalIn('document.querySelector("#modelMenu").hidden'))) throw new Error('Escape did not close the model menu');
    console.log('model roster + scroll checks OK');

    // open activity drawer
    await evalIn('document.querySelector("#logBtn").click()');
    await cdp.sleep(400);
    await shot('switcher-activity.png');
    console.log('drawer open:', await evalIn('document.querySelector("#logDrawer").classList.contains("open")'));
    await evalIn('document.querySelector("#logClose").click()');

    // add account modal
    await evalIn('document.querySelector("#addBtn").click()');
    await cdp.sleep(300);
    await shot('switcher-add.png');
    console.log('add modal open:', await evalIn('document.querySelector("#overlay").classList.contains("show")'));
    await evalIn('document.querySelector("#mCancel").click()');

    // new chat -> hero empty state
    await evalIn('document.querySelector("#newChatBtn").click()');
    await cdp.sleep(1000);
    console.log('after new chat, messages:', await evalIn('document.querySelectorAll("#thread .msg").length'), 'hero hidden:', await evalIn('document.querySelector("#hero").hidden'));
    await shot('switcher-empty.png');

    // Custom controls: no native selects, custom confirm dialog, custom
    // number steppers, floating tooltip and button ripples.
    const customUi = JSON.parse(await evalIn(`JSON.stringify({
      selects: document.querySelectorAll('select').length,
      triggers: document.querySelectorAll('.cs-trigger').length,
      lists: document.querySelectorAll('.cs-list').length,
      numSteppers: document.querySelectorAll('.num-stepper').length,
      numStepBtns: document.querySelectorAll('.num-step').length,
      confirmOverlay: !!document.querySelector('#confirmOverlay'),
      tip: !!document.querySelector('#casTip'),
    })`));
    console.log('custom controls:', JSON.stringify(customUi));
    if (customUi.selects !== 0) throw new Error('native <select> controls should be gone: ' + JSON.stringify(customUi));
    if (customUi.triggers !== 2 || customUi.lists !== 2 || customUi.numSteppers !== 3 || customUi.numStepBtns !== 6) {
      throw new Error('custom dropdowns/steppers missing: ' + JSON.stringify(customUi));
    }
    if (!customUi.confirmOverlay || !customUi.tip) throw new Error('custom confirm/tooltip layer missing');
    const confirmFlow = JSON.parse(await evalIn(`(async () => {
      const p1 = uiConfirm({ title: 'Remove Main?', body: 'body', confirmLabel: 'Remove account', cancelLabel: 'Keep it', danger: true });
      await new Promise((r) => setTimeout(r, 70));
      const open = document.querySelector('#confirmOverlay').classList.contains('show');
      const focused = document.activeElement && document.activeElement.id;
      const title = document.querySelector('#confirmTitle').textContent;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const escVal = await p1;
      const p2 = uiConfirm({ title: 'Remove Main?', body: 'body', confirmLabel: 'Remove account' });
      await new Promise((r) => setTimeout(r, 70));
      document.querySelector('#confirmOk').click();
      const okVal = await p2;
      return JSON.stringify({ open, focused, title, escVal, okVal, closed: !document.querySelector('#confirmOverlay').classList.contains('show') });
    })()`));
    console.log('confirm flow:', JSON.stringify(confirmFlow));
    if (!confirmFlow.open || confirmFlow.focused !== 'confirmCancel' || confirmFlow.title !== 'Remove Main?' ||
        confirmFlow.escVal !== false || confirmFlow.okVal !== true || !confirmFlow.closed) {
      throw new Error('custom confirm dialog misbehaved: ' + JSON.stringify(confirmFlow));
    }
    const micro = JSON.parse(await evalIn(`(function () {
      const tipEl = document.querySelector('#settingsBtn');
      tipEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      const tip = document.querySelector('#casTip');
      const tipShown = tip.classList.contains('show') && tip.textContent.length > 0 && !tipEl.hasAttribute('title') && tipEl.getAttribute('data-tip').length > 0;
      tipEl.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      // Hidden tooltip must never restore a native title attribute.
      const tipHidden = !tip.classList.contains('show') && !tipEl.hasAttribute('title') && tipEl.getAttribute('data-tip').length > 0;
      // No element in the app keeps a native title around for the browser's own tooltip.
      const nativeTitles = document.querySelectorAll('[title]').length;
      // Keyboard focus shows the same custom tooltip.
      tipEl.focus();
      const focusTipShown = tip.classList.contains('show');
      tipEl.blur();
      // A button that is always enabled: new-chat is intentionally disabled
      // while the server is still opening the next chat.
      const btn = document.querySelector('#settingsBtn');
      const r = btn.getBoundingClientRect();
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      const rip = !!btn.querySelector('.rip');
      // Ripples are intentionally disabled for reduced-motion or coarse-pointer
      // environments (as on some headless CI runners), matching the app.
      const rippleOn = window.matchMedia('(hover:hover) and (pointer:fine)').matches &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const stepper = document.querySelector('#sChars');
      const before = Number(stepper.value);
      stepper.closest('.num-stepper').querySelectorAll('.num-step')[1].click();
      const after = Number(stepper.value);
      stepper.value = String(before);
      return JSON.stringify({ tipShown, tipHidden, focusTipShown, nativeTitles, rip, rippleOn, stepDelta: after - before });
    })()`));
    console.log('micro-interactions:', JSON.stringify(micro));
    if (!micro.tipShown || !micro.tipHidden || (micro.rippleOn && !micro.rip) || micro.stepDelta !== 1000) {
      throw new Error('custom tooltip/ripple/stepper missing: ' + JSON.stringify(micro));
    }
    if (micro.nativeTitles !== 0) throw new Error('native title tooltips left on page: ' + micro.nativeTitles);
    if (!micro.focusTipShown) throw new Error('custom tooltip does not show on keyboard focus');
    console.log('Custom controls checks OK');

    // ---------------- custom colour picker fidelity (regression for "black turned orange")
    const hueOf = (rgb) => {
      const [r, g, b] = rgb.map((v) => v / 255);
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx === mn) return null;
      const d = mx - mn;
      let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60; if (h < 0) h += 360;
      return h;
    };
    const hueDiff = (a, b) => { if (a == null || b == null) return 180; const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
    const readTheme = async () => JSON.parse(await evalIn(`JSON.stringify((function(){
      const cs = getComputedStyle(document.documentElement);
      const g = (k) => cs.getPropertyValue(k).trim();
      const rgb = (s) => { const m = /rgba?\\(([^)]+)\\)/.exec(s); if (m) return m[1].split(',').slice(0,3).map(Number); const h = /^#([0-9a-f]{6})$/i.exec(s); if (h) { const n = parseInt(h[1],16); return [(n>>16)&255,(n>>8)&255,n&255]; } return []; };
      const roomRaw = g('--room-color');
      return { accent: g('--accent-rgb').split(',').map(Number), accentHex: g('--accent'), side: rgb(g('--side-solid')), bg: rgb(g('--bg')), room: roomRaw, roomRgb: rgb(roomRaw) };
    })())`));
    const colorCases = [
      { hex: '#000000', neutral: true }, { hex: '#ffffff', neutral: true }, { hex: '#808080', neutral: true },
      { hex: '#ff0000', hue: 0 }, { hex: '#00a651', hue: 149 }, { hex: '#0000ff', hue: 240 },
      { hex: '#ffff00', hue: 60 }, { hex: '#ff00ff', hue: 300 }, { hex: '#7a3fb0', hue: 271 },
      { hex: '#0d1322', hue: 223 }, { hex: '#2b1a12', hue: 20 },
    ];
    for (const c of colorCases) {
      const sr = await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ themePreset: 'color', themeColor: c.hex, themeAccent: 'auto' }) });
      if (!sr.ok) throw new Error('settings failed for ' + c.hex);
      await cdp.sleep(260);
      const t = await readTheme();
      console.log('theme', c.hex, JSON.stringify(t));
      const wantRgb = [(parseInt(c.hex.slice(1, 3), 16)), parseInt(c.hex.slice(3, 5), 16), parseInt(c.hex.slice(5, 7), 16)];
      if (!Array.isArray(t.roomRgb) || t.roomRgb.join(',') !== wantRgb.join(',')) throw new Error(`room colour mismatch for ${c.hex}: ${t.roomRgb} (${t.room})`);
      if (c.neutral) {
        const aSpread = Math.max(...t.accent) - Math.min(...t.accent);
        const sSpread = t.side.length ? Math.max(...t.side) - Math.min(...t.side) : 99;
        const bSpread = t.bg.length ? Math.max(...t.bg) - Math.min(...t.bg) : 99;
        if (aSpread > 3 || sSpread > 4 || bSpread > 4) throw new Error(`neutral colour ${c.hex} drifted to a hue: ${JSON.stringify(t)}`);
      } else {
        const ah = hueOf(t.accent);
        if (hueDiff(ah, c.hue) > 6) throw new Error(`accent hue drifted for ${c.hex}: got ${ah}, want ${c.hue}`);
        const sh = hueOf(t.side);
        if (sh != null && Math.max(...t.side) - Math.min(...t.side) > 12 && hueDiff(sh, c.hue) > 14) throw new Error(`surface hue drifted for ${c.hex}: got ${sh}`);
      }
    }
    console.log('custom colour fidelity checks OK');

    // Colour studio round-trips: type black -> apply -> saved + neutral UI;
    // hue slider wakes up from black; custom accent applies verbatim.
    await fetch(`${base}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ themePreset: 'white', themeAccent: 'auto' }) });
    await cdp.sleep(350);
    await evalIn('document.querySelector("#settingsBtn").click()');
    await cdp.sleep(300);
    const studioBlack = JSON.parse(await evalIn(`(async function(){
      document.querySelector('#bgColorBtn').click();
      await new Promise((r) => setTimeout(r, 120));
      const hex = document.querySelector('#csHex');
      hex.value = '#000000'; hex.dispatchEvent(new Event('input', { bubbles: true }));
      const preview = getComputedStyle(document.documentElement).getPropertyValue('--room-color').trim();
      document.querySelector('#csApply').click();
      await new Promise((r) => setTimeout(r, 650));
      return JSON.stringify({ open: !document.querySelector('#colorStudio').hidden, preview, dot: document.querySelector('#bgColorDot').style.background, hex: document.querySelector('#bgColorHex').textContent, saved: state.settings.themeColor, preset: state.settings.themePreset, accent: state.settings.themeAccent });
    })()`));
    console.log('studio black:', JSON.stringify(studioBlack));
    const afterBlack = await readTheme();
    console.log('after studio black:', JSON.stringify(afterBlack));
    if (studioBlack.open || studioBlack.saved !== '#000000' || studioBlack.preset !== 'color' || studioBlack.accent !== 'auto') throw new Error('studio black did not save: ' + JSON.stringify(studioBlack));
    if (Math.max(...afterBlack.accent) - Math.min(...afterBlack.accent) > 3) throw new Error('black background produced a coloured accent: ' + JSON.stringify(afterBlack));
    const hueWake = JSON.parse(await evalIn(`(async function(){
      document.querySelector('#bgColorBtn').click();
      await new Promise((r) => setTimeout(r, 120));
      const hex = document.querySelector('#csHex');
      hex.value = '#000000'; hex.dispatchEvent(new Event('input', { bubbles: true }));
      const hue = document.querySelector('#csHue');
      hue.value = '230'; hue.dispatchEvent(new Event('input', { bubbles: true }));
      const out = hex.value;
      document.querySelector('#csCancel').click();
      await new Promise((r) => setTimeout(r, 150));
      return JSON.stringify({ out });
    })()`));
    console.log('hue wake from black:', JSON.stringify(hueWake));
    if (hueWake.out === '#000000' || hueDiff(hueOf([parseInt(hueWake.out.slice(1,3),16), parseInt(hueWake.out.slice(3,5),16), parseInt(hueWake.out.slice(5,7),16)]), 230) > 4) throw new Error('hue slider stayed stuck on black: ' + JSON.stringify(hueWake));
    const customAccent = JSON.parse(await evalIn(`(async function(){
      document.querySelector('#accentCustom').click();
      await new Promise((r) => setTimeout(r, 120));
      const hex = document.querySelector('#csHex');
      hex.value = '#00a651'; hex.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#csApply').click();
      await new Promise((r) => setTimeout(r, 650));
      return JSON.stringify({ saved: state.settings.themeAccent, accentRgb: getComputedStyle(document.documentElement).getPropertyValue('--accent-rgb').trim(), customOn: document.querySelector('#accentCustom').classList.contains('on'), autoOn: document.querySelector('#accentRow [data-accent="auto"]').classList.contains('on') });
    })()`));
    console.log('studio custom accent:', JSON.stringify(customAccent));
    if (customAccent.saved !== '#00a651' || customAccent.accentRgb.replace(/\s+/g, '') !== '0,166,81' || !customAccent.customOn || customAccent.autoOn) throw new Error('custom accent did not round-trip: ' + JSON.stringify(customAccent));
    await evalIn('document.querySelector("#setCancel").click()');
    await cdp.sleep(200);

    // ---------------- switch portal + view transition hooks
    const baseState = await (await fetch(`${base}/api/state`)).json();
    const swState = JSON.parse(JSON.stringify(baseState));
    swState.switching = { from: A1, to: A2, stage: 'Opening Backup' };
    const swOut = JSON.parse(await evalIn(`(async function(){
      const s1 = ${JSON.stringify(swState)};
      window.__holdState = true; window.__origOnState(s1);
      await new Promise((r) => setTimeout(r, 140));
      const veil = document.querySelector('#switchVeil');
      const on = { show: veil.classList.contains('show'), from: document.querySelector('#svFrom').textContent, to: document.querySelector('#svTo').textContent, stage: document.querySelector('#svStage').textContent };
      const s2 = Object.assign({}, s1, { switching: null, currentId: ${JSON.stringify(A2)} });
      window.__origOnState(s2);
      await new Promise((r) => setTimeout(r, 120));
      const done = { done: veil.classList.contains('done'), stage: document.querySelector('#svStage').textContent, pulse: document.querySelector('#topPill').classList.contains('swap') || document.querySelector('#activeChip').classList.contains('swap') };
      await new Promise((r) => setTimeout(r, 1500));
      const hidden = !veil.classList.contains('show');
      window.__origOnState(${JSON.stringify(baseState)});
      window.__holdState = false;
      await new Promise((r) => setTimeout(r, 200));
      return JSON.stringify({ on, done, hidden });
    })()`));
    console.log('switch portal:', JSON.stringify(swOut));
    if (!swOut.on.show || swOut.on.from !== 'Main' || swOut.on.to !== 'Backup' || swOut.on.stage !== 'Opening Backup') throw new Error('switch portal did not show the switch: ' + JSON.stringify(swOut));
    if (!swOut.done.done || !/Ready/.test(swOut.done.stage) || !swOut.hidden) throw new Error('switch portal did not finish cleanly: ' + JSON.stringify(swOut));
    if (!swOut.done.pulse) throw new Error('account switch did not pulse the account pill: ' + JSON.stringify(swOut));

    // ---------------- v2.0.12: animation levels, modal focus trap, studio Escape, update badge, notice contrast
    const polish = JSON.parse(await evalIn(`(async function(){
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const st = ${JSON.stringify(baseState)};
      const withLevel = (lv) => Object.assign({}, st, { settings: Object.assign({}, st.settings, { animLevel: lv }) });
      window.__holdState = true;
      const out = {};
      window.__origOnState(withLevel('off'));
      await wait(80);
      const aura = document.querySelector('.brand-mark svg');
      out.off = { cls: document.documentElement.classList.contains('anim-off'), anim: aura ? getComputedStyle(aura).animationName : 'missing' };
      window.__origOnState(withLevel('subtle'));
      await wait(80);
      out.subtle = { cls: document.documentElement.classList.contains('anim-subtle'), off: document.documentElement.classList.contains('anim-off'), anim: aura ? getComputedStyle(aura).animationName : 'missing' };
      window.__origOnState(withLevel('full'));
      await wait(80);
      out.full = { subtle: document.documentElement.classList.contains('anim-subtle'), off: document.documentElement.classList.contains('anim-off') };

      // update badge + panel
      UPDATE_STATE.info = { ok: true, current: '2.0.12', latest: '2.0.13', updateAvailable: true, installCommand: 'irm https://example.test/install.ps1 | iex' };
      refreshUpdateUi();
      out.updateNew = { dot: !document.querySelector('#updateDot').hidden, box: !document.querySelector('#sUpdateBox').hidden, txt: document.querySelector('#sUpdateText').textContent };
      UPDATE_STATE.info = { ok: true, current: '2.0.12', latest: '2.0.12', updateAvailable: false, installCommand: 'x' };
      refreshUpdateUi();
      out.updateSame = { dot: !document.querySelector('#updateDot').hidden, box: !document.querySelector('#sUpdateBox').hidden, txt: document.querySelector('#sUpdateText').textContent };
      UPDATE_STATE.info = null; refreshUpdateUi();

      // notice icon contrast on bright vs deep accents
      const wrap = document.createElement('div');
      wrap.className = 'notice-rail'; wrap.innerHTML = '<span class="notice-ico"><svg width="14" height="14"></svg></span>';
      document.body.appendChild(wrap);
      const ico = wrap.querySelector('.notice-ico');
      applyAccentVars([255, 255, 0]);
      out.contrastBright = getComputedStyle(ico).color;
      applyAccentVars([0, 0, 255]);
      out.contrastDeep = getComputedStyle(ico).color;
      wrap.remove();

      // settings modal focus trap + studio trap + Escape closing only the studio
      document.querySelector('#settingsBtn').click();
      await wait(80);
      const setOv = document.querySelector('#setOverlay');
      const focusables = Array.from(setOv.querySelectorAll('button:not([disabled]), input:not([type=hidden]):not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')).filter((el) => !el.hidden && el.offsetParent !== null);
      const first = focusables[0], last = focusables[focusables.length - 1];
      last.focus();
      last.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      out.trapForward = document.activeElement === first;
      first.focus();
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
      out.trapBack = document.activeElement === last;
      document.querySelector('#bgColorBtn').click();
      await wait(80);
      out.studioOpen = colorStudio.open;
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      out.studioTrap = document.querySelector('#colorStudio').contains(document.activeElement);
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await wait(80);
      out.afterStudioEsc = { studioOpen: colorStudio.open, settingsOpen: setOv.classList.contains('show') };
      document.querySelector('#setCancel').click();
      await wait(80);

      window.__origOnState(st);
      window.__holdState = false;
      await wait(120);
      return JSON.stringify(out);
    })()`));
    console.log('v2.0.12 polish:', JSON.stringify(polish));
    if (!polish.off.cls || polish.off.anim !== 'none') throw new Error('animation Off did not stop ambient motion: ' + JSON.stringify(polish));
    if (!polish.subtle.cls || polish.subtle.off || polish.subtle.anim !== 'none') throw new Error('animation Subtle did not calm ambient loops: ' + JSON.stringify(polish));
    if (polish.full.subtle || polish.full.off) throw new Error('animation Full did not restore classes: ' + JSON.stringify(polish));
    if (!polish.updateNew.dot || !polish.updateNew.box || !/2\.0\.13/.test(polish.updateNew.txt)) throw new Error('update badge did not show for a newer release: ' + JSON.stringify(polish));
    if (polish.updateSame.dot || polish.updateSame.box || !/newest version/.test(polish.updateSame.txt)) throw new Error('update badge did not clear when up to date: ' + JSON.stringify(polish));
    if (polish.contrastBright !== 'rgb(24, 24, 27)') throw new Error('notice icon is not dark on a bright accent: ' + polish.contrastBright);
    if (polish.contrastDeep !== 'rgb(255, 255, 255)') throw new Error('notice icon is not white on a deep accent: ' + polish.contrastDeep);
    if (!polish.trapForward || !polish.trapBack) throw new Error('settings focus trap failed: ' + JSON.stringify(polish));
    if (!polish.studioOpen || !polish.studioTrap) throw new Error('colour studio focus trap failed: ' + JSON.stringify(polish));
    if (polish.afterStudioEsc.studioOpen || !polish.afterStudioEsc.settingsOpen) throw new Error('Escape in studio should close only the studio: ' + JSON.stringify(polish));

    // ---------------- connectors + plugins modal and slash picker
    const mcpSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let msg = null;
        try { msg = JSON.parse(raw); } catch (e) { res.writeHead(400); return res.end('bad'); }
        if (msg.id == null) { res.writeHead(202); return res.end(); }
        let result = {};
        if (msg.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'UI Test MCP', version: '1.0.0' } };
        else if (msg.method === 'tools/list') result = { tools: [{ name: 'lookup', description: 'Look something up', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      });
    });
    await new Promise((r) => mcpSrv.listen(0, '127.0.0.1', r));
    const mcpPort = mcpSrv.address().port;
    const connFlow = JSON.parse(await evalIn(`(async function(){
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await wait(100); } return null; };
      const out = {};
      const nav = document.querySelector('#navConnectors');
      nav.click();
      await wait(180);
      const ov = document.querySelector('#connOverlay');
      out.open = { show: ov.classList.contains('show'), open: CONN.open, focus: document.activeElement && document.activeElement.id, title: document.querySelector('#connTitle').textContent };
      // Add a connector and let the app list its tools.
      document.querySelector('#connAddBtn').click();
      await wait(80);
      out.formOpen = !document.querySelector('#connForm').hidden;
      document.querySelector('#connUrl').value = ${JSON.stringify('http://127.0.0.1:' + mcpPort + '/mcp')};
      document.querySelector('#connName').value = 'Test MCP';
      document.querySelector('#connSaveBtn').click();
      const card = await until(() => { const c = document.querySelector('#connList .conn-card'); return c && c.querySelector('.conn-badge.connected') ? c : null; }, 15000);
      out.connected = !!card;
      out.card = card ? {
        name: card.querySelector('.conn-name').textContent,
        badge: card.querySelector('.conn-badge').textContent,
        meta: card.querySelector('.conn-meta').textContent,
        tools: card.querySelector('.conn-tools summary') ? card.querySelector('.conn-tools summary').textContent : '',
      } : null;
      out.formClosed = document.querySelector('#connForm').hidden;
      // Edit opens prefilled; Cancel leaves the card alone.
      card.querySelector('button[data-act="edit"]').click();
      await wait(80);
      out.edit = { title: document.querySelector('#connFormTitle').textContent, url: document.querySelector('#connUrl').value, del: !document.querySelector('#connDeleteBtn').hidden };
      document.querySelector('#connCancelBtn').click();
      // Plugins tab + add form.
      document.querySelector('#connTabPlugins').click();
      await wait(80);
      out.tab = { connHidden: document.querySelector('#connPaneConnectors').hidden, plugHidden: document.querySelector('#connPanePlugins').hidden };
      document.querySelector('#plugAddBtn').click();
      await wait(80);
      document.querySelector('#plugCmd').value = 'review';
      document.querySelector('#plugName').value = 'Code review';
      document.querySelector('#plugDesc').value = 'Review this code';
      document.querySelector('#plugPrompt').value = 'Review this carefully:\\n\\n{{args}}';
      document.querySelector('#plugSaveBtn').click();
      const pcard = await until(() => document.querySelector('#plugList .conn-card'), 8000);
      out.plugCard = pcard ? { name: pcard.querySelector('.conn-name').textContent, cmd: pcard.querySelector('.conn-chip.cmd').textContent } : null;
      out.counts = { c: document.querySelector('#connTabCount').textContent, p: document.querySelector('#plugTabCount').textContent, badge: document.querySelector('#navConnCount').textContent, badgeHidden: document.querySelector('#navConnCount').hidden };
      // "Use in chat" closes the modal and pre-fills the composer.
      pcard.querySelector('button[data-act="run"]').click();
      await wait(160);
      const ta = document.querySelector('#input');
      out.use = { modalClosed: !document.querySelector('#connOverlay').classList.contains('show'), value: ta.value, focused: document.activeElement === ta };
      // Slash picker: filter, Tab completes, picker closes.
      ta.value = '/re'; ta.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(80);
      const sm = document.querySelector('#slashMenu');
      out.slash = { open: !sm.hidden, items: sm.querySelectorAll('.slash-item').length, cmd: sm.querySelector('.si-cmd') ? sm.querySelector('.si-cmd').textContent : '' };
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      await wait(80);
      out.complete = { value: ta.value, hidden: sm.hidden };
      ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true }));
      // Settings "Manage" button opens the same modal and closes settings first.
      document.querySelector('#settingsBtn').click();
      await wait(220);
      out.manageBtn = !!document.querySelector('#sOpenConnectors');
      document.querySelector('#sOpenConnectors').click();
      await wait(200);
      out.manage = { conn: document.querySelector('#connOverlay').classList.contains('show'), settings: document.querySelector('#setOverlay').classList.contains('show') };
      // Escape closes the modal and returns focus to the button that opened it.
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await wait(160);
      out.esc = { closed: !document.querySelector('#connOverlay').classList.contains('show'), focus: document.activeElement && document.activeElement.id };
      ta.value = '/review check this'; ta.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(60);
      out.noMenuWithArgs = document.querySelector('#slashMenu').hidden;
      ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true }));
      return JSON.stringify(out);
    })()`));
    console.log('connectors UI:', JSON.stringify(connFlow));
    try { mcpSrv.close(); } catch (e) { /* ignore */ }
    if (!connFlow.open.show || !connFlow.open.open || connFlow.open.title !== 'Connectors & plugins') throw new Error('connectors button did not open the modal: ' + JSON.stringify(connFlow.open));
    if (!connFlow.formOpen || !connFlow.connected || !connFlow.formClosed) throw new Error('adding a connector did not connect and render a card: ' + JSON.stringify(connFlow));
    if (!connFlow.card || connFlow.card.name !== 'Test MCP' || !/Connected/.test(connFlow.card.badge) || !/UI Test MCP v1\.0\.0/.test(connFlow.card.meta) || !/1 tool/.test(connFlow.card.tools)) throw new Error('connector card details wrong: ' + JSON.stringify(connFlow.card));
    if (connFlow.edit.title !== 'Edit connector' || !/\/mcp$/.test(connFlow.edit.url) || !connFlow.edit.del) throw new Error('edit connector form not prefilled: ' + JSON.stringify(connFlow.edit));
    if (!connFlow.tab.connHidden || connFlow.tab.plugHidden) throw new Error('plugin tab did not switch panes: ' + JSON.stringify(connFlow.tab));
    if (!connFlow.plugCard || connFlow.plugCard.name !== 'Code review' || connFlow.plugCard.cmd !== '/review') throw new Error('plugin card wrong: ' + JSON.stringify(connFlow.plugCard));
    if (connFlow.counts.c !== '1' || connFlow.counts.p !== '1' || connFlow.counts.badge !== '2' || connFlow.counts.badgeHidden) throw new Error('connector/plugin counts wrong: ' + JSON.stringify(connFlow.counts));
    if (!connFlow.use.modalClosed || connFlow.use.value !== '/review ' || !connFlow.use.focused) throw new Error('Use in chat did not prefill the composer: ' + JSON.stringify(connFlow.use));
    if (!connFlow.slash.open || connFlow.slash.items !== 1 || connFlow.slash.cmd !== '/review') throw new Error('slash picker did not list the plugin: ' + JSON.stringify(connFlow.slash));
    if (connFlow.complete.value !== '/review ' || !connFlow.complete.hidden) throw new Error('Tab did not complete the slash command: ' + JSON.stringify(connFlow.complete));
    if (!connFlow.manageBtn || !connFlow.manage.conn || connFlow.manage.settings) throw new Error('Settings Manage did not open connectors over closed settings: ' + JSON.stringify(connFlow.manage));
    if (!connFlow.esc.closed || connFlow.esc.focus !== 'navConnectors') throw new Error('Escape did not close the modal and return focus: ' + JSON.stringify(connFlow.esc));
    if (!connFlow.noMenuWithArgs) throw new Error('slash picker should close once arguments are typed');
    console.log('connectors + plugins UI OK');

    // ---------------- plugins page: toolbar, Add menu, marketplace, workflows, upload
    const mktSrv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        name: 'UI Market',
        owner: { name: 'UI' },
        description: 'UI test marketplace',
        plugins: [{
          name: 'UI Pack',
          description: 'UI test bundle',
          version: '1.0.0',
          category: 'Workflows',
          commands: [{ name: 'UI plan', command: 'uiplan', description: 'Plan via UI', prompt: 'Plan this: {{args}}' }],
        }],
      }));
    });
    await new Promise((r) => mktSrv.listen(0, '127.0.0.1', r));
    const mktPort = mktSrv.address().port;
    const plugFlow = JSON.parse(await evalIn(`(async function(){
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await wait(100); } return null; };
      const out = {};
      document.querySelector('#navConnectors').click();
      await wait(180);
      document.querySelector('#connTabPlugins').click();
      await wait(150);
      out.wide = document.querySelector('#connOverlay .conn-modal').classList.contains('wide');
      out.focusOnOpen = document.activeElement && document.activeElement.id;
      // Popular plugins catalog: cards render and installing one adds a slash plugin.
      out.pop = {
        visible: !document.querySelector('#plugSecPopular').hidden,
        count: document.querySelectorAll('#popList .pop-card').length,
        first: document.querySelector('#popList .pop-card .conn-chip.cmd') ? document.querySelector('#popList .pop-card .conn-chip.cmd').textContent : '',
      };
      const commitCard = document.querySelector('#popList .pop-card[data-pop="pp-commit"]');
      if (commitCard) commitCard.querySelector('button[data-pact="install"]').click();
      const commitDone = await until(() => { const c = document.querySelector('#popList .pop-card[data-pop="pp-commit"]'); return c && c.querySelector('.wf-done') ? c : null; }, 10000);
      out.popInstall = {
        done: commitDone ? commitDone.querySelector('.wf-done').textContent : '',
        btn: commitDone ? commitDone.querySelector('button[data-pact="install"]').textContent : '',
        disabled: !!(commitDone && commitDone.querySelector('button[data-pact="install"]').disabled),
        pluginCard: !!Array.from(document.querySelectorAll('#plugList .conn-card')).find((c) => c.querySelector('.conn-chip.cmd') && c.querySelector('.conn-chip.cmd').textContent === '/commit'),
      };
      // Add menu opens, lists five actions, Escape closes only the menu.
      document.querySelector('#plugAddMenuBtn').click();
      await wait(70);
      out.menu = {
        open: !document.querySelector('#plugAddMenu').hidden,
        expanded: document.querySelector('#plugAddMenuBtn').getAttribute('aria-expanded'),
        items: Array.from(document.querySelectorAll('#plugAddMenu button[data-add]')).map((b) => b.dataset.add + ':' + b.querySelector('b').textContent),
      };
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await wait(100);
      out.menuEsc = {
        menuHidden: document.querySelector('#plugAddMenu').hidden,
        modalOpen: CONN.open,
        focus: document.activeElement && document.activeElement.id,
      };
      // Add marketplace: bad URL shows an inline error, a direct URL loads the card.
      document.querySelector('#plugAddMenuBtn').click();
      await wait(60);
      document.querySelector('#plugAddMenu button[data-add="marketplace"]').click();
      await wait(90);
      out.mktForm = { visible: !document.querySelector('#mktForm').hidden, menuHidden: document.querySelector('#plugAddMenu').hidden, focus: document.activeElement && document.activeElement.id };
      document.querySelector('#mktRepo').value = 'not a repo';
      document.querySelector('#mktSaveBtn').click();
      await until(() => document.querySelector('#mktFormErr').textContent.length > 0, 5000);
      out.mktErr = document.querySelector('#mktFormErr').textContent;
      // The form takes GitHub repos; cancel it and register this local fixture
      // through the direct-URL API variant instead (the GitHub path is covered
      // by test/plugins-check.js).
      document.querySelector('#mktCancelBtn').click();
      await wait(80);
      out.mktFormClosed = document.querySelector('#mktForm').hidden;
      const addRes = await fetch('/api/marketplaces', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:${mktPort}/marketplace.json' }) });
      out.mktApi = addRes.status;
      const mktCard = await until(() => document.querySelector('#mktList .mkt-card'), 10000);
      out.mktAdd = {
        card: !!mktCard,
        formClosed: document.querySelector('#mktForm').hidden,
        name: mktCard ? mktCard.querySelector('.mkt-name').textContent : '',
        plugins: mktCard ? mktCard.querySelectorAll('.mkt-plugin').length : 0,
        installLabel: mktCard && mktCard.querySelector('button[data-mact="install"]') ? mktCard.querySelector('button[data-mact="install"]').textContent : '',
      };
      if (mktCard) mktCard.querySelector('button[data-mact="install"]').click();
      const uiPlug = await until(() => Array.from(document.querySelectorAll('#plugList .conn-card')).find((c) => c.querySelector('.conn-chip.cmd') && c.querySelector('.conn-chip.cmd').textContent === '/uiplan'), 12000);
      await wait(200);
      const mktCard2 = document.querySelector('#mktList .mkt-card');
      out.mktInstall = {
        pluginCard: !!uiPlug,
        pluginName: uiPlug ? uiPlug.querySelector('.conn-name').textContent : '',
        chip: mktCard2 && mktCard2.querySelector('.mp-chip.on') ? mktCard2.querySelector('.mp-chip.on').textContent : '',
        button: mktCard2 && mktCard2.querySelector('button[data-mact="install"]') ? mktCard2.querySelector('button[data-mact="install"]').textContent : '',
        cmds: mktCard2 && mktCard2.querySelector('.mp-cmds') ? mktCard2.querySelector('.mp-cmds').textContent : '',
      };
      // Workflows filter: shows workflow cards; the release pack installs /changelog.
      document.querySelector('#plugFilters button[data-filter="workflows"]').click();
      await wait(110);
      out.wfFilter = {
        plugHidden: document.querySelector('#plugSecPlugins').hidden,
        popHidden: document.querySelector('#plugSecPopular').hidden,
        mktHidden: document.querySelector('#plugSecMarketplaces').hidden,
        wfHidden: document.querySelector('#plugSecWorkflows').hidden,
        cards: document.querySelectorAll('#wfList .wf-card').length,
      };
      const relCard = document.querySelector('#wfList .wf-card[data-wf="wf-release"]');
      if (relCard) relCard.querySelector('button[data-wact="install"]').click();
      const wfDone = await until(() => { const c = document.querySelector('#wfList .wf-card[data-wf="wf-release"]'); return c && c.querySelector('.wf-done') ? c : null; }, 10000);
      out.wfAdd = {
        done: wfDone ? wfDone.querySelector('.wf-done').textContent : '',
        btn: wfDone ? wfDone.querySelector('button[data-wact="install"]').textContent : '',
      };
      // Back to All: /changelog is now a plugin card.
      document.querySelector('#plugFilters button[data-filter="all"]').click();
      await wait(110);
      out.wfPlugin = !!Array.from(document.querySelectorAll('#plugList .conn-card')).find((c) => c.querySelector('.conn-chip.cmd') && c.querySelector('.conn-chip.cmd').textContent === '/changelog');
      // Search with no hits shows the empty state; clearing restores cards.
      const search = document.querySelector('#plugSearch');
      search.value = 'zzzz-nothing';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(90);
      out.searchMiss = { cards: document.querySelectorAll('#plugList .conn-card').length, noneShown: !document.querySelector('#plugNoResults').hidden, clearShown: !document.querySelector('#plugSearchClear').hidden };
      document.querySelector('#plugSearchClear').click();
      await wait(90);
      out.searchClear = { cards: document.querySelectorAll('#plugList .conn-card').length, noneHidden: document.querySelector('#plugNoResults').hidden, value: search.value };
      // Live directory search: fake the search endpoint, verify Directory cards
      // appear for a miss in the local lists, empty local sections hide, and
      // clearing brings them back.
      const realFetch = window.fetch;
      window.fetch = function (u, o) {
        const s = String(u);
        const jsonRes = (j) => Promise.resolve(new Response(JSON.stringify(j), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        if (s.indexOf('/api/plugins/search?') === 0) {
          const q = decodeURIComponent((s.split('q=')[1] || '')).toLowerCase();
          if (q === 'google drive') return jsonRes({ ok: true, query: q, connectors: [{ name: 'Google Drive', description: 'Search, read, and upload files instantly', url: 'https://drivemcp.googleapis.com/mcp/v1', iconUrl: location.origin + '/favicon.ico', author: 'Google', verified: true, installed: false }], plugins: [] });
          if (q === 'caveman') return jsonRes({ ok: true, query: q, connectors: [], plugins: [{ name: 'caveman', description: 'Talk like caveman', repo: 'JuliusBrussee/caveman', repoUrl: 'https://github.com/JuliusBrussee/caveman', verified: false, from: 'Community', installed: false }] });
          return jsonRes({ ok: true, query: q, connectors: [], plugins: [] });
        }
        if (s === '/api/plugins/search/connectors/install' && o && o.body) {
          const b = JSON.parse(o.body);
          return jsonRes({ ok: true, alreadyInstalled: false, connector: { id: 'c_fake000000', name: b.name, tools: [] }, connectors: [] });
        }
        return realFetch.apply(this, arguments);
      };
      search.value = 'google drive';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(480);
      const dirCard = document.querySelector('#dirConnList .dir-card');
      out.dirSearch = {
        shown: !document.querySelector('#plugSecDirectory').hidden,
        connCards: document.querySelectorAll('#dirConnList .dir-card').length,
        plugCards: document.querySelectorAll('#dirPlugList .dir-card').length,
        name: dirCard ? dirCard.querySelector('.wf-name').textContent : '',
        img: dirCard && dirCard.querySelector('.tile-img') ? dirCard.querySelector('.tile-img').getAttribute('src') : '',
        sub: dirCard ? dirCard.querySelector('.dir-sub').textContent : '',
        installBtn: dirCard ? dirCard.querySelector('button[data-iact="connector"]').textContent : '',
        popHidden: document.querySelector('#plugSecPopular').hidden,
        noneHidden: document.querySelector('#plugNoResults').hidden,
      };
      search.value = 'caveman';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(480);
      const dirPlug = document.querySelector('#dirPlugList .dir-card');
      out.dirPlugin = {
        connCards: document.querySelectorAll('#dirConnList .dir-card').length,
        plugCards: document.querySelectorAll('#dirPlugList .dir-card').length,
        name: dirPlug ? dirPlug.querySelector('.wf-name').textContent : '',
        badge: dirPlug ? dirPlug.querySelector('.dir-badge').textContent : '',
        plugSecHidden: document.querySelector('#plugSecPlugins').hidden,
        noneHidden: document.querySelector('#plugNoResults').hidden,
      };
      search.value = 'google drive';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await wait(480);
      const installDirBtn = document.querySelector('#dirConnList button[data-iact="connector"]');
      if (installDirBtn) installDirBtn.click();
      await wait(260);
      out.dirInstall = { toast: document.querySelector('#toast').textContent, shown: document.querySelector('#toast').classList.contains('show') };
      window.fetch = realFetch;
      document.querySelector('#plugSearchClear').click();
      await wait(100);
      out.dirCleared = { hidden: document.querySelector('#plugSecDirectory').hidden, cards: document.querySelectorAll('#plugList .conn-card').length, popHidden: document.querySelector('#plugSecPopular').hidden };
      out.dirArt = document.querySelectorAll('#plugList .media-tile.art svg').length;
      out.popArt = document.querySelectorAll('#popList .media-tile.art svg').length;
      // Category chip filters the plugin cards.
      const catChip = document.querySelector('#plugCats button[data-cat="Workflows"]');
      if (catChip) catChip.click();
      await wait(90);
      const catChipNow = document.querySelector('#plugCats button[data-cat="Workflows"]');
      out.cat = {
        chipOn: !!(catChipNow && catChipNow.classList.contains('on')),
        cmds: Array.from(document.querySelectorAll('#plugList .conn-card .conn-chip.cmd')).map((c) => c.textContent),
      };
      const clearCat = document.querySelector('#plugCatClear');
      if (clearCat && !clearCat.hidden) clearCat.click();
      await wait(90);
      // Add menu -> Add custom connector switches to the connector tab and opens the form.
      document.querySelector('#plugAddMenuBtn').click();
      await wait(60);
      document.querySelector('#plugAddMenu button[data-add="connector"]').click();
      await wait(120);
      out.connItem = {
        connPane: !document.querySelector('#connPaneConnectors').hidden,
        formOpen: !document.querySelector('#connForm').hidden,
        title: document.querySelector('#connFormTitle').textContent,
      };
      document.querySelector('#connCancelBtn').click();
      document.querySelector('#connTabPlugins').click();
      await wait(120);
      // Upload plugin: a markdown file with front matter imports as a slash command.
      const dt = new DataTransfer();
      dt.items.add(new File(['---\\nname: Uploaded thing\\ndescription: Imported from disk\\n---\\nDo the thing: $ARGUMENTS'], 'uploaded-thing.md', { type: 'text/markdown' }));
      const upInp = document.querySelector('#plugUploadInput');
      upInp.files = dt.files;
      upInp.dispatchEvent(new Event('change', { bubbles: true }));
      const upCard = await until(() => Array.from(document.querySelectorAll('#plugList .conn-card')).find((c) => c.querySelector('.conn-chip.cmd') && c.querySelector('.conn-chip.cmd').textContent === '/uploaded-thing'), 10000);
      out.upload = { card: !!upCard, name: upCard ? upCard.querySelector('.conn-name').textContent : '' };
      // Remove the marketplace through the confirm dialog; its plugin stays.
      const delBtn = document.querySelector('#mktList .mkt-card button[data-mact="delete"]');
      if (delBtn) delBtn.click();
      await wait(120);
      out.mktConfirm = document.querySelector('#confirmOverlay').classList.contains('show');
      const okBtn = document.querySelector('#confirmOk');
      if (okBtn) okBtn.click();
      await until(() => !document.querySelector('#mktList .mkt-card'), 10000);
      await wait(180);
      out.mktRemoved = {
        cards: document.querySelectorAll('#mktList .mkt-card').length,
        emptyHint: !document.querySelector('#mktEmpty').hidden,
        pluginStill: !!Array.from(document.querySelectorAll('#plugList .conn-card')).find((c) => c.querySelector('.conn-chip.cmd') && c.querySelector('.conn-chip.cmd').textContent === '/uiplan'),
      };
      // Close the modal.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await wait(160);
      out.closed = !document.querySelector('#connOverlay').classList.contains('show');
      return JSON.stringify(out);
    })()`));
    console.log('plugins page UI:', JSON.stringify(plugFlow));
    try { mktSrv.close(); } catch (e) { /* ignore */ }
    if (!plugFlow.wide) throw new Error('plugins tab did not widen the modal: ' + JSON.stringify(plugFlow));
    if (!plugFlow.pop.visible || plugFlow.pop.count < 6 || plugFlow.pop.first !== '/commit') throw new Error('popular plugins catalog did not render: ' + JSON.stringify(plugFlow.pop));
    if (!/Added/.test(plugFlow.popInstall.done) || plugFlow.popInstall.btn !== 'Installed' || !plugFlow.popInstall.disabled || !plugFlow.popInstall.pluginCard) {
      throw new Error('popular plugin install wrong: ' + JSON.stringify(plugFlow.popInstall));
    }
    if (!plugFlow.menu.open || plugFlow.menu.expanded !== 'true' || plugFlow.menu.items.join('|') !== 'upload:Upload plugin|connector:Add custom connector|claude:Create with Claude|marketplace:Add marketplace|new:New slash plugin') {
      throw new Error('Add menu items wrong: ' + JSON.stringify(plugFlow.menu));
    }
    if (!plugFlow.menuEsc.menuHidden || !plugFlow.menuEsc.modalOpen || plugFlow.menuEsc.focus !== 'plugAddMenuBtn') throw new Error('Escape in Add menu should close only the menu: ' + JSON.stringify(plugFlow.menuEsc));
    if (!plugFlow.mktForm.visible || !plugFlow.mktForm.menuHidden || plugFlow.mktForm.focus !== 'mktRepo') throw new Error('Add marketplace form did not open: ' + JSON.stringify(plugFlow.mktForm));
    if (!/GitHub/.test(plugFlow.mktErr) || !plugFlow.mktFormClosed) throw new Error('bad marketplace URL did not show a GitHub hint: ' + JSON.stringify({ e: plugFlow.mktErr, closed: plugFlow.mktFormClosed }));
    if (plugFlow.mktApi !== 200 || !plugFlow.mktAdd.card || !plugFlow.mktAdd.formClosed || !/UI Market/.test(plugFlow.mktAdd.name) || plugFlow.mktAdd.plugins !== 1 || plugFlow.mktAdd.installLabel !== 'Install') throw new Error('marketplace card wrong: ' + JSON.stringify(plugFlow.mktAdd));
    if (!plugFlow.mktInstall.pluginCard || plugFlow.mktInstall.pluginName !== 'UI plan' || plugFlow.mktInstall.chip !== 'Installed' || plugFlow.mktInstall.button !== 'Reinstall' || !/\/uiplan/.test(plugFlow.mktInstall.cmds)) {
      throw new Error('marketplace plugin install did not land in Your plugins: ' + JSON.stringify(plugFlow.mktInstall));
    }
    if (!plugFlow.wfFilter.plugHidden || !plugFlow.wfFilter.popHidden || !plugFlow.wfFilter.mktHidden || plugFlow.wfFilter.wfHidden || plugFlow.wfFilter.cards < 4) throw new Error('workflows filter wrong: ' + JSON.stringify(plugFlow.wfFilter));
    if (!/Added/.test(plugFlow.wfAdd.done) || plugFlow.wfAdd.btn !== 'Installed' || !plugFlow.wfPlugin) throw new Error('workflow install did not add /changelog: ' + JSON.stringify(plugFlow.wfAdd));
    if (plugFlow.searchMiss.cards !== 0 || !plugFlow.searchMiss.noneShown || !plugFlow.searchMiss.clearShown || plugFlow.searchClear.cards === 0 || !plugFlow.searchClear.noneHidden || plugFlow.searchClear.value !== '') {
      throw new Error('plugin search empty state misbehaved: ' + JSON.stringify({ miss: plugFlow.searchMiss, clear: plugFlow.searchClear }));
    }
    if (!plugFlow.dirSearch.shown || plugFlow.dirSearch.connCards !== 1 || plugFlow.dirSearch.plugCards !== 0 || !/^Google Drive/.test(plugFlow.dirSearch.name) || !/Google/.test(plugFlow.dirSearch.sub) || plugFlow.dirSearch.installBtn !== 'Install' || !plugFlow.dirSearch.popHidden || !plugFlow.dirSearch.noneHidden) {
      throw new Error('directory connector search render wrong: ' + JSON.stringify(plugFlow.dirSearch));
    }
    if (!/\/favicon\.ico$/.test(plugFlow.dirSearch.img || '')) throw new Error('directory connector card has no picture: ' + JSON.stringify(plugFlow.dirSearch));
    if (plugFlow.dirPlugin.connCards !== 0 || plugFlow.dirPlugin.plugCards !== 1 || !/^caveman/.test(plugFlow.dirPlugin.name) || plugFlow.dirPlugin.badge !== 'Community' || !plugFlow.dirPlugin.plugSecHidden || !plugFlow.dirPlugin.noneHidden) {
      throw new Error('directory plugin search render wrong: ' + JSON.stringify(plugFlow.dirPlugin));
    }
    if ((plugFlow.dirArt || 0) < 2 || (plugFlow.popArt || 0) < 6) throw new Error('plugin cards missing picture tiles: installed=' + plugFlow.dirArt + ' popular=' + plugFlow.popArt);
    if (!/Google Drive added/.test(plugFlow.dirInstall.toast) || !plugFlow.dirInstall.shown) throw new Error('directory install toast wrong: ' + JSON.stringify(plugFlow.dirInstall));
    if (!plugFlow.dirCleared.hidden || plugFlow.dirCleared.cards === 0 || plugFlow.dirCleared.popHidden) throw new Error('directory clear did not restore lists: ' + JSON.stringify(plugFlow.dirCleared));
    if (!plugFlow.cat.chipOn || !plugFlow.cat.cmds.includes('/uiplan') || plugFlow.cat.cmds.includes('/review')) throw new Error('category filter wrong: ' + JSON.stringify(plugFlow.cat));
    if (!plugFlow.connItem.connPane || !plugFlow.connItem.formOpen || plugFlow.connItem.title !== 'Add custom connector') throw new Error('Add custom connector item did not open the connector form: ' + JSON.stringify(plugFlow.connItem));
    if (!plugFlow.upload.card || plugFlow.upload.name !== 'Uploaded thing') throw new Error('markdown upload did not import a plugin: ' + JSON.stringify(plugFlow.upload));
    if (!plugFlow.mktConfirm || plugFlow.mktRemoved.cards !== 0 || !plugFlow.mktRemoved.emptyHint || !plugFlow.mktRemoved.pluginStill) throw new Error('marketplace removal wrong: ' + JSON.stringify({ c: plugFlow.mktConfirm, r: plugFlow.mktRemoved }));
    if (!plugFlow.closed) throw new Error('modal did not close after the plugins flow');
    console.log('plugins page UI OK');

    // ---------------- switch portal end
    ws.close();
    console.log('UI CHECK DONE');
  } catch (e) {
    console.error('UI CHECK ERROR:', e.message);
    process.exitCode = 1;
  } finally {
    try { if (port) await cdp.closeBrowser(port); } catch (e) { /* ignore */ }
    try { srv.kill(); } catch (e) { /* ignore */ }
    await cdp.sleep(600);
    for (const d of [DATA, PROFILE, DL_DIR]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch (e) { /* ignore */ } }
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  }
})();

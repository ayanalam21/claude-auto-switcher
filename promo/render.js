'use strict';
// Renders promo/promo.html frame by frame through headless Chrome + CDP and
// pipes the PNG frames straight into ffmpeg with the final soundtrack.
//   node promo/render.js stills 0.5,2.4,12.6 [--scale=0.5]
//   node promo/render.js video [--out=promo/claude-switcher-tiktok-45s.mp4]
//   node promo/render.js cover 42.9 [--out=promo/cover.png]
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const ROOT = __dirname;
const FF = 'C:\\Users\\mr_crabs\\AppData\\Local\\Programs\\Lunar Client\\ffmpeg.exe';
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const W = 1080, H = 1920, FPS = 30, DUR = 45, FRAMES = FPS * DUR;
const args = process.argv.slice(2);
const mode = args[0] || 'stills';
const opt = {};
for (const a of args.slice(1)) { const m = a.match(/^--([a-z]+)=(.*)$/); if (m) opt[m[1]] = m[2]; }
const flags = args.slice(1).filter((a) => !a.startsWith('--'));

const MIME = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wav': 'audio/wav', '.svg': 'image/svg+xml' };
function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = decodeURIComponent(req.url.split('?')[0]);
      if (p === '/') p = '/promo.html';
      const file = path.join(ROOT, p);
      if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('nope'); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch (e) { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('CDP endpoint never came up: ' + url);
}
async function launch(port, url) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-promo-chrome-'));
  const proc = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + dir,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
    '--hide-scrollbars', '--force-device-scale-factor=1', '--force-color-profile=srgb', '--window-size=' + W + ',' + H,
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    '--disable-features=Translate,CalculateNativeWinOcclusion', '--mute-audio', 'about:blank',
  ], { stdio: 'ignore' });
  const targets = await getJson('http://127.0.0.1:' + port + '/json/list');
  const page = targets.find((x) => x.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); return; }
    if (m.method === 'Runtime.exceptionThrown') events.push(m.params.exceptionDetails);
    if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'warning')) events.push({ log: m.params.args.map((a) => a.value || a.description).join(' ') });
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') events.push({ log: m.params.entry.text + ' ' + (m.params.entry.url || '') });
  };
  const send = (method, params) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params: params || {} })); });
  const evaluate = async (expression, awaitPromise) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: !!awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error('evaluate failed: ' + JSON.stringify(r.exceptionDetails).slice(0, 600));
    return r.result ? r.result.value : undefined;
  };
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  for (let i = 0; i < 240; i++) {
    try { if (await evaluate('window.__ready === true')) break; } catch (e) { /* navigating */ }
    await sleep(150);
  }
  if (!(await evaluate('window.__ready === true'))) throw new Error('page never became ready');
  const shot = async () => Buffer.from((await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false })).data, 'base64');
  const close = async () => { try { await send('Browser.close'); } catch (e) { /* ignore */ } await sleep(300); try { proc.kill(); } catch (e) { /* ignore */ } try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { /* ignore */ } };
  return { send, evaluate, shot, close, events };
}

(async () => {
  const srv = await startServer();
  const url = `http://127.0.0.1:${srv.address().port}/promo.html`;
  const page = await launch(9400 + Math.floor(Math.random() * 400), url);
  const reportEvents = (tag) => { if (page.events.length) { console.log(tag, 'page events:', JSON.stringify(page.events.slice(0, 6))); page.events.length = 0; } };

  if (mode === 'stills') {
    const times = (flags[0] || '0.3,1.6,3.0,4.4,6.2,8.6,10.2,11.9,12.4,13.9,15.5,16.6,17.6,18.95,20.9,22.0,23.5,24.6,25.6,26.5,27.3,28.4,29.6,30.4,31.6,33.2,34.2,36.2,38.9,40.5,41.0,42.2,44.6').split(',').map(Number);
    const scale = parseFloat(opt.scale || '0.5');
    await page.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: scale, mobile: false });
    const dir = path.join(ROOT, 'preview');
    fs.mkdirSync(dir, { recursive: true });
    for (const t of times) {
      await page.evaluate(`window.__seek(${t}); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`, true);
      const buf = await page.shot();
      const f = path.join(dir, `t${t.toFixed(2).padStart(5, '0')}.png`);
      fs.writeFileSync(f, buf);
      console.log('still', t.toFixed(2), buf.length, f);
    }
    reportEvents('stills');
  } else if (mode === 'eval') {
    await page.evaluate(`window.__seek(${parseFloat(opt.t || '25.5')}); 1`);
    const out = await page.evaluate(flags[0], true);
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 1));
    reportEvents('eval');
  } else if (mode === 'cover') {
    const t = parseFloat(flags[0] || '42.9');
    const out = path.resolve(opt.out || path.join(ROOT, 'cover.png'));
    await page.evaluate(`window.__seek(${t}); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))`, true);
    const buf = await page.shot();
    fs.writeFileSync(out, buf);
    console.log('cover', t, buf.length, out);
    reportEvents('cover');
  } else if (mode === 'video') {
    const out = path.resolve(opt.out || path.join(ROOT, 'claude-switcher-tiktok-45s.mp4'));
    const audio = path.resolve(ROOT, opt.audio || 'audio/final-mix.wav');
    const from = parseInt(opt.from || '0', 10), to = parseInt(opt.to || String(FRAMES), 10);
    const crf = opt.crf || '17', preset = opt.preset || 'medium';
    const ff = spawn(FF, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'image2pipe', '-framerate', String(FPS), '-vcodec', 'png', '-i', '-',
      '-i', audio,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', preset, '-crf', crf, '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p',
      '-r', String(FPS), '-g', String(FPS * 2), '-bf', '2', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-vf', 'scale=in_color_matrix=bt709:out_color_matrix=bt709',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart', '-t', String(DUR), '-metadata', 'title=Claude Switcher — Switch accounts. Stay coding.',
      out,
    ], { stdio: ['pipe', 'inherit', 'inherit'] });
    const ffDone = new Promise((res) => ff.on('close', (code) => res(code)));
    const t0 = Date.now();
    for (let i = from; i < to; i++) {
      const t = i / FPS;
      await page.evaluate(`window.__seek(${t}); new Promise(r => requestAnimationFrame(() => r(1)))`, true);
      const buf = await page.shot();
      if (!ff.stdin.write(buf)) await new Promise((r) => ff.stdin.once('drain', r));
      if (i % 30 === 0 || i === to - 1) {
        const el = (Date.now() - t0) / 1000;
        const rate = (i - from + 1) / Math.max(0.001, el);
        console.log(`frame ${i + 1}/${to}  t=${t.toFixed(2)}s  ${rate.toFixed(1)} fps  eta ${(((to - i - 1) / rate) / 60).toFixed(1)} min`);
      }
      if (page.events.length) { console.log('page event @t=' + t.toFixed(2), JSON.stringify(page.events.slice(0, 3)).slice(0, 500)); page.events.length = 0; }
    }
    ff.stdin.end();
    const code = await ffDone;
    console.log('ffmpeg exit', code, 'file', out, fs.existsSync(out) ? fs.statSync(out).size : 0, 'bytes');
    if (code !== 0) process.exitCode = 1;
  }
  await page.close();
  srv.close();
})().catch((e) => { console.error('RENDER FAILED', e); process.exit(1); });

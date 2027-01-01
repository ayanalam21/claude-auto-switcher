'use strict';
// Offline check for Claude progress-image scraping: pictures in the latest
// assistant bubble are pulled as data URLs, while icons and duplicates are not.
// Run: node test/images-check.js

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cdp = require('../src/cdp');
const claude = require('../src/claude');

const TEST_PORT = 8901;
const DEBUG_PORT = 9457;
const tmpProfile = path.join(os.tmpdir(), 'switcher-images-profile-' + Date.now());
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Images Mock</title>
<style>
  body{background:#1a1a18;color:#eee;font:14px sans-serif;padding:20px}
  .shot{width:200px;height:150px;display:block}
  .tiny{width:16px;height:16px}
  .icon{width:48px;height:48px}
</style></head><body>
<div class="font-claude-message">
  <p>Working on it — here is the current screen:</p>
  <img class="shot" alt="progress shot" src="data:image/png;base64,${PNG_B64}">
  <img class="shot" alt="duplicate" src="data:image/png;base64,${PNG_B64}">
  <button><img class="icon" alt="copy" src="data:image/png;base64,${PNG_B64}"></button>
  <img class="tiny" alt="dot" src="data:image/png;base64,${PNG_B64}">
</div>
</body></html>`;

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml);
    });
    srv.listen(TEST_PORT, '127.0.0.1', () => resolve(srv));
  });
}

const assert = (cond, msg) => {
  if (!cond) { console.error('  FAIL: ' + msg); process.exitCode = 1; throw new Error(msg); }
  console.log('  ok: ' + msg);
};

(async () => {
  const srv = await startServer();
  let port = null;
  try {
    port = await cdp.launchProfile(tmpProfile, DEBUG_PORT, `http://127.0.0.1:${TEST_PORT}/`, { hidden: true });
    await cdp.sleep(1500);
    const target = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}`));
    assert(!!target, 'test page target found');
    const imgs = await cdp.evalInPage(port, target, `(${claude.replyImagesFn.toString()})()`);
    console.log('  scraped:', JSON.stringify((imgs || []).map((i) => ({ key: i.key, alt: i.alt, prefix: String(i.data || '').slice(0, 22) }))));
    assert(Array.isArray(imgs) && imgs.length === 1, 'exactly one real progress image kept');
    assert(/^data:image\/png;base64,/.test(imgs[0].data || ''), 'image returned as a png data URL');
    assert(/^[a-f0-9]{16}$/.test(imgs[0].key || ''), 'image has a stable cache key');
    assert(imgs[0].alt === 'progress shot', 'alt text carried through');
    const again = await cdp.evalInPage(port, target, `(${claude.replyImagesFn.toString()})()`);
    assert(Array.isArray(again) && again.length === 1 && again[0].key === imgs[0].key, 'repeat poll returns the same keyed image');
    console.log('IMAGES CHECK OK');
  } finally {
    if (port) { try { await cdp.closeBrowser(port); } catch (e) { /* ignore */ } }
    try { srv.close(); } catch (e) { /* ignore */ }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch (e) { /* ignore */ }
  }
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});

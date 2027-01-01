'use strict';
// Claude desktop like/dislike icon swap.
//
// The chat UI is the claude.ai page inside the app's webview. The app shell
// (ion-dist.asar) only sits underneath it, so the icon override has to land in
// the claude.ai document. This copies the installed Claude app into a
// user-writable folder, patches resources/app.asar (.vite/build/launcher.js) to
// inject CSS + JS into every claude.ai webview once its DOM is ready, recomputes
// the asar header hash in the copied claude.exe, and writes a launcher .cmd.
//
// The injected CSS masks the Anthropicons ThumbsUp / ThumbsDown glyphs
// (codepoints E0FB / E0F9 idle, E0FC / E0FA filled) with the Solar linear and
// Solar bold PNGs from icons/, tinted by currentColor.
//
//   node tools/claude-like-icons/patch.js            # fresh copy + patch
//   node tools/claude-like-icons/patch.js --refresh  # reuse copied exe, re-patch asar
//
// Re-run without --refresh after a Claude app update.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const HERE = __dirname;
const ICON_DIR = path.join(HERE, 'icons');
const WORK = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ClaudeLikeIcons');
const DEST = path.join(WORK, 'app');

// Anthropicons codepoints (claude.ai / shared-frame.js icon font)
const IDLE_UP = 0xe0fb;
const FILLED_UP = 0xe0fc;
const IDLE_DOWN = 0xe0f9;
const FILLED_DOWN = 0xe0fa;

const MARK_START = '/*cs-like-icons:start*/';
const MARK_END = '/*cs-like-icons:end*/';

function findInstalledApp() {
  // WindowsApps needs an elevated handle to enumerate; Get-AppxPackage reads it fine.
  const out = execFileSync('powershell', ['-NoProfile', '-Command', "(Get-AppxPackage -Name 'Claude' | Where-Object { $_.Name -eq 'Claude' -and (Test-Path (Join-Path $_.InstallLocation 'app\\resources\\app.asar')) } | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"], { encoding: 'utf8' }).trim();
  const dir = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
  if (!dir) throw new Error('no installed Claude app found');
  const exe = path.join(dir, 'app', 'claude.exe');
  const asar = path.join(dir, 'app', 'resources', 'app.asar');
  if (!fs.existsSync(exe) || !fs.existsSync(asar)) throw new Error('Claude install incomplete at ' + dir);
  return { dir, exe, asar, mtime: fs.statSync(exe).mtimeMs };
}

function dataUrl(file) {
  return 'data:image/png;base64,' + fs.readFileSync(path.join(ICON_DIR, file)).toString('base64');
}

function buildPageInjection() {
  const css = [
    'span[data-cds="Icon"][data-cds-like]{',
    '-webkit-text-fill-color:transparent !important;color:inherit !important;',
    'background-color:currentColor !important;',
    '-webkit-mask-repeat:no-repeat !important;mask-repeat:no-repeat !important;',
    '-webkit-mask-position:center !important;mask-position:center !important;',
    '-webkit-mask-size:contain !important;mask-size:contain !important;',
    '}',
    `span[data-cds="Icon"][data-cds-like="up"]{-webkit-mask-image:url(${dataUrl('like-linear.png')}) !important;mask-image:url(${dataUrl('like-linear.png')}) !important;}`,
    `span[data-cds="Icon"][data-cds-like="up"][data-cds-like-on]{-webkit-mask-image:url(${dataUrl('like-bold.png')}) !important;mask-image:url(${dataUrl('like-bold.png')}) !important;}`,
    `span[data-cds="Icon"][data-cds-like="down"]{-webkit-mask-image:url(${dataUrl('dislike-linear.png')}) !important;mask-image:url(${dataUrl('dislike-linear.png')}) !important;}`,
    `span[data-cds="Icon"][data-cds-like="down"][data-cds-like-on]{-webkit-mask-image:url(${dataUrl('dislike-bold.png')}) !important;mask-image:url(${dataUrl('dislike-bold.png')}) !important;}`,
  ].join('\n');
  const map = { [IDLE_UP]: 'up:0', [FILLED_UP]: 'up:1', [IDLE_DOWN]: 'down:0', [FILLED_DOWN]: 'down:1' };

  const pageJs = `(function(){
  if (window.__csLikeIcons) return; window.__csLikeIcons = true;
  var CSS = ${JSON.stringify(css)};
  var MAP = ${JSON.stringify(map)};
  var style = document.createElement('style');
  style.setAttribute('data-cs-like-icons', '');
  style.textContent = CSS;
  (document.head || document.documentElement).appendChild(style);
  function swap(el) {
    var t = (el.textContent || '').trim();
    if (t.length === 1) {
      var v = MAP[t.codePointAt(0)];
      if (v) {
        var p = v.split(':');
        if (el.getAttribute('data-cds-like') !== p[0]) el.setAttribute('data-cds-like', p[0]);
        if (p[1] === '1') { if (!el.hasAttribute('data-cds-like-on')) el.setAttribute('data-cds-like-on', ''); }
        else if (el.hasAttribute('data-cds-like-on')) el.removeAttribute('data-cds-like-on');
        return;
      }
    }
    if (el.hasAttribute('data-cds-like')) { el.removeAttribute('data-cds-like'); el.removeAttribute('data-cds-like-on'); }
  }
  function scan(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches && root.matches('span[data-cds="Icon"]')) swap(root);
    if (root.querySelectorAll) root.querySelectorAll('span[data-cds="Icon"]').forEach(swap);
  }
  scan(document.documentElement);
  new MutationObserver(function(muts){
    for (var i = 0; i < muts.length; i++) {
      var m = muts[i];
      if (m.type === 'childList') {
        m.addedNodes.forEach(function(n){ if (n.nodeType === 1) scan(n); });
        if (m.target && m.target.nodeType === 1 && m.target.matches && m.target.matches('span[data-cds="Icon"]')) swap(m.target);
      } else if (m.type === 'characterData') {
        var p = m.target.parentElement;
        if (p && p.matches && p.matches('span[data-cds="Icon"]')) swap(p);
      }
    }
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
})();`;
  return pageJs;
}

// Appended to .vite/build/launcher.js (runs right after require("./index.pre.js")).
function buildMainHook() {
  const pageJs = buildPageInjection();
  return `${MARK_START}
;(function(){
  var electron = require('electron');
  if (!electron || !electron.app || globalThis.__csLikeHook) return;
  globalThis.__csLikeHook = true;
  var PAGE_JS = ${JSON.stringify(pageJs)};
  electron.app.on('web-contents-created', function(_event, wc){
    var inject = function(){
      var url = '';
      try { url = wc.getURL(); } catch (e) { return; }
      if (!/^https:\\/\\/([a-z0-9-]+\\.)*claude\\.ai\\//i.test(url)) return;
      wc.executeJavaScript(PAGE_JS, true).catch(function(){});
    };
    wc.on('dom-ready', inject);
    wc.on('did-navigate-in-page', inject);
  });
})();
${MARK_END}`;
}

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function readAsar(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const headerSize = head.readUInt32LE(4);
  const jsonSize = head.readUInt32LE(12);
  const jsonBuf = Buffer.alloc(jsonSize);
  fs.readSync(fd, jsonBuf, 0, jsonSize, 16);
  const header = JSON.parse(jsonBuf.toString('utf8'));
  return { fd, header, base: 8 + headerSize };
}

function walkEntries(node, prefix, out) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (child.files) walkEntries(child, p, out);
    else out.push({ path: p, entry: child });
  }
}

function patchAsar(asarFile, replacement) {
  const { fd, header, base } = readAsar(asarFile);
  const entries = [];
  walkEntries(header, '', entries);
  const chunks = [];
  let cursor = 0;
  let patched = 0;
  for (const { path: p, entry } of entries) {
    if (entry.unpacked) continue;
    let data;
    if (p === replacement.path) {
      data = replacement.data;
      patched++;
    } else {
      data = Buffer.alloc(entry.size);
      if (entry.size) fs.readSync(fd, data, 0, entry.size, base + Number(entry.offset));
    }
    entry.size = data.length;
    entry.offset = String(cursor);
    if (entry.integrity) {
      const blockSize = entry.integrity.blockSize || 4194304;
      const blocks = [];
      for (let off = 0; off < data.length; off += blockSize) blocks.push(sha256(data.subarray(off, off + blockSize)));
      entry.integrity = { algorithm: 'SHA256', hash: sha256(data), blockSize, blocks };
    }
    chunks.push(data);
    cursor += data.length;
  }
  fs.closeSync(fd);

  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const paddedLen = jsonBuf.length + pad;
  const pickle = Buffer.alloc(16 + paddedLen);
  pickle.writeUInt32LE(4, 0);
  pickle.writeUInt32LE(paddedLen + 8, 4);
  pickle.writeUInt32LE(paddedLen + 4, 8);
  pickle.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(pickle, 16);
  const outFile = asarFile + '.packed';
  const out = fs.openSync(outFile, 'w');
  fs.writeSync(out, pickle, 0, pickle.length, 0);
  let pos = pickle.length;
  for (const c of chunks) { if (c.length) fs.writeSync(out, c, 0, c.length, pos); pos += c.length; }
  fs.closeSync(out);
  if (pos !== pickle.length + cursor) throw new Error('size mismatch while packing');
  fs.renameSync(outFile, asarFile);
  return { patched, total: entries.length, bytes: pos, headerHash: sha256(jsonBuf) };
}

// Electron validates resources/app.asar's header SHA256 against a JSON table in
// claude.exe ("file":"resources\\app.asar","alg":"SHA256","value":"..."). The
// same table also lists ion-dist.asar with the installed header hash; ion-dist
// stays untouched and is copied back fresh on every run.
function updateExeHash(exeFile, newHash) {
  const buf = fs.readFileSync(exeFile);
  const re = /("file":"resources\\\\app\.asar","alg":"SHA256","value":")[0-9a-f]{64}(")/g;
  let n = 0;
  const out = buf.toString('latin1').replace(re, (m, a, b) => { n++; return a + newHash + b; });
  if (n !== 1) throw new Error('expected 1 app.asar hash slot in exe, found ' + n);
  fs.writeFileSync(exeFile, Buffer.from(out, 'latin1'));
  return n;
}

function copyApp(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  // robocopy handles the WindowsApps junction points and long paths cleanly
  try {
    execFileSync('robocopy', [src, dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1'], { stdio: 'ignore' });
  } catch (e) {
    if (e.status !== 1 && e.status !== 2 && e.status !== 3) throw e; // robocopy 0-3 = success
  }
  if (!fs.existsSync(path.join(dst, 'claude.exe'))) throw new Error('copy failed: ' + dst);
}

function main() {
  const refresh = process.argv.includes('--refresh');
  const inst = findInstalledApp();
  console.log('installed:', inst.dir);
  const exe = path.join(DEST, 'claude.exe');
  if (refresh && fs.existsSync(exe)) {
    console.log('reusing copy:', DEST);
  } else {
    console.log('copying app ->', DEST);
    copyApp(path.join(inst.dir, 'app'), DEST);
  }
  // ion-dist.asar is never modified; restore the pristine file if a previous run touched it.
  const ionDst = path.join(DEST, 'resources', 'ion-dist.asar');
  const ionSrc = path.join(inst.dir, 'app', 'resources', 'ion-dist.asar');
  if (!fs.existsSync(ionDst) || fs.statSync(ionDst).size !== fs.statSync(ionSrc).size) fs.copyFileSync(ionSrc, ionDst);

  const asarFile = path.join(DEST, 'resources', 'app.asar');
  const { fd, header, base } = readAsar(asarFile);
  const entries = [];
  walkEntries(header, '', entries);
  const launcher = entries.find((e) => e.path === '.vite/build/launcher.js');
  if (!launcher) throw new Error('launcher.js not found in app.asar');
  const buf = Buffer.alloc(launcher.entry.size);
  fs.readSync(fd, buf, 0, launcher.entry.size, base + Number(launcher.entry.offset));
  fs.closeSync(fd);
  let src = buf.toString('utf8');
  src = src.replace(new RegExp('\\n?' + MARK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?' + MARK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\n?'), '');
  const smIndex = src.lastIndexOf('//# sourceMappingURL=');
  if (smIndex < 0) throw new Error('launcher.js sourceMappingURL not found');
  src = src.slice(0, smIndex) + buildMainHook() + '\n' + src.slice(smIndex);
  const res = patchAsar(asarFile, { path: '.vite/build/launcher.js', data: Buffer.from(src, 'utf8') });
  console.log('patched launcher.js in app.asar:', res.patched + '/' + res.total, 'entries,', (res.bytes / 1048576).toFixed(1) + 'MB');
  const slots = updateExeHash(exe, res.headerHash);
  console.log('exe asar hash slot updated:', slots, '->', res.headerHash.slice(0, 16) + '...');

  const launcherCmd = path.join(WORK, 'Claude Like Icons.cmd');
  fs.writeFileSync(launcherCmd, `@echo off\r\nstart "" "${exe}"\r\n`);
  console.log('launcher:', launcherCmd);
  console.log('exe:', exe);
}

main();

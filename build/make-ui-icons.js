'use strict';
// Generates src/icon-masks.js from build/ui-icons-sheet.png (the ChatGPT-made
// Claude Switcher icon sheet): 6 × 13 cells, icon on top, label below.
// Each icon becomes a 56×56 alpha mask PNG; /ui-icons.css (served by src/main.js)
// defines .ic.ic-<name> classes that paint the mask in currentColor.
//
// Re-run after replacing the sheet:  node build/make-ui-icons.js

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SHEET = path.join(__dirname, 'ui-icons-sheet.png');
const OUT = path.join(__dirname, '..', 'src', 'icon-masks.js');

const NAMES = [
  ['account-status', 'account', 'activity-log', 'add-account', 'add-connector', 'add-plugin'],
  ['animation-intensity', 'appearance-settings', 'apply-color', 'attach-files', 'authentication', 'auto-continue'],
  ['auto-switch', 'background-color', 'background-image', 'cancel', 'chat-actions', 'chat'],
  ['check-updates', 'choose-account', 'clear-browser-data', 'clear-search', 'close', 'collapse-chats'],
  ['color-picker', 'confirm', 'connectors', 'copy-command', 'copy', 'delete-chat'],
  ['delete-connector', 'delete-plugin', 'desktop-notifications', 'dismiss-notification', 'download', 'edit-account'],
  ['edit-connector', 'edit-plugin', 'export-settings', 'focus-window', 'handoff-copy', 'image-preview'],
  ['import-settings', 'login-expired', 'model-settings', 'mute', 'new-chat', 'notification'],
  ['open-artifact', 'open-folder', 'open-terminal-ui', 'open-web-ui', 'plugins', 'prompt-starters'],
  ['refresh-connector', 'remove-account', 'remove-image', 'rename-chat', 'rename', 'reopen-sign-in'],
  ['reset-color', 'reset-limit', 'resize-preview', 'run-plugin', 'save-file', 'save-settings'],
  ['search-chats', 'send', 'settings', 'sign-in', 'sort-chats', 'sound'],
  ['switch-account', 'theme', 'transport', 'usage-limit', 'use-account', 'view-all'],
];

function decodePNG(buf) {
  const W = buf.readUInt32BE(16), H = buf.readUInt32BE(20);
  if (buf[24] !== 8 || buf[25] !== 2) throw new Error('sheet must be 8-bit RGB PNG');
  let o = 8; const idat = [];
  while (o < buf.length) { const len = buf.readUInt32BE(o); const t = buf.slice(o + 4, o + 8).toString(); if (t === 'IDAT') idat.push(buf.slice(o + 8, o + 8 + len)); o += 12 + len; }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 3, stride = W * bpp;
  const rgb = Buffer.alloc(stride * H);
  const paeth = (a, b, c) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
  for (let y = 0; y < H; y++) {
    const ft = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const left = x >= bpp ? rgb[dst + x - bpp] : 0;
      const up = y > 0 ? rgb[dst - stride + x] : 0;
      const ul = x >= bpp && y > 0 ? rgb[dst - stride + x - bpp] : 0;
      let out;
      if (ft === 0) out = v; else if (ft === 1) out = v + left; else if (ft === 2) out = v + up; else if (ft === 3) out = v + ((left + up) >> 1); else out = v + paeth(left, up, ul);
      rgb[dst + x] = out & 255;
    }
  }
  return { W, H, rgb };
}

function crc32(b) { let c, crc = ~0; for (let n = 0; n < b.length; n++) { c = (crc ^ b[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crc = (crc >>> 8) ^ c; } return ~crc >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body)); return Buffer.concat([len, body, crc]); }
function encodeRGBA(px, S) {
  const raw = Buffer.alloc(S * (S * 4 + 1));
  for (let y = 0; y < S; y++) { raw[y * (S * 4 + 1)] = 0; px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const { W, H, rgb } = decodePNG(fs.readFileSync(SHEET));
const lumAt = (x, y) => { const i = (y * W + x) * 3; return 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2]; };
// Cell grid detected from ink projection: 6 columns × 13 rows of icon+label.
const rows = NAMES.length;
if (rows !== 13) throw new Error('sheet layout changed: expected 13 rows, got ' + rows);
const colX = [94.5, 284, 475, 664.5, 855, 1044.5];
const iconCY = [35, 159, 282, 406, 529, 654.5, 778, 902.5, 1026, 1150.5, 1274, 1398, 1522];
const SIZE = 56;
const BG = 244, INK = 38;

// Each cell's 56×56 optical square is centred on the icon glyph; the label
// underneath starts past cy + 28 and is outside the crop.
const masks = {};
for (let r = 0; r < rows; r++) {
  for (let c = 0; c < 6; c++) {
    const cx = Math.round(colX[c]), cy = Math.round(iconCY[r]);
    // Find the icon's own ink bbox inside a generous 78×66 cell around the center, above the label.
    let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
    for (let y = cy - 34; y <= cy + 28; y++) for (let x = cx - 44; x <= cx + 44; x++) {
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      if (lumAt(x, y) < 215) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    }
    if (maxX < 0) throw new Error(`no ink for ${NAMES[r][c]}`);
    // Fixed 56×56 optical square centred on the cell, kept consistent across the set.
    const px = Buffer.alloc(SIZE * SIZE * 4);
    const x0 = cx - SIZE / 2, y0 = cy - SIZE / 2;
    for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
      const sx = Math.round(x0 + x), sy = Math.round(y0 + y);
      let a = 0;
      if (sx >= 0 && sx < W && sy >= 0 && sy < H) {
        const lum = lumAt(sx, sy);
        a = Math.max(0, Math.min(1, (BG - lum) / (BG - INK)));
        if (a < 0.05) a = 0;
        a = Math.round(a * 255);
      }
      const i = (y * SIZE + x) * 4;
      px[i] = 255; px[i + 1] = 255; px[i + 2] = 255; px[i + 3] = a;
    }
    masks[NAMES[r][c]] = { png: encodeRGBA(px, SIZE), bbox: [minX - cx, minY - cy, maxX - cx, maxY - cy] };
  }
}
const base = '.ic{display:inline-block;width:1em;height:1em;line-height:1;vertical-align:-.14em;background:currentColor;-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center;-webkit-mask-size:contain;mask-size:contain;flex:none}';
const rules = Object.keys(masks).map((name) => {
  const url = 'data:image/png;base64,' + masks[name].png.toString('base64');
  return `.ic-${name}{-webkit-mask-image:url(${url});mask-image:url(${url})}`;
});
const css = base + '\n' + rules.join('\n') + '\n';
const urls = {}; for (const name of Object.keys(masks)) urls[name] = 'data:image/png;base64,' + masks[name].png.toString('base64');
const js = `'use strict';\n// GENERATED by build/make-ui-icons.js from build/ui-icons-sheet.png — do not hand-edit.\n// The ChatGPT-made Claude Switcher button icon set as 56×56 alpha masks.\nconst ICON_NAMES = ${JSON.stringify(Object.keys(masks))};\nconst ICON_MASKS = ${JSON.stringify(urls)};\nconst ICON_CSS = ${JSON.stringify(css)};\nmodule.exports = { ICON_NAMES, ICON_MASKS, ICON_CSS };\n`;
fs.writeFileSync(OUT, js);
console.log('Wrote', OUT, js.length, 'chars,', Object.keys(masks).length, 'masks');
for (const [r, names] of NAMES.entries()) {
  const bad = names.map((n, c) => `${n}:${masks[n].bbox.map((v) => v + colX[c]).join(',')}`).join(' | ');
  if (process.argv.includes('--bbox')) console.log('r' + r, bad);
}

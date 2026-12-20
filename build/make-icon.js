'use strict';
// Generates build/icon.ico (256x256 PNG-in-ICO): orange rounded tile with two white arrows.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const S = 256;
const px = Buffer.alloc(S * S * 4);

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x;
  const cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y;
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function tri(px0, py0, px1, py1, px2, py2, x, y) {
  const d1 = (x - px1) * (py0 - py1) - (px0 - px1) * (y - py1);
  const d2 = (x - px2) * (py1 - py2) - (px1 - px2) * (y - py2);
  const d3 = (x - px0) * (py2 - py0) - (px2 - px0) * (y - py0);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

// sample 3x3 for anti-aliasing
const OFF = [-0.333, 0, 0.333];
const ARROW1 = () => {
  // top: shaft 62..172 y 86..106 ; head (172,64)-(210,96)-(172,128)
  // bottom: shaft 84..194 y 150..170 ; head (84,128)-(46,160)-(84,192)
};
function arrowAlpha(x, y) {
  // returns 0..1 coverage of the white arrow shapes at pixel center-ish
  const inShaft1 = x >= 62 && x <= 174 && y >= 86 && y <= 106;
  const inHead1 = tri(174, 62, 212, 96, 174, 130, x, y);
  const inShaft2 = x >= 82 && x <= 194 && y >= 150 && y <= 170;
  const inHead2 = tri(82, 126, 44, 160, 82, 194, x, y);
  return inShaft1 || inHead1 || inShaft2 || inHead2 ? 1 : 0;
}
function tileAlpha(x, y) {
  return insideRoundRect(x, y, 8, 8, 248, 248, 54) ? 1 : 0;
}

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (const oy of OFF) for (const ox of OFF) {
      const sx = x + 0.5 + ox, sy = y + 0.5 + oy;
      const ta = tileAlpha(sx, sy);
      if (!ta) continue;
      let cr, cg, cb;
      const t = clamp((sx + sy) / (2 * S), 0, 1);
      cr = lerp(231, 194, t); cg = lerp(144, 96, t); cb = lerp(114, 63, t);
      // subtle top sheen
      if (sy < 120) { const sh = (1 - sy / 120) * 0.08; cr += 255 * sh; cg += 255 * sh; cb += 255 * sh; }
      if (arrowAlpha(sx, sy)) { cr = 255; cg = 247; cb = 242; }
      r += cr; g += cg; b += cb; a += ta;
    }
    const n = OFF.length * OFF.length;
    const i = (y * S + x) * 4;
    if (a > 0) {
      px[i] = clamp(Math.round(r / a), 0, 255);
      px[i + 1] = clamp(Math.round(g / a), 0, 255);
      px[i + 2] = clamp(Math.round(b / a), 0, 255);
      px[i + 3] = clamp(Math.round((a / n) * 255), 0, 255);
    }
  }
}

// ---- PNG encode
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
const raw = Buffer.alloc(S * (S * 4 + 1));
for (let y = 0; y < S; y++) {
  raw[y * (S * 4 + 1)] = 0;
  px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

// ---- ICO wrapper (single 256x256 PNG entry)
const ico = Buffer.alloc(6 + 16);
ico.writeUInt16LE(0, 0); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4);
ico[6] = 0; ico[7] = 0; ico[8] = 0; ico[9] = 0;
ico.writeUInt16LE(1, 10); ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png.length, 14);
ico.writeUInt32LE(22, 18);

const out = path.join(__dirname, 'icon.ico');
fs.writeFileSync(out, Buffer.concat([ico, png]));
console.log('Wrote', out, fs.statSync(out).size, 'bytes');

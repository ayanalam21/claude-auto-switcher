'use strict';
// Generates build/icon.ico (multi-resolution: 16-48 as 32-bit DIBs, 64-256 as
// PNG) from the shared Claude Switcher mark: coral rounded tile with a cream
// eight-ray starburst. Also writes src/favicon.js so the local server can
// serve the exact same crisp icon to the app window / browser tabs.
//
// Single 256px frames look blurry on the taskbar at 100-200% DPI because the
// shell rescales them; native frames for every shell size keep edges sharp.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_ICO = path.join(__dirname, 'icon.ico');
const OUT_FAVICON = path.join(__dirname, '..', 'src', 'favicon.js');

// Mark geometry in 256-unit space.
const TILE = { x0: 24, y0: 24, x1: 232, y1: 232, r: 52 };
const CORAL_TOP = [228, 137, 107];
const CORAL_BOTTOM = [201, 96, 65];
const CREAM = [255, 247, 242];
const RAYS = [
  // cardinal: far, full weight
  { cx: 0, cy: -1, len: 74, w: 11, a: 1 },
  { cx: 1, cy: 0, len: 74, w: 11, a: 1 },
  { cx: 0, cy: 1, len: 74, w: 11, a: 1 },
  { cx: -1, cy: 0, len: 74, w: 11, a: 1 },
  // diagonals: slightly shorter and lighter so the mark reads as a burst, not a plus
  { cx: 0.70710678, cy: -0.70710678, len: 58, w: 9, a: 0.94 },
  { cx: 0.70710678, cy: 0.70710678, len: 58, w: 9, a: 0.94 },
  { cx: -0.70710678, cy: 0.70710678, len: 58, w: 9, a: 0.94 },
  { cx: -0.70710678, cy: -0.70710678, len: 58, w: 9, a: 0.94 },
];

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function lerp(a, b, t) { return a + (b - a) * t; }

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x;
  const cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y;
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const l2 = vx * vx + vy * vy;
  let t = l2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / l2 : 0;
  t = clamp(t, 0, 1);
  const dx = px - (ax + vx * t), dy = py - (ay + vy * t);
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Sample the icon at 256-space point (x, y). Returns [r,g,b,alpha] with
 * straight (non-premultiplied) alpha in 0..1. Position of the mark is the same
 * for every output size, so small frames are drawn natively instead of scaled.
 */
function sampleMark(x, y) {
  if (!insideRoundRect(x, y, TILE.x0, TILE.y0, TILE.x1, TILE.y1, TILE.r)) return null;
  const t = clamp(((x - TILE.x0) + (y - TILE.y0)) / ((TILE.x1 - TILE.x0) + (TILE.y1 - TILE.y0)), 0, 1);
  let r = lerp(CORAL_TOP[0], CORAL_BOTTOM[0], t);
  let g = lerp(CORAL_TOP[1], CORAL_BOTTOM[1], t);
  let b = lerp(CORAL_TOP[2], CORAL_BOTTOM[2], t);
  // Soft top sheen (the same tile highlight the old icon used, kept subtle).
  const sheen = clamp(1 - (y - 40) / 150, 0, 1) * 0.10;
  r = lerp(r, 255, sheen); g = lerp(g, 255, sheen); b = lerp(b, 255, sheen);
  // Rays: capsules from the hub outward, blended cream over the coral.
  let a = 0;
  for (const ray of RAYS) {
    const tx = 128 + ray.cx * ray.len, ty = 128 + ray.cy * ray.len;
    // Slightly pull the start toward the hub so opposite rays meet as one mark.
    if (distToSegment(x, y, 128, 128, tx, ty) <= ray.w) { a = Math.max(a, ray.a); }
  }
  if (a > 0) {
    r = lerp(r, CREAM[0], a); g = lerp(g, CREAM[1], a); b = lerp(b, CREAM[2], a);
  }
  return [r, g, b, 1];
}

/**
 * Pixel-hinted renderer for the shell-sized frames (16–40 px).
 * Anti-aliased thin rays turn to grey mush once the taskbar displays them at
 * 24 px, so small frames snap to whole pixels: solid 2 px cardinal bars and
 * blocky diagonals on a near-full tile. That is what keeps Explorer, Alt-Tab
 * and the taskbar mark crisp instead of a smeared white blob.
 */
function renderCrisp(S) {
  const out = Buffer.alloc(S * S * 4);
  const x0 = 1, x1 = S - 1;              // tile spans [1, S-1) → S-2 px wide
  const r = Math.max(2, Math.floor(S * 0.18));
  const arm = Math.round(S * 0.30);      // cardinal ray radius in px
  const diagProj = arm * 0.80 + 0.35;    // diagonal reach along the 45° axis
  const h = S / 2;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      // Rounded-rect coverage: straight edges solid, corners 4×4 supersampled.
      let cover = 0;
      const inBand = x >= x0 && x < x1 && y >= x0 && y < x1;
      if (inBand) {
        const nearCorner = (x < x0 + r || x >= x1 - r) && (y < x0 + r || y >= x1 - r);
        if (!nearCorner) cover = 1;
        else {
          for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
            const qx = x + (sx + 0.5) / 4, qy = y + (sy + 0.5) / 4;
            const mx = clamp(qx, x0 + r, x1 - r), my = clamp(qy, x0 + r, x1 - r);
            if ((qx - mx) ** 2 + (qy - my) ** 2 <= r * r) cover++;
          }
          cover /= 16;
        }
      }
      if (!cover) continue;
      const t = (y - x0) / (x1 - x0 - 1);
      let col = [
        lerp(CORAL_TOP[0], CORAL_BOTTOM[0], t),
        lerp(CORAL_TOP[1], CORAL_BOTTOM[1], t),
        lerp(CORAL_TOP[2], CORAL_BOTTOM[2], t),
      ];
      const ux = x + 0.5 - h, uy = y + 0.5 - h;
      const cardinal = (Math.abs(ux) < 1 && Math.abs(uy) <= arm + 1) || (Math.abs(uy) < 1 && Math.abs(ux) <= arm + 1);
      const diff = Math.min(Math.abs(ux - uy), Math.abs(ux + uy));
      const proj = (Math.abs(ux) + Math.abs(uy)) / Math.SQRT2;
      const diagonal = diff <= 1 && proj <= diagProj;
      if (cardinal || diagonal) col = CREAM;
      const i = (y * S + x) * 4;
      out[i] = Math.round(col[0]); out[i + 1] = Math.round(col[1]); out[i + 2] = Math.round(col[2]);
      out[i + 3] = Math.round(255 * cover);
    }
  }
  return out;
}

/** Render one native size to straight RGBA bytes (top-down). */
function renderRGBA(S) {
  const out = Buffer.alloc(S * S * 4);
  const scale = 256 / S;
  // Adaptive grid: 16px gets 8x8 samples to keep the tiny starburst crisp.
  const K = S <= 24 ? 8 : S <= 64 ? 5 : 4;
  const inv = 1 / (K * K);
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      let r = 0, g = 0, b = 0, cover = 0;
      for (let sy = 0; sy < K; sy++) {
        for (let sx = 0; sx < K; sx++) {
          const x = (px + (sx + 0.5) / K) * scale;
          const y = (py + (sy + 0.5) / K) * scale;
          const hit = sampleMark(x, y);
          if (hit) { r += hit[0]; g += hit[1]; b += hit[2]; cover += 1; }
        }
      }
      const i = (py * S + px) * 4;
      if (cover > 0) {
        const n = cover * inv;
        out[i] = Math.round(r / cover);
        out[i + 1] = Math.round(g / cover);
        out[i + 2] = Math.round(b / cover);
        out[i + 3] = Math.round(255 * n);
      }
    }
  }
  return out;
}

// ---- PNG encoder -----------------------------------------------------------
function crc32(buf) {
  let c, crc = ~0;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return ~crc >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePNG(px, S) {
  const raw = Buffer.alloc(S * (S * 4 + 1));
  for (let y = 0; y < S; y++) {
    raw[y * (S * 4 + 1)] = 0;
    px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---- DIB encoder (32-bit BGRA + 1-bit AND mask, bottom-up) -----------------
function encodeDIB(px, S) {
  const maskStride = ((S + 31) >> 5) * 4;
  const pixelBytes = S * S * 4;
  const maskBytes = maskStride * S;
  const dib = Buffer.alloc(40 + pixelBytes + maskBytes);
  dib.writeUInt32LE(40, 0);            // biSize
  dib.writeInt32LE(S, 4);              // biWidth
  dib.writeInt32LE(S * 2, 8);          // biHeight (XOR + AND masks)
  dib.writeUInt16LE(1, 12);            // biPlanes
  dib.writeUInt16LE(32, 14);           // biBitCount
  dib.writeUInt32LE(0, 16);            // BI_RGB
  dib.writeUInt32LE(pixelBytes + maskBytes, 20); // biSizeImage
  let p = 40;
  for (let y = S - 1; y >= 0; y--) {   // bottom-up
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      dib[p++] = px[i + 2]; // B
      dib[p++] = px[i + 1]; // G
      dib[p++] = px[i];     // R
      dib[p++] = px[i + 3]; // A (straight alpha)
    }
  }
  // AND mask rows stay zero: alpha carries transparency for 32-bit icons.
  return dib;
}

const SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const PNG_MIN = 64;
const CRISP_MAX = 40;   // frames the taskbar / Alt-Tab display at 16–40 px
const entries = SIZES.map((S) => {
  const rgba = S <= CRISP_MAX ? renderCrisp(S) : renderRGBA(S);
  const data = S >= PNG_MIN ? encodePNG(rgba, S) : encodeDIB(rgba, S);
  return { S, data };
});

// ---- ICO container ---------------------------------------------------------
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);            // reserved
header.writeUInt16LE(1, 2);            // type: icon
header.writeUInt16LE(entries.length, 4);
const dir = Buffer.alloc(16 * entries.length);
let offset = 6 + dir.length;
entries.forEach((e, i) => {
  const o = i * 16;
  dir[o] = e.S >= 256 ? 0 : e.S;       // width (0 = 256)
  dir[o + 1] = e.S >= 256 ? 0 : e.S;   // height
  dir[o + 2] = 0;                      // colour count
  dir[o + 3] = 0;                      // reserved
  dir.writeUInt16LE(1, o + 4);         // planes
  dir.writeUInt16LE(32, o + 6);        // bpp
  dir.writeUInt32LE(e.data.length, o + 8);
  dir.writeUInt32LE(offset, o + 12);
  offset += e.data.length;
});
const ico = Buffer.concat([header, dir, ...entries.map((e) => e.data)]);
fs.writeFileSync(OUT_ICO, ico);
console.log('Wrote', OUT_ICO, ico.length, 'bytes', '(' + SIZES.join(',') + ')');

// Same bytes served at /favicon.ico so browser tabs and the app window show
// the identical crisp icon, independent of accent recolouring.
const faviconJs = `'use strict';\n// GENERATED by build/make-icon.js — do not hand-edit.\n// Base64 of build/icon.ico; served at /favicon.ico.\nconst FAVICON_ICO_B64 = ${JSON.stringify(ico.toString('base64'))};\nconst FAVICON_ICO = Buffer.from(FAVICON_ICO_B64, 'base64');\nmodule.exports = { FAVICON_ICO_B64, FAVICON_ICO };\n`;
fs.writeFileSync(OUT_FAVICON, faviconJs);
console.log('Wrote', OUT_FAVICON, faviconJs.length, 'chars');

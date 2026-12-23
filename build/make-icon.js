'use strict';
// Generates build/icon.ico (multi-resolution: 16-48 as 32-bit DIBs, 64-256 as
// PNG) from the shared Claude Switcher mark: coral rounded tile with a cream
// twelve-ray starburst. The master is the 320 px tile in build/logo-sheet.png
// (cropped at 40,48); the shell-sized frames are re-drawn from the measured
// geometry so the tiny taskbar / Explorer marks stay crisp instead of turning
// into a blurry dot. Also writes src/favicon.js so the local server can serve
// the exact same icon to the app window and browser tabs.
//
// Single 256px frames look blurry on the taskbar at 100-200% DPI because the
// shell rescales them; native frames for every shell size keep edges sharp.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_ICO = path.join(__dirname, 'icon.ico');
const OUT_FAVICON = path.join(__dirname, '..', 'src', 'favicon.js');
const SHEET = path.join(__dirname, 'logo-sheet.png');

// Mark geometry in 320-unit master space.
const MASTER = 320;
const TILE_R = 76;
const CENTER = 160;
const RAY_LONG = 92.5;
const RAY_SHORT = 80;
const RAY_HALF = 7.25;
const TILE_TL = [247, 159, 108];
const TILE_BR = [200, 81, 51];
const CREAM_TOP = [255, 242, 220];
const CREAM_BOTTOM = [255, 232, 200];
// Logo sheet: big tile occupies x 40..359, y 48..367 on a #1f2023 matte.
const SHEET_CROP = { x: 40, y: 48, size: 320, bg: [31, 32, 35] };

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function lerp(a, b, t) { return a + (b - a) * t; }

// ---- PNG decode (8-bit RGB/RGBA, non-interlaced) ---------------------------
function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
  const depth = buf[24], ctype = buf[25];
  if (depth !== 8 || (ctype !== 2 && ctype !== 6) || buf[28] !== 0) throw new Error('unsupported PNG layout');
  const bpp = ctype === 6 ? 4 : 3;
  const idat = [];
  let o = 8;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    if (buf.slice(o + 4, o + 8).toString('ascii') === 'IDAT') idat.push(buf.slice(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const out = Buffer.alloc(stride * h);
  const paeth = (a, b, c) => {
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const left = x >= bpp ? out[dst + x - bpp] : 0;
      const up = y > 0 ? out[dst - stride + x] : 0;
      const ul = x >= bpp && y > 0 ? out[dst - stride + x - bpp] : 0;
      let val;
      if (ft === 0) val = v;
      else if (ft === 1) val = v + left;
      else if (ft === 2) val = v + up;
      else if (ft === 3) val = v + ((left + up) >> 1);
      else val = v + paeth(left, up, ul);
      out[dst + x] = val & 255;
    }
  }
  return { w, h, bpp, px: out };
}

function insideRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = clamp(x, x0 + r, x1 - r);
  const cy = clamp(y, y0 + r, y1 - r);
  const dx = x - cx, dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

// ---- Master extraction: crop the sheet tile, build clean alpha on the rim ----
function loadMaster() {
  const sheet = decodePNG(fs.readFileSync(SHEET));
  const { x: ox, y: oy, size: S, bg } = SHEET_CROP;
  const rgb = Buffer.alloc(S * S * 3);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const si = ((oy + y) * sheet.w + (ox + x)) * sheet.bpp;
      const di = (y * S + x) * 3;
      rgb[di] = sheet.px[si];
      rgb[di + 1] = sheet.px[si + 1];
      rgb[di + 2] = sheet.px[si + 2];
    }
  }
  // Rounded-rect coverage at 4x4 samples per pixel.
  const cover = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let c = 0;
      for (let sy = 0; sy < 4; sy++) for (let sx = 0; sx < 4; sx++) {
        if (insideRoundRect(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4, 0, 0, S, S, TILE_R)) c++;
      }
      cover[y * S + x] = c / 16;
    }
  }
  const master = Buffer.alloc(S * S * 4);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const idx = y * S + x;
      const c = cover[idx];
      const si = idx * 3, di = idx * 4;
      if (c <= 0) continue;
      if (c >= 0.999) {
        master[di] = rgb[si]; master[di + 1] = rgb[si + 1]; master[di + 2] = rgb[si + 2]; master[di + 3] = 255;
        continue;
      }
      // Partial rim pixel: estimate its solid colour from the nearest fully
      // covered neighbours, solve alpha against the sheet matte, then
      // un-premultiply so the edge stays clean on light and dark taskbars.
      let fr = 0, fg = 0, fb = 0, wsum = 0;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= S || ny >= S) continue;
        const ni = ny * S + nx;
        if (cover[ni] < 0.999) continue;
        const w = 1 / (dx * dx + dy * dy);
        const pi = ni * 3;
        fr += rgb[pi] * w; fg += rgb[pi + 1] * w; fb += rgb[pi + 2] * w; wsum += w;
      }
      if (!wsum) continue;
      fr /= wsum; fg /= wsum; fb /= wsum;
      const vr = fr - bg[0], vg = fg - bg[1], vb = fb - bg[2];
      const denom = vr * vr + vg * vg + vb * vb;
      const a = denom > 0 ? clamp(((rgb[si] - bg[0]) * vr + (rgb[si + 1] - bg[1]) * vg + (rgb[si + 2] - bg[2]) * vb) / denom, 0, 1) : 0;
      if (a < 0.02) continue; // fully matte corner
      master[di] = clamp(Math.round((rgb[si] - (1 - a) * bg[0]) / a), 0, 255);
      master[di + 1] = clamp(Math.round((rgb[si + 1] - (1 - a) * bg[1]) / a), 0, 255);
      master[di + 2] = clamp(Math.round((rgb[si + 2] - (1 - a) * bg[2]) / a), 0, 255);
      master[di + 3] = Math.round(a * 255);
    }
  }
  return master;
}

// Area-average downsample of the master RGBA in premultiplied space.
function downsample(master, outSize) {
  const S = MASTER;
  const K = outSize >= 128 ? 5 : 7;
  const out = Buffer.alloc(outSize * outSize * 4);
  const sample = (x, y, ch) => {
    x = clamp(x, 0, S - 1); y = clamp(y, 0, S - 1);
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(x0 + 1, S - 1), y1 = Math.min(y0 + 1, S - 1);
    const fx = x - x0, fy = y - y0;
    const a = master[(y0 * S + x0) * 4 + ch], b = master[(y0 * S + x1) * 4 + ch];
    const c = master[(y1 * S + x0) * 4 + ch], d = master[(y1 * S + x1) * 4 + ch];
    return lerp(lerp(a, b, fx), lerp(c, d, fx), fy);
  };
  const inv = 1 / (K * K);
  for (let py = 0; py < outSize; py++) {
    for (let px = 0; px < outSize; px++) {
      let pr = 0, pg = 0, pb = 0, pa = 0;
      for (let sy = 0; sy < K; sy++) for (let sx = 0; sx < K; sx++) {
        const x = (px + (sx + 0.5) / K) * S / outSize - 0.5;
        const y = (py + (sy + 0.5) / K) * S / outSize - 0.5;
        const x0 = clamp(Math.floor(x), 0, S - 1), y0 = clamp(Math.floor(y), 0, S - 1);
        const x1 = Math.min(x0 + 1, S - 1), y1 = Math.min(y0 + 1, S - 1);
        const fx = clamp(x - x0, 0, 1), fy = clamp(y - y0, 0, 1);
        const get = (ch) => lerp(lerp(master[(y0 * S + x0) * 4 + ch], master[(y0 * S + x1) * 4 + ch], fx),
                                 lerp(master[(y1 * S + x0) * 4 + ch], master[(y1 * S + x1) * 4 + ch], fx), fy);
        const a = get(3) / 255;
        pr += get(0) * a; pg += get(1) * a; pb += get(2) * a; pa += a;
      }
      const i = (py * outSize + px) * 4;
      const a = pa * inv;
      if (a > 0) {
        out[i] = clamp(Math.round(pr * inv / a), 0, 255);
        out[i + 1] = clamp(Math.round(pg * inv / a), 0, 255);
        out[i + 2] = clamp(Math.round(pb * inv / a), 0, 255);
        out[i + 3] = Math.round(a * 255);
      }
    }
  }
  return out;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const l2 = vx * vx + vy * vy;
  let t = l2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / l2 : 0;
  t = clamp(t, 0, 1);
  const dx = px - (ax + vx * t), dy = py - (ay + vy * t);
  return Math.sqrt(dx * dx + dy * dy);
}

// Native render for shell-sized frames (16-48 px): 12 uniform rays, long axes
// every 60 deg with shorter axes between; ray half-width floors at ~0.78 px so
// the star survives at 16 px instead of dissolving into the tile.
function renderSmall(S) {
  const K = S <= 24 ? 10 : 8;
  const inv = 1 / (K * K);
  const out = Buffer.alloc(S * S * 4);
  const scale = MASTER / S;
  const half = Math.max(RAY_HALF, 0.78 * scale);
  const rays = [];
  for (let k = 0; k < 12; k++) {
    const ang = k * Math.PI / 6;
    const outer = k % 2 === 1 ? RAY_LONG : RAY_SHORT;
    const seg = outer - half;
    rays.push({ ax: CENTER, ay: CENTER, bx: CENTER + Math.cos(ang) * seg, by: CENTER + Math.sin(ang) * seg });
  }
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      let r = 0, g = 0, b = 0, cover = 0;
      for (let sy = 0; sy < K; sy++) for (let sx = 0; sx < K; sx++) {
        const x = (px + (sx + 0.5) / K) * scale;
        const y = (py + (sy + 0.5) / K) * scale;
        if (!insideRoundRect(x, y, 0, 0, MASTER, MASTER, TILE_R)) continue;
        const t = clamp((x + y) / (2 * MASTER), 0, 1);
        let cr = lerp(TILE_TL[0], TILE_BR[0], t);
        let cg = lerp(TILE_TL[1], TILE_BR[1], t);
        let cb = lerp(TILE_TL[2], TILE_BR[2], t);
        let hit = false;
        for (const ray of rays) {
          if (distToSegment(x, y, ray.ax, ray.ay, ray.bx, ray.by) <= half) { hit = true; break; }
        }
        if (hit) {
          const ct = clamp(y / MASTER, 0, 1);
          cr = lerp(CREAM_TOP[0], CREAM_BOTTOM[0], ct);
          cg = lerp(CREAM_TOP[1], CREAM_BOTTOM[1], ct);
          cb = lerp(CREAM_TOP[2], CREAM_BOTTOM[2], ct);
        }
        r += cr; g += cg; b += cb; cover++;
      }
      if (cover > 0) {
        const i = (py * S + px) * 4;
        out[i] = Math.round(r / cover);
        out[i + 1] = Math.round(g / cover);
        out[i + 2] = Math.round(b / cover);
        out[i + 3] = Math.round(255 * cover * inv);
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

const master = loadMaster();
const SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const PNG_MIN = 64;
const CRISP_MAX = 48;   // frames the taskbar / Alt-Tab / Explorer show small
const entries = SIZES.map((S) => {
  const rgba = S <= CRISP_MAX ? renderSmall(S) : downsample(master, S);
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

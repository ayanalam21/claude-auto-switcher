'use strict';
// ============================================================================
//  Claude Switcher — 45 s vertical promo. Deterministic renderer:
//  window.__seek(t) paints the exact frame for time t (seconds, 0..45).
// ============================================================================
const $ = (s, r) => (r || document).querySelector(s);
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const lerp = (a, b, p) => a + (b - a) * p;
const P = (t, a, b) => clamp((t - a) / (b - a));
const TWO_PI = Math.PI * 2;
const E = {
  outQuad: (p) => 1 - (1 - p) * (1 - p),
  inQuad: (p) => p * p,
  inCubic: (p) => p * p * p,
  outCubic: (p) => 1 - Math.pow(1 - p, 3),
  inOutCubic: (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
  inOutQuad: (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2),
  outQuart: (p) => 1 - Math.pow(1 - p, 4),
  outQuint: (p) => 1 - Math.pow(1 - p, 5),
  inExpo: (p) => (p <= 0 ? 0 : Math.pow(2, 10 * p - 10)),
  outExpo: (p) => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p)),
  outBack: (p, s = 1.70158) => 1 + (s + 1) * Math.pow(p - 1, 3) + s * Math.pow(p - 1, 2),
  spring: (p, d = 0.72) => (p >= 1 ? 1 : 1 - Math.exp(-6.5 * p) * Math.cos(9 * p) * (1 - p * 0.2)),
};
const pulse = (t, t0, dur) => { const p = (t - t0) / dur; return p < 0 || p > 1 ? 0 : Math.sin(p * Math.PI); };
function shakeAt(t, t0, amp, dur, freq = 44) {
  const p = (t - t0) / dur;
  if (p < 0 || p > 1) return { x: 0, y: 0, r: 0 };
  const a = amp * Math.pow(1 - p, 2);
  return { x: Math.sin(t * freq * 6.1) * a, y: Math.cos(t * freq * 4.3) * a * 0.8, r: Math.sin(t * freq * 5.2) * a * 0.05 };
}

// ---- element handles ----
const el = {};
['stage','blob1','blob2','blob3','grid','world','tileGlow','tileWrap','tileSvg','cap','l0','l1','limitCard','limitBar','limitDot','limitType','limitCur',
 'wordmark','wmText','wchips','winChat','imgChat','hlNotice','hlCard','winPop','imgPop','hlMain','veilS','veilD','winArt','imgArt','hlOpen','winDock','imgDock',
 'savedToast','winTheme','glassSweep','themeLabel','themeDot','themeName','term','tc0','tcur','tc1','tcur2','tc2','tcur3','sr','end','endInner','endRays','endGlow',
 'endTile','endName','endMain1','endMain2','endSub','endUrlWrap','endUrl','endCtaWrap','endCta','endNote','sparks','bug','burst','cursor','ripple','scrimTop','scrimBot',
 'noise','vig','flash','whip'].forEach((k) => { el[k] = document.getElementById(k); });
const tshots = Array.prototype.slice.call(document.querySelectorAll('.tshot'));
const tl = {};
for (let i = 1; i <= 11; i++) tl[i] = document.getElementById('tl' + i);
const sparks = [];

// ---- grain ----
el.noise.style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/></filter><rect width="256" height="256" filter="url(#n)"/></svg>')}")`;

// ---- window placement ----
// x, y = top-left of the element's untransformed box; transform (rotate/scale) pivots on `origin`.
function place(node, x, y, o) {
  o = o || {};
  const persp = o.persp == null ? 1900 : o.persp;
  const s = o.s == null ? 1 : o.s;
  node.style.transformOrigin = o.origin || '50% 50%';
  node.style.transform = `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) perspective(${persp}px) rotateX(${(o.rx || 0).toFixed(2)}deg) rotateY(${(o.ry || 0).toFixed(2)}deg) rotateZ(${(o.rz || 0).toFixed(2)}deg) scale(${s.toFixed(4)})`;
  node.style.opacity = (o.op == null ? 1 : o.op).toFixed(3);
  node.style.filter = o.blur ? `blur(${o.blur.toFixed(2)}px)` : 'none';
}
function setCrop(node, img, crop, w, srcW, srcH) {
  const k = w / crop.sw;
  node.style.width = w.toFixed(2) + 'px';
  node.style.height = (crop.sh * k).toFixed(2) + 'px';
  if (img) {
    img.style.width = (srcW * k).toFixed(2) + 'px';
    img.style.height = (srcH * k).toFixed(2) + 'px';
    img.style.left = (-crop.sx * k).toFixed(2) + 'px';
    img.style.top = (-crop.sy * k).toFixed(2) + 'px';
  }
  return k;
}

// ---- screenshots: 3720x2580 (1240x860 @3x); veils 1240x2200 ----
const SRC_W = 3720, SRC_H = 2580;
const CHAT_W = 984, CHAT_H = CHAT_W * 860 / 1240;               // 682.258
const K_CHAT = CHAT_W / 3720;
const CHAT_CROP = { sx: 0, sy: 0, sw: 3720, sh: 2580 };
const POP_CROP = { sx: 1730, sy: 120, sw: 1020, sh: 1060 };
const POP_W = 560, K_POP = POP_W / 1020;
const DOCK_CROP = { sx: 2456, sy: 0, sw: 1264, sh: 1640 };
const DOCK_FULL_W = DOCK_CROP.sw * K_CHAT;                       // 334.4
const DOCK_BIG_W = 580;
const K_DOCK = DOCK_BIG_W / DOCK_CROP.sw;

setCrop(el.winChat, el.imgChat, CHAT_CROP, CHAT_W, SRC_W, SRC_H);
setCrop(el.winPop, el.imgPop, POP_CROP, POP_W, SRC_W, SRC_H);
setCrop(el.winArt, el.imgArt, CHAT_CROP, CHAT_W, SRC_W, SRC_H);
const THEME_W = 984, THEME_H = CHAT_H;
el.winTheme.style.width = THEME_W + 'px';
el.winTheme.style.height = THEME_H + 'px';

// highlight rings inside winChat / winPop / winArt (source px -> element px)
function setRing(node, sx, sy, sw, sh, k, pad) {
  node.style.left = (sx * k - pad).toFixed(2) + 'px';
  node.style.top = (sy * k - pad).toFixed(2) + 'px';
  node.style.width = (sw * k + pad * 2).toFixed(2) + 'px';
  node.style.height = (sh * k + pad * 2).toFixed(2) + 'px';
  node.style.borderWidth = '2.5px';
}
setRing(el.hlNotice, 1390, 1256, 1671, 56, K_CHAT, 7);
setRing(el.hlCard, 1152, 1442, 1560, 180, K_CHAT, 10);
setRing(el.hlOpen, 2349, 1487, 161, 90, K_CHAT, 8);
setRing(el.hlMain, 1800 - POP_CROP.sx, 270 - POP_CROP.sy, 882, 245, K_POP, 5);

// ---- zoom math for winChat: affine blend between rest / notice / card framings ----
const ZOOM = {
  rest: { s: 1, Cx: 48, Cy: 752 },
  notice: { s: 2.0, Cx: -637.4, Cy: 350.8 },     // notice ring fully in frame, centre -> (540, 1030)
  card: { s: 2.0, Cx: -482.2, Cy: 279.42 },     // artifact card centre -> (540, 1090)
};
const CHAT_OC = { x: CHAT_W / 2, y: CHAT_H / 2 };
function zoomBlend(h1, h2) {
  const a = ZOOM.rest, b = ZOOM.notice, c = ZOOM.card;
  let s = lerp(a.s, b.s, h1), Cx = lerp(a.Cx, b.Cx, h1), Cy = lerp(a.Cy, b.Cy, h1);
  if (h2 > 0) { s = lerp(s, c.s, h2); Cx = lerp(Cx, c.Cx, h2); Cy = lerp(Cy, c.Cy, h2); }
  return { s, Cx, Cy, dx: Cx + (s - 1) * CHAT_OC.x - 48, dy: Cy + (s - 1) * CHAT_OC.y - 752 };
}

// ---- theme slots (all real app screenshots) ----
const THEMES = [
  { id: 'hall',   from: 24.375,  to: 25.3125, name: 'Midnight hallway', dot: '#173f35' },
  { id: 'rose',   from: 25.3125, to: 26.25,   name: 'Dusty rose',       dot: '#d99892' },
  { id: 'claude', from: 26.25,   to: 26.71875, name: 'Claude',          dot: '#d97757' },
  { id: 'paper',  from: 26.71875, to: 27.1875, name: 'Warm paper',      dot: '#b79a6e' },
  { id: 'glass',  from: 27.1875, to: 30.0,    name: 'Glass · your wallpaper', dot: 'linear-gradient(135deg,#8ed4ff,#263b68 55%,#ffb2d8)' },
];
const themeImgs = {};
tshots.forEach((im) => { themeImgs[im.dataset.th] = im; });

// ---- speed-round cards ----
const SR_ROWS = [
  { at: 35.72, top: 628, big: 'MCP CONNECTORS', sub: 'Streamable HTTP &amp; SSE servers, in chat', ico: 'plug' },
  { at: 37.03, top: 798, big: 'PLUGINS',        sub: 'Saved prompts behind a /command',        ico: 'slash' },
  { at: 38.44, top: 968, big: 'AUTO-CONTINUE',  sub: 'After a switch, the chat carries on',     ico: 'play' },
  { at: 39.84, top: 1138, big: 'ONE-LINE INSTALL', sub: 'PowerShell — paste it, done.', ico: 'term', cmd: '<span class="cy">irm</span> https://raw.githubusercontent.com/ayanalam21/\n  claude-auto-switcher/main/install.ps1 <span class="wn">| iex</span>' },
];
const SR_ICONS = {
  plug: '<svg viewBox="0 0 24 24" fill="none" stroke="#2B1B16" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v6"/><path d="M15 2v6"/><path d="M6 8h12v4a6 6 0 0 1-12 0z"/><path d="M12 18v4"/></svg>',
  slash: '<svg viewBox="0 0 24 24" fill="none" stroke="#2B1B16" stroke-width="2.6" stroke-linecap="round"><path d="M16 4L8 20"/><rect x="2.5" y="9.5" width="5" height="5" rx="1.4"/><rect x="16.5" y="9.5" width="5" height="5" rx="1.4"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="#2B1B16"><path d="M7 4.5v15l12-7.5z"/></svg>',
  term: '<svg viewBox="0 0 24 24" fill="none" stroke="#2B1B16" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7l4 5-4 5"/><path d="M12 17h8"/></svg>',
};
const srBuilt = SR_ROWS.map((r) => {
  const d = document.createElement('div');
  d.className = 'srint';
  d.style.top = r.top + 'px';
  const right = r.cmd ? '<span class="free">100% FREE</span>' : '<span class="chk"><svg viewBox="0 0 24 24"><use href="#checkW"/></svg></span>';
  d.innerHTML = '<div class="row"><span class="ico">' + SR_ICONS[r.ico] + '</span><div class="tx"><div class="big">' + r.big + '</div><div class="sub">' + r.sub + '</div></div>' + right + '</div>' + (r.cmd ? '<div class="cmd">' + r.cmd + '</div>' : '');
  el.sr.appendChild(d);
  return d;
});

// ---- terminal frame rows (50 columns at 30px Consolas) ----
function termRow(parts) {
  const plain = parts.map((p) => p[0]).join('');
  const pad = ' '.repeat(Math.max(0, 46 - plain.length));
  return '<span class="box">│</span> ' + parts.map((p) => '<span class="' + p[1] + '">' + p[0] + '</span>').join('') + pad + ' <span class="box">│</span>';
}
tl[2].innerHTML = '<span class="box">┌─ </span><span class="cy">Accounts</span><span class="box"> ' + '─'.repeat(37) + '┐</span>';
tl[3].innerHTML = termRow([['● Backup', 'okc'], ['   ready · active', 'dim']]);
tl[4].innerHTML = termRow([['○ Main', 'wn'], ['     out of usage · resets 9:13 PM', 'dim']]);
tl[5].innerHTML = termRow([['● Work', 'okc'], ['     ready', 'dim']]);
tl[6].innerHTML = '<span class="box">└' + '─'.repeat(48) + '┘</span>';
tl[8].innerHTML = '&nbsp;';
const TERM_LINES = [1, 2, 3, 4, 5, 6, 7, 8];
const TERM_OUT0 = 30.58, TERM_OUT_STEP = 0.072;
const TERM_CMD1 = 'cas', TERM_CMD2 = 'refactor the upload route', TERM_CMD3 = '/status';
const TERM_T_CMD1 = 30.16, TERM_T_CMD2 = 32.30, TERM_T_CMD3 = 34.70, TERM_T_ENTER2 = 33.52, TERM_T_REPLY = 33.66;

// ---- burst particles ----
const burstParts = [];
for (let i = 0; i < 30; i++) {
  const b = document.createElement('i');
  el.burst.appendChild(b);
  const a = (i / 30) * TWO_PI + Math.sin(1 + i * 7.3) * 0.35;
  burstParts.push({ node: b, angle: a, len: 26 + ((i * 37 + 11) % 46) });
}

// ---- end-card sparkles ----
const SPARKS = [
  [118, 332, 34, 0.0, 2.3], [932, 296, 28, 1.1, 1.9], [150, 640, 24, 2.2, 2.6], [948, 726, 36, 0.6, 2.1],
  [104, 980, 30, 3.1, 2.4], [962, 1012, 26, 1.7, 1.8], [196, 1318, 28, 0.9, 2.2], [958, 540, 30, 2.7, 2.5], [66, 520, 20, 1.4, 3.0],
];
SPARKS.forEach((s) => {
  const d = document.createElement('div');
  d.className = 'spark';
  d.style.left = s[0] + 'px'; d.style.top = s[1] + 'px'; d.style.width = s[2] + 'px'; d.style.height = s[2] + 'px';
  d.innerHTML = '<svg viewBox="0 0 28 28"><use href="#star4"/></svg>';
  el.sparks.appendChild(d);
  sparks.push({ node: d, ph: s[3], sp: s[4] });
});

// ---- preload every bitmap + fonts before the renderer says ready ----
const IMG_SRCS = [
  'assets/chat.png', 'assets/popover.png', 'assets/veil-switching.png', 'assets/veil-done.png', 'assets/artifact.png',
  'assets/theme-hall.png', 'assets/theme-rose.png', 'assets/theme-claude.png', 'assets/theme-paper.png', 'assets/theme-glass.png',
];
window.__ready = false;
Promise.all(IMG_SRCS.map((src) => new Promise((res) => {
  const im = new Image();
  im.onload = () => { if (im.decode) im.decode().then(res, res); else res(); };
  im.onerror = () => { console.error('image failed', src); res(); };
  im.src = src;
}))).then(() => (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve())).then(() => { window.__ready = true; });

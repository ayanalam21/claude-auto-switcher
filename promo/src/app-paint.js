'use strict';
// Master frame paint: captions, impacts, flashes, whips, cursor, bursts.

const CAP_BASE = { huge: 122, med: 86, small: 66 };
const probe = document.createElement('div');
probe.className = 'line';
probe.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;opacity:0;pointer-events:none;display:block';
const probeSpan = document.createElement('span');
probe.appendChild(probeSpan);
const capEl = document.getElementById('cap');
const fitCache = {};
function fitSize(cls, text) {
  const key = cls + '|' + text;
  if (fitCache[key] != null) return fitCache[key];
  const base = CAP_BASE[cls] || 86;
  probe.className = 'line ' + cls;
  probeSpan.style.fontSize = base + 'px';
  probeSpan.innerHTML = text;
  const w = probe.getBoundingClientRect().width;
  const f = w > 916 ? Math.floor((base * 916 / w) * 10) / 10 : base;
  fitCache[key] = f;
  return f;
}
capEl.appendChild(probe);

function setCap(t, spec, capPulse) {
  const cap = el.cap, l0 = el.l0, l1 = el.l1;
  const cls = spec.cls || 'med';
  const html = spec.html || ['', ''];
  const plain = [
    (spec.fit && spec.fit[0]) || (html[0] || '').replace(/<[^>]+>/g, '') || (spec.typed0 ? 'IT KEPT TYPING.' : ''),
    (spec.fit && spec.fit[1]) || (html[1] || '').replace(/<[^>]+>/g, ''),
  ];
  l0.className = 'line ' + cls;
  l1.className = 'line ' + cls;
  const kids = [l0.firstElementChild, l1.firstElementChild];
  for (let i = 0; i < 2; i++) {
    const sp = kids[i];
    const h = html[i] || '';
    if (sp.dataset.h !== h) { sp.innerHTML = h; sp.dataset.h = h; }
    if (plain[i] && plain[i].trim()) {
      const f = fitSize(cls, plain[i]);
      if (sp.dataset.fs !== String(f)) { sp.style.fontSize = f.toFixed(1) + 'px'; sp.dataset.fs = String(f); }
    }
    const d = i === 0 ? 0 : (spec.l1Delay || 0.09);
    const pin = clamp((t - (spec.on + d)) / 0.32);
    const e = E.outQuart(pin);
    const pout = clamp((t - (spec.out + i * 0.03)) / 0.17);
    sp.style.transform = `translate3d(0, ${((1 - e) * 112).toFixed(2)}%, 0)`;
    const ln = i ? l1 : l0;
    ln.style.opacity = (1 - E.inQuad(pout)).toFixed(3);
    ln.style.transform = `scale(${(1 + 0.04 * pout).toFixed(4)})`;
  }
  cap.style.opacity = '1';
  let hit = 0;
  const sp1 = capPulse ? pulse(t, capPulse[0], capPulse[1]) : 0;
  const sp0 = Math.exp(-Math.max(0, t - spec.on) * 13) * (t >= spec.on ? 1 : 0);
  hit = Math.max(sp0, sp1);
  const rot = sp1 > 0 ? Math.sin((t - capPulse[0]) * 42) * 1.15 * sp1 : 0;
  cap.style.transform = `scale(${(1 + 0.03 * hit).toFixed(4)}) rotate(${rot.toFixed(2)}deg)`;
}

// camera nudges at the hits (time, dur, amp px)
const IMPULSES = [
  [0.0, 0.36, 10], [3.75, 0.32, 9], [9.375, 0.3, 7], [11.25, 0.44, 15], [13.08, 0.26, 5],
  [16.875, 0.34, 9], [20.625, 0.3, 8], [21.52, 0.24, 4], [23.34, 0.16, 3], [24.375, 0.34, 10],
  [25.3125, 0.2, 4], [26.25, 0.2, 4], [26.71875, 0.2, 4], [27.1875, 0.22, 5], [30.0, 0.3, 7],
  [35.625, 0.32, 9], [37.03, 0.2, 4], [38.44, 0.2, 4], [39.84, 0.2, 5], [41.25, 0.46, 15],
];
// white-hot flashes (time, dur, peak, colour)
const FLASHES = [
  [0.0, 0.32, 0.4, '#FFE4C8'], [3.75, 0.34, 0.55, '#FFE4C8'], [11.25, 0.44, 0.66, '#FFE9D2'], [13.06, 0.28, 0.4, '#FFE4C8'],
  [16.875, 0.3, 0.38, '#FFE6CC'], [20.625, 0.3, 0.44, '#FFE6CC'], [24.375, 0.32, 0.4, '#FFE6CC'], [25.3125, 0.22, 0.16, '#FFE6CC'],
  [26.25, 0.22, 0.16, '#FFE6CC'], [26.71875, 0.22, 0.16, '#FFE6CC'], [27.1875, 0.34, 0.26, '#DCF1FF'], [30.0, 0.28, 0.34, '#FFE4C8'],
  [35.625, 0.3, 0.5, '#FFE4C8'], [37.03, 0.22, 0.2, '#FFDDBE'], [38.44, 0.22, 0.2, '#FFDDBE'], [39.84, 0.22, 0.22, '#FFDDBE'],
  [41.25, 0.5, 0.85, '#FFE9D6'],
];
// whip streaks (time, dur, angle, strength)
const WHIPS = [
  [3.68, 0.34, 100, 1.0], [11.08, 0.32, 96, 1.1], [16.8, 0.32, 100, 0.9], [20.52, 0.32, 96, 1.0],
  [24.3, 0.34, 100, 1.0], [29.93, 0.32, 90, 0.85], [35.53, 0.32, 100, 0.9], [41.16, 0.32, 96, 1.15],
];

window.__duration = 45;
window.__seek = function (tIn) {
  const t = Math.max(0, Math.min(45, +tIn));

  // ---------------- ambience ----------------
  el.blob1.style.transform = `translate3d(${(Math.sin(t * 0.45) * 60).toFixed(1)}px, ${(Math.cos(t * 0.38) * 50).toFixed(1)}px, 0) scale(${(1 + 0.06 * Math.sin(t * 0.7)).toFixed(3)})`;
  el.blob2.style.transform = `translate3d(${(Math.cos(t * 0.4) * 70).toFixed(1)}px, ${(Math.sin(t * 0.33) * 60).toFixed(1)}px, 0) scale(${(1 + 0.07 * Math.cos(t * 0.6)).toFixed(3)})`;
  el.blob3.style.transform = `translate3d(${(Math.sin(t * 0.52 + 1) * 50).toFixed(1)}px, ${(Math.cos(t * 0.41 + 1) * 40).toFixed(1)}px, 0)`;
  el.grid.style.backgroundPosition = `0px ${((t * 20) % 72).toFixed(1)}px`;
  el.grid.style.opacity = (0.3 + 0.1 * Math.sin(t * 1.5) + (t >= 3.75 && t < 40.0 ? 0.1 : 0)).toFixed(3);
  const gi = Math.round(t * 30);
  el.noise.style.backgroundPosition = `${(gi * 73) % 256}px ${(gi * 151) % 256}px`;

  // ---------------- per-frame reset ----------------
  const S = { capSpec: null, capPulse: null, cursor: null, ripple: null, burst: null };
  el.tileWrap.style.opacity = 0; el.tileGlow.style.opacity = 0; el.limitCard.style.opacity = 0; el.wordmark.style.opacity = 0;
  el.winChat.style.opacity = 0; el.winPop.style.opacity = 0; el.winArt.style.opacity = 0; el.winDock.style.opacity = 0; el.winTheme.style.opacity = 0;
  el.veilS.style.display = 'none'; el.veilD.style.display = 'none';
  el.savedToast.style.opacity = 0; el.themeLabel.style.opacity = 0; el.term.style.opacity = 0; el.end.style.opacity = 0;
  el.bug.style.opacity = 0; el.bug.style.transform = 'none'; el.burst.style.opacity = 0; el.flash.style.opacity = 0;
  el.whip.style.opacity = 0; el.whip.style.background = 'none'; el.whip.style.boxShadow = 'none';
  el.cursor.style.opacity = 0; el.ripple.style.opacity = 0;
  el.hlNotice.style.opacity = 0; el.hlCard.style.opacity = 0; el.hlOpen.style.opacity = 0; el.hlMain.style.opacity = 0;
  el.glassSweep.style.opacity = 0;
  el.winTheme.style.filter = 'none';
  el.winChat.style.filter = 'none';
  el.winDock.style.boxShadow = '';
  srBuilt.forEach((d) => { d.style.opacity = 0; });
  tshots.forEach((im) => { im.style.display = 'none'; });
  el.tileSvg.style.transform = 'none';

  // ---------------- scenes ----------------
  if (t < 3.75) sceneHook(t, S);
  else if (t < 7.5) sceneReveal(t, S);
  else if (t < 13.125) sceneSwitch(t, S);
  else if (t < 16.875) sceneHandoff(t, S);
  else if (t < 24.375) sceneArtifacts(t, S);
  else if (t < 30.0) sceneThemes(t, S);
  else if (t < 35.625) sceneTerminal(t, S);
  else if (t < 41.25) sceneSpeed(t, S);
  else sceneEnd(t, S);

  // ---------------- captions ----------------
  if (S.capSpec) setCap(t, S.capSpec, S.capPulse);
  else { el.cap.style.opacity = '0'; el.cap.style.transform = 'none'; }

  // ---------------- brand bug (top-left safe corner) ----------------
  if (t >= 1.15 && t < 41.05) {
    const bp = clamp(P(t, 1.15, 1.44) + (t >= 5.56 && t < 6.2 ? 0 : 0));
    const eb = E.outBack(bp, 1.8);
    el.bug.style.opacity = clamp(bp * 3.6).toFixed(3);
    el.bug.style.transform = `translate3d(0, ${((1 - eb) * -26 + Math.sin(t * 1.2) * 1.4).toFixed(2)}px, 0)`;
  }

  // ---------------- burst ----------------
  if (S.burst) {
    const b = S.burst;
    const bp = (t - b.t0) / b.dur;
    if (bp > 0 && bp < 1) {
      el.burst.style.opacity = '1';
      burstParts.forEach((h, i) => {
        if (!b.dense && i % 2 === 1) { h.node.style.opacity = '0'; return; }
        const vary = 0.7 + 0.3 * (((i * 13) % 7) / 7);
        const r = b.r0 + E.outExpo(bp) * b.spread * vary;
        const x = b.cx + Math.cos(h.angle) * r, y = b.cy + Math.sin(h.angle) * r * 0.92;
        h.node.style.opacity = (1 - bp).toFixed(3);
        h.node.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0) rotate(${(h.angle * 180 / Math.PI + 90).toFixed(1)}deg) scaleY(${(h.len / 48 * (0.45 + E.outCubic(bp) * 0.85)).toFixed(3)}) scaleX(${(1 - 0.55 * bp).toFixed(3)})`;
      });
    }
  }

  // ---------------- flash ----------------
  {
    let best = 0, col = '#FFE9D2';
    for (const f of FLASHES) {
      const p = (t - f[0]) / f[1];
      if (p < 0 || p > 1) continue;
      const v = p < 0.1 ? p / 0.1 : Math.pow(1 - (p - 0.1) / 0.9, 2.1);
      if (f[2] * v > best) { best = f[2] * v; col = f[3]; }
    }
    if (best > 0.003) { el.flash.style.background = col; el.flash.style.opacity = best.toFixed(3); }
  }
  // ---------------- whip streaks ----------------
  for (const w of WHIPS) {
    const p = (t - w[0]) / w[1];
    if (p < 0 || p > 1) continue;
    const a = Math.sin(p * Math.PI) * w[3];
    el.whip.style.opacity = '1';
    el.whip.style.background = `repeating-linear-gradient(${w[2]}deg, rgba(255,220,190,0) 0px, rgba(255,220,190,${(0.11 * a).toFixed(3)}) 12px, rgba(255,220,190,0) 24px, rgba(28,15,12,${(0.42 * a).toFixed(3)}) 38px, rgba(28,15,12,0) 66px)`;
    el.whip.style.boxShadow = `inset 0 0 220px ${Math.round(120 * a)}px rgba(18,9,7,${(0.85 * Math.min(1, a)).toFixed(3)})`;
  }

  // ---------------- cursor + ripple ----------------
  if (S.cursor && S.cursor.op > 0.01) {
    const c = S.cursor;
    el.cursor.style.opacity = clamp(c.op).toFixed(3);
    el.cursor.style.transform = `translate3d(${c.x.toFixed(1)}px, ${c.y.toFixed(1)}px, 0) scale(${(c.s || 1).toFixed(3)})`;
  }
  if (S.ripple) {
    const r = S.ripple;
    const rp = (t - r[0]) / r[3];
    if (rp > 0 && rp < 1) {
      el.ripple.style.opacity = (1 - rp).toFixed(3);
      el.ripple.style.transform = `translate3d(${r[1].toFixed(1)}px, ${r[2].toFixed(1)}px, 0) translate(-50%,-50%) scale(${(0.3 + E.outCubic(rp) * 1.6).toFixed(3)})`;
    }
  }

  // ---------------- world shake ----------------
  let shx = 0, shy = 0;
  for (const im of IMPULSES) { const s = shakeAt(t, im[0], im[2], im[1]); shx += s.x; shy += s.y; }
  el.world.style.transform = `translate3d(${shx.toFixed(2)}px, ${shy.toFixed(2)}px, 0)`;

  // ---------------- stage breathing ----------------
  const breathe = 1 + 0.005 * Math.sin(t * 1.7);
  el.stage.style.transform = `scale(${breathe.toFixed(5)})`;
};
window.__seek(0);

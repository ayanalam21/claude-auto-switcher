'use strict';
// Scenes B — themes, terminal, speed round, end card.

// ============================================================
//  SCENE 6 — THEMES  (24.375 – 30.0)
// ============================================================
function sceneThemes(t, S) {
  // active slot
  let idx = 0;
  for (let i = 0; i < THEMES.length; i++) if (t >= THEMES[i].from) idx = i;
  const th = THEMES[idx];
  const local = t - th.from;

  // entrance flip of the whole window at 24.375 (rows 2+ just swap in place)
  const enter = idx === 0 ? P(t, 24.375, 24.78) : 1;
  const ee = E.outCubic(clamp(enter));
  // glass push-in around its centre (540, 1086)
  const zG = idx === 4 ? E.inOutCubic(P(t, 27.9, 29.0)) : 0;
  const yBase = 752 + Math.sin(t * 1.2 + 0.4) * 4;
  const rz = lerp(-5.5, -1.1, ee) + (idx % 2 ? 1 : -1) * 0.5 * Math.sin(t * 0.9) + (t >= 29.55 ? (t - 29.55) * 2.2 : 0);
  const ry = lerp(28, 4.5, ee) + Math.sin(t * 0.66) * 1.7;
  const rx = lerp(7, 1.6, ee) + Math.sin(t * 0.77 + 1) * 0.7;
  const s = lerp(0.84, 1, ee) * (1 + 0.115 * zG);
  place(el.winTheme, 48, yBase, {
    rz, ry, rx, s, op: clamp(enter * 6), persp: 1900,
    origin: `${(540 - 48).toFixed(1)}px ${(1086 - yBase).toFixed(1)}px`,
  });
  el.winTheme.style.borderRadius = '26px';

  // paint the slot pixels
  tshots.forEach((im) => { if (im.dataset.th === th.id) im.style.display = 'block'; });
  const cur = themeImgs[th.id];
  let flip = 1, bright = 1;
  if (idx > 0) {
    const p = clamp(local / 0.22);
    flip = Math.max(0.02, E.outBack(p, 1.5));
    bright = 0.72 + 0.28 * E.outCubic(p);
  }
  cur.style.transformOrigin = '50% 50%';
  cur.style.transform = `scaleY(${flip.toFixed(4)})`;
  cur.style.filter = `brightness(${bright.toFixed(3)})`;
  el.winTheme.style.filter = 'none';

  // glass sweep across the real wallpaper screenshot
  if (idx === 4) {
    const sp = P(t, 27.28, 28.0);
    if (sp > 0 && sp < 1) {
      el.glassSweep.style.opacity = Math.sin(sp * Math.PI).toFixed(3);
      el.glassSweep.style.transform = `translateX(${lerp(-300, 1150, sp).toFixed(1)}px) skewX(-18deg)`;
    }
  }

  // label pill
  const lp = idx === 0 ? P(t, 24.52, 24.78) : clamp(local / 0.2);
  const el2 = E.outBack(clamp(lp), 1.5);
  el.themeLabel.style.opacity = (clamp(lp * 2.5) * clamp((29.94 - t) / 0.3)).toFixed(3);
  el.themeLabel.style.transform = `translate3d(0, ${((1 - el2) * 24 + Math.sin(t * 1.4) * 2).toFixed(2)}px, 0) scale(${(0.8 + 0.2 * el2).toFixed(4)})`;
  el.themeDot.style.background = th.dot.indexOf('linear') === 0 ? th.dot : th.dot;
  el.themeName.textContent = th.name;

  // captions
  if (t >= 24.5 && t < 25.86) S.capSpec = { on: 24.5, out: 25.68, cls: 'huge', html: [`SAME CHAT.`, `NEW <span class="coral">ROOM.</span>`] };
  else if (t >= 26.0 && t < 27.1) S.capSpec = { on: 26.0, out: 26.94, cls: 'huge', html: [`ONE CLICK.`, `NEW <span class="coral">MOOD.</span>`] };
  else if (t >= 27.36 && t < 28.5) S.capSpec = { on: 27.36, out: 28.36, cls: 'med', html: [`<span class="coral">GLASS</span> OVER`, `YOUR WALLPAPER.`], fit: ['GLASS OVER', 'YOUR WALLPAPER.'] };
  else if (t >= 28.66 && t < 29.86) S.capSpec = { on: 28.66, out: 29.7, cls: 'med', html: [`A MOOD FOR`, `EVERY <span class="gold">SESSION.</span>`] };
}

// ============================================================
//  SCENE 7 — TERMINAL  (30.0 – 35.625)
// ============================================================
function sceneTerminal(t, S) {
  const inP = clamp(P(t, 29.98, 30.42));
  const ei = E.outQuint(inP);
  const outP = E.inCubic(P(t, 35.34, 35.625));
  const pulseBeat = 1 + 0.006 * pulse(t % 0.46875, 0, 0.46875);
  el.term.style.opacity = (clamp(P(t, 29.98, 30.1)) * (1 - outP)).toFixed(3);
  el.term.style.transform = `translate3d(${(Math.sin(t * 0.9) * 3).toFixed(2)}px, ${(lerp(560, 0, ei) - outP * 620).toFixed(2)}px, 0) perspective(1900px) rotateX(${lerp(18, 1.3, ei).toFixed(2)}deg) rotateY(${(Math.sin(t * 0.7) * 1.8).toFixed(2)}deg) rotateZ(${(lerp(-3, -1.0, ei) + Math.sin(t * 0.8 + 1) * 0.6).toFixed(2)}deg) scale(${(lerp(0.9, 1, ei) * pulseBeat * (1 - 0.04 * outP)).toFixed(4)})`;

  // prompt 1: "cas"
  const n0 = Math.floor(clamp((t - TERM_T_CMD1) / 0.112, 0, 3));
  el.tc0.textContent = TERM_CMD1.slice(0, n0);
  el.tcur.style.opacity = (t > 30.03 && t < 30.56) ? ((t < 30.5 || t > 30.53) ? '1' : '0') : '0';

  // command output rows appear one by one
  for (let j = 0; j < TERM_LINES.length; j++) {
    const node = tl[TERM_LINES[j]];
    const at = TERM_OUT0 + j * TERM_OUT_STEP;
    const p = clamp((t - at) / 0.085);
    node.style.opacity = E.outCubic(p).toFixed(3);
    node.style.transform = `translate3d(${((1 - E.outCubic(p)) * -12).toFixed(2)}px, 0, 0)`;
    node.style.height = p > 0 ? '45px' : '0px';
  }
  // prompt 2 + typed command
  {
    const node = tl[9];
    const p = clamp((t - 31.16) / 0.085);
    node.style.opacity = E.outCubic(p).toFixed(3);
    node.style.transform = `translate3d(${((1 - E.outCubic(p)) * -12).toFixed(2)}px, 0, 0)`;
    node.style.height = p > 0 ? '45px' : '0px';
    const n1 = Math.floor(clamp((t - TERM_T_CMD2) / 0.058, 0, TERM_CMD2.length));
    el.tc1.textContent = TERM_CMD2.slice(0, n1);
    let curOp = 0;
    if (t > 31.16 && t < TERM_T_ENTER2) curOp = t < TERM_T_CMD2 ? (Math.floor(t * 6.4) % 2 === 0 ? 1 : 0) : 1;
    else if (t >= TERM_T_ENTER2 && t < TERM_T_ENTER2 + 0.1) curOp = 1;
    el.tcur2.style.opacity = String(curOp);
  }
  // reply + next prompt
  for (const [node, at] of [[tl[10], TERM_T_REPLY], [tl[11], 33.86]]) {
    const p = clamp((t - at) / 0.095);
    node.style.opacity = E.outCubic(p).toFixed(3);
    node.style.transform = `translate3d(0, ${((1 - E.outCubic(p)) * 10).toFixed(2)}px, 0)`;
    node.style.height = p > 0 ? '45px' : '0px';
  }
  const n3 = Math.floor(clamp((t - TERM_T_CMD3) / 0.07, 0, TERM_CMD3.length));
  el.tc2.textContent = TERM_CMD3.slice(0, n3);
  let cur3 = 0;
  if (t > 33.86 && t < 35.3) cur3 = t < TERM_T_CMD3 ? (Math.floor(t * 6.4) % 2 === 0 ? 1 : 0) : 1;
  el.tcur3.style.opacity = String(cur3);

  // captions
  if (t >= 30.12 && t < 31.32) S.capSpec = { on: 30.12, out: 31.14, cls: 'huge', html: [`PREFER THE`, `<span class="coral">TERMINAL?</span>`] };
  else if (t >= 31.42 && t < 32.64) S.capSpec = { on: 31.42, out: 32.46, cls: 'huge', html: [`JUST TYPE`, `<span class="coral">CAS.</span>`], fit: ['JUST TYPE', 'CAS.'] };
  else if (t >= 32.74 && t < 35.28) S.capSpec = { on: 32.74, out: 35.08, cls: 'med', html: [`FULL CHAT`, `IN YOUR <span class="coral">TERMINAL.</span>`], fit: ['FULL CHAT', 'IN YOUR TERMINAL.'] };
}

// ============================================================
//  SCENE 8 — SPEED ROUND  (35.625 – 41.25)
// ============================================================
function sceneSpeed(t, S) {
  const exit = E.inCubic(P(t, 40.98, 41.25));
  srBuilt.forEach((d, i) => {
    const r = SR_ROWS[i];
    const local = t - r.at;
    if (local < 0 || exit >= 1) return;
    const dir = i % 2 ? 1 : -1;
    const pin = clamp(local / 0.24);
    const ein = E.outBack(pin, 1.9);
    const ping = pulse(local, 0, 0.5);
    d.style.opacity = (clamp(local * 40) * (1 - exit)).toFixed(3);
    d.style.boxShadow = `0 28px 70px -26px rgba(0,0,0,.85), inset 0 1px 0 rgba(255,220,190,${(0.18 + 0.5 * ping).toFixed(3)}), 0 0 0 ${(1.5 + 1.5 * ping).toFixed(2)}px rgba(255,179,122,${(0.15 + 0.5 * ping).toFixed(3)}), 0 0 ${(60 + 70 * ping).toFixed(0)}px -30px rgba(247,159,108,${(0.4 + 0.5 * ping).toFixed(3)})`;
    d.style.transform = `translate3d(${((1 - ein) * dir * 460).toFixed(2)}px, ${(((1 - E.outCubic(pin)) * 22) + Math.sin(t * 1.9 + i) * 3).toFixed(2)}px, 0) rotate(${(((1 - pin) * dir * 7 + Math.sin(t * 1.3 + i * 2) * 0.5)).toFixed(2)}deg) scale(${(0.9 + 0.1 * Math.min(ein, 1.03) + 0.022 * ping).toFixed(4)})`;
  });
  // whole stack breathes with the kick
  el.sr.style.transform = `translate3d(0, ${(Math.sin(t * 0.9) * 4 - exit * 160).toFixed(2)}px, 0) scale(${(1 + 0.012 * Math.max(0, Math.cos((t % 0.46875) / 0.46875 * TWO_PI))).toFixed(4)})`;

  if (t >= 35.66 && t < 37.0) S.capSpec = { on: 35.66, out: 36.84, cls: 'huge', html: [`AND THERE'S`, `<span class="coral">MORE.</span>`] };
  else if (t >= 37.1 && t < 41.1) S.capSpec = { on: 37.1, out: 40.94, cls: 'med', html: [`EVERYTHING.`, `ALL AT <span class="gold">ONCE.</span>`] };
}

// ============================================================
//  SCENE 9 — END CARD  (41.25 – 45.0)
// ============================================================
function sceneEnd(t, S) {
  const t0 = 41.25;
  el.end.style.opacity = clamp(P(t, t0, t0 + 0.08)).toFixed(3);
  const pIn = clamp(P(t, t0, t0 + 0.5));
  const push = 1 + 0.028 * E.inOutCubic(P(t, t0, 45.0));
  el.endInner.style.transform = `scale(${(lerp(1.14, 1, E.outExpo(pIn)) * push).toFixed(4)})`;

  // halo + rays
  el.endGlow.style.opacity = (clamp(P(t, t0 + 0.02, t0 + 0.55)) * (0.86 + 0.1 * Math.sin(t * 2.6))).toFixed(3);
  el.endGlow.style.transform = `scale(${(1 + 0.05 * Math.sin(t * 1.9)).toFixed(4)})`;
  const rayIn = P(t, t0 + 0.04, t0 + 0.8);
  el.endRays.style.opacity = (clamp(rayIn) * 0.9).toFixed(3);
  el.endRays.style.transform = `rotate(${(t * 9).toFixed(2)}deg) scale(${(0.82 + 0.18 * E.outCubic(clamp(rayIn)) + 0.02 * Math.sin(t * 2.2)).toFixed(4)})`;

  // tile
  const pt = clamp(P(t, t0 + 0.08, t0 + 0.5));
  const et = E.outBack(pt, 2.3);
  el.endTile.style.opacity = clamp(pt * 5).toFixed(3);
  el.endTile.style.transform = `translate3d(0, ${(((1 - et) * 60) + Math.sin(t * 1.6) * 5).toFixed(2)}px, 0) scale(${(0.45 + 0.55 * et).toFixed(4)}) rotate(${((1 - et) * -22 + Math.sin(t * 1.2) * 2).toFixed(2)}deg)`;
  el.endTile.firstElementChild.style.transform = `rotate(${((t - t0) * 26).toFixed(2)}deg)`;

  // wordmark
  const pn = clamp(P(t, t0 + 0.24, t0 + 0.62));
  el.endName.style.opacity = clamp(pn * 3.2).toFixed(3);
  el.endName.style.transform = `translate3d(0, ${((1 - E.outQuint(pn)) * 44).toFixed(2)}px, 0) scale(${(0.9 + 0.1 * clamp(E.outBack(pn, 1.4))).toFixed(4)})`;

  // headline lines
  const pm1 = clamp(P(t, t0 + 0.46, t0 + 0.8));
  el.endMain1.style.opacity = clamp(pm1 * 3.2).toFixed(3);
  el.endMain1.style.transform = `translate3d(0, ${((1 - E.outQuint(pm1)) * 70).toFixed(2)}px, 0) scale(${lerp(1.16, 1, E.outCubic(pm1)).toFixed(4)})`;
  const pm2 = clamp(P(t, t0 + 0.58, t0 + 0.94));
  el.endMain2.style.opacity = clamp(pm2 * 3.2).toFixed(3);
  el.endMain2.style.transform = `translate3d(0, ${((1 - E.outQuint(pm2)) * 70).toFixed(2)}px, 0) scale(${lerp(1.16, 1, E.outCubic(pm2)).toFixed(4)})`;

  const ps = clamp(P(t, t0 + 0.82, t0 + 1.14));
  el.endSub.style.opacity = E.outCubic(ps).toFixed(3);
  el.endSub.style.transform = `translate3d(0, ${((1 - E.outCubic(ps)) * 26).toFixed(2)}px, 0)`;
  el.endSub.style.width = '1080px';

  const pu = clamp(P(t, t0 + 1.06, t0 + 1.38));
  el.endUrlWrap.style.opacity = clamp(pu * 3.5).toFixed(3);
  el.endUrlWrap.style.transform = `translate3d(0, ${((1 - E.outBack(pu, 1.4)) * 30).toFixed(2)}px, 0) scale(${(0.88 + 0.12 * E.outBack(pu, 1.6)).toFixed(4)})`;
  el.endUrl.style.boxShadow = `inset 0 0 0 2px rgba(255,179,122,${(0.55 + 0.25 * Math.sin(t * 3.2)).toFixed(3)}), 0 22px 50px -18px rgba(0,0,0,.75), 0 0 ${(26 + 10 * Math.sin(t * 3.2)).toFixed(1)}px -4px rgba(247,159,108,.5)`;

  const pc = clamp(P(t, t0 + 1.34, t0 + 1.68));
  el.endCtaWrap.style.opacity = clamp(pc * 3.5).toFixed(3);
  el.endCtaWrap.style.transform = `translate3d(0, ${((1 - E.outBack(pc, 1.5)) * 30).toFixed(2)}px, 0) scale(${(0.84 + 0.16 * E.outBack(pc, 1.8)).toFixed(4)})`;
  el.endCta.style.transform = `scale(${(1 + 0.032 * Math.sin((t - 42.6) * TWO_PI / 1.05)).toFixed(4)})`;

  const pnote = clamp(P(t, t0 + 1.62, t0 + 1.92));
  el.endNote.style.opacity = E.outCubic(pnote).toFixed(3);
  el.endNote.style.transform = `translate3d(0, ${((1 - E.outCubic(pnote)) * 16).toFixed(2)}px, 0)`;

  // sparkles
  const vis = clamp(P(t, t0 + 0.9, t0 + 1.6));
  sparks.forEach((sp) => {
    const tw = 0.5 + 0.5 * Math.sin(t * sp.sp * 2.2 + sp.ph);
    sp.node.style.opacity = (vis * (0.2 + 0.8 * tw * tw)).toFixed(3);
    sp.node.style.transform = `translate3d(0, ${(-t * 3).toFixed(1)}px, 0) rotate(${(t * 36 + sp.ph * 70).toFixed(1)}deg) scale(${(0.55 + 0.55 * tw).toFixed(3)})`;
  });

  // burst + flash handled in paint (S)
  if (t < t0 + 0.82) S.burst = { t0: t0 + 0.06, cx: 540, cy: 488, spread: 520, dur: 0.76, r0: 150, dense: true };
}

'use strict';
// Scenes A — hook, reveal, auto-switch, handoff, artifacts.
// Beat grid: 128 BPM, beat = 0.46875 s, bar = 1.875 s, 45 s = 24 bars.

// ============================================================
//  SCENE 1 — HOOK  (0.000 – 3.75)
// ============================================================
function sceneHook(t, S) {
  // brand tile stamps in centre, then parks in the top-left as the brand bug
  const inP = P(t, 0.0, 0.42);
  const pop = E.outBack(clamp(inP), 2.2);
  const toCorner = E.inOutCubic(P(t, 0.86, 1.24));
  const cx = lerp(540, 95, toCorner), cy = lerp(772, 299, toCorner);
  const sc = lerp(1.12, 58 / 240, toCorner) * (0.55 + 0.45 * pop);
  el.tileWrap.style.opacity = (clamp(inP * 4) * (1 - clamp((toCorner - 0.55) / 0.45))).toFixed(3);
  if (inP > 0 && toCorner < 1) {
    el.tileWrap.style.left = (cx - 120).toFixed(2) + 'px';
    el.tileWrap.style.top = (cy - 120).toFixed(2) + 'px';
    el.tileWrap.style.transform = `scale(${sc.toFixed(4)}) rotate(${(lerp(-28, 0, E.outCubic(clamp(inP))) + Math.sin(t * 2.1) * 3).toFixed(2)}deg)`;
    el.tileSvg.style.transform = `rotate(${(t * 24).toFixed(1)}deg)`;
    el.tileGlow.style.opacity = (clamp(inP * 2) * (1 - toCorner) * 0.95).toFixed(3);
    el.tileGlow.style.left = cx.toFixed(2) + 'px';
    el.tileGlow.style.top = cy.toFixed(2) + 'px';
    el.tileGlow.style.transform = `translate(-50%,-50%) scale(${(0.9 + 0.08 * Math.sin(t * 5)).toFixed(3)})`;
  }
  if (t < 0.92) S.burst = { t0: 0.05, cx: 540, cy: 772, spread: 430, dur: 0.62, r0: 120, dense: false };

  // usage-limit card slams in
  const lcIn = P(t, 1.12, 1.52), lcOut = P(t, 3.12, 3.5);
  if (lcIn > 0) {
    const e = E.outBack(clamp(lcIn), 1.25);
    const sh = shakeAt(t, 1.12, 14, 0.36);
    const tremble = Math.sin(t * 39) * 1.5 * (t > 1.9 && t < 3.1 ? 1 : 0);
    el.limitCard.style.opacity = (clamp(lcIn * 5) * (1 - lcOut)).toFixed(3);
    el.limitCard.style.transform = `translate3d(${(sh.x + tremble).toFixed(2)}px, ${((1 - e) * 120 + sh.y + lcOut * 110).toFixed(2)}px, 0) rotate(${(lerp(-2.6, 0, E.outCubic(clamp(lcIn))) + sh.r).toFixed(2)}deg) scale(${(lerp(0.86, 1, e) * (1 - 0.05 * lcOut)).toFixed(4)})`;
    el.limitBar.style.transform = `scaleX(${lerp(1, 0.03, E.outCubic(P(t, 1.24, 2.04))).toFixed(4)})`;
    // the reply keeps typing, then stalls
    const full = 'still writing the upload handler…';
    const n = Math.floor(clamp((t - 1.5) / 0.045, 0, full.length));
    el.limitType.textContent = full.slice(0, n);
    const blink = t < 3.2 ? (n < full.length ? 1 : (Math.floor(t * 5) % 2 === 0 ? 1 : 0.15)) : 0;
    el.limitCur.style.opacity = String(blink);
    // cursor clicks the card
    const cp = P(t, 1.62, 1.95);
    if (cp > 0 && t < 3.28) {
      const tx = lerp(890, 764, E.outCubic(cp)), ty = lerp(1300, 1108, E.outCubic(cp));
      const press = (t >= 1.95 && t < 2.13) ? 0.84 : 1;
      S.cursor = { x: tx - 8, y: ty - 4, s: press, op: clamp(cp * 4) * (1 - P(t, 3.04, 3.28)) };
      S.ripple = [1.95, tx, ty + 2, 0.42];
    }
  }

  // captions
  if (t >= 0.2 && t < 1.44) {
    S.capSpec = { on: 0.2, out: 1.24, cls: 'huge', html: [`CLAUDE <span class="red">HIT</span>`, `THE <span class="red">LIMIT.</span>`] };
    S.capPulse = [1.12, 0.22];
  } else if (t >= 1.52 && t < 3.44) {
    const full = 'IT KEPT TYPING.';
    const n = Math.floor(clamp((t - 1.52) / 0.085, 0, full.length));
    const shown = full.slice(0, n);
    const html0 = (n ? shown.replace('TYPING', `<span class="coral">TYPING</span>`) : '&nbsp;');
    S.capSpec = {
      on: 1.52, out: 3.26, cls: 'med', typed0: true, l1Delay: 0.44,
      html: [html0, t > 1.52 + 0.44 ? `MID-TASK. NO WAITING.` : '&nbsp;'],
      fit: ['IT KEPT TYPING.', 'MID-TASK. NO WAITING.'],
    };
    if (n > 0 && n <= full.length) S.capPulse = [1.52 + (n - 1) * 0.085, 0.11];
  }
}

// ============================================================
//  SCENE 2 — REVEAL  (3.75 – 7.5)
// ============================================================
function sceneReveal(t, S) {
  // tile stamp -> centre of the wordmark -> glides into the brand bug slot
  const inP = P(t, 3.75, 4.12);
  const e = E.outBack(clamp(inP), 2.0);
  const toBug = E.inOutCubic(P(t, 5.28, 5.74));
  const cx = lerp(540, 95, toBug), cy = lerp(520, 299, toBug);
  const sc = lerp(1.0, 58 / 240, toBug) * (0.5 + 0.5 * e);
  el.tileWrap.style.opacity = (clamp(inP * 4) * (1 - clamp((toBug - 0.78) / 0.22))).toFixed(3);
  if (inP > 0 && toBug < 1) {
    el.tileWrap.style.left = (cx - 120).toFixed(2) + 'px';
    el.tileWrap.style.top = (cy - 120).toFixed(2) + 'px';
    el.tileWrap.style.transform = `scale(${sc.toFixed(4)}) rotate(${(lerp(-24, 0, E.outCubic(clamp(inP))) + Math.sin(t * 1.7) * 2.5).toFixed(2)}deg)`;
    el.tileSvg.style.transform = `rotate(${(t * 26).toFixed(1)}deg)`;
    el.tileGlow.style.opacity = (clamp(inP * 2) * 0.9 * (1 - toBug)).toFixed(3);
    el.tileGlow.style.left = cx.toFixed(2) + 'px';
    el.tileGlow.style.top = cy.toFixed(2) + 'px';
    el.tileGlow.style.transform = `translate(-50%,-50%) scale(${(0.95 + 0.07 * Math.sin(t * 5)).toFixed(3)})`;
  }
  if (t < 4.6) S.burst = { t0: 3.8, cx: 540, cy: 520, spread: 440, dur: 0.62, r0: 110, dense: false };

  // wordmark + chips
  const wIn = P(t, 3.92, 4.34), wOut = E.inCubic(P(t, 5.06, 5.44));
  if (wIn > 0) {
    const ew = E.outBack(clamp(wIn), 1.1);
    el.wordmark.style.opacity = (clamp(wIn * 3) * (1 - wOut)).toFixed(3);
    el.wordmark.style.transform = `translate3d(0, ${((1 - ew) * 70 - wOut * 130).toFixed(2)}px, 0) scale(${(lerp(0.8, 1, ew) * (1 - 0.08 * wOut)).toFixed(4)})`;
    for (let i = 0; i < 3; i++) {
      const p = P(t, 4.34 + i * 0.13, 4.7 + i * 0.13);
      const ec = E.outBack(clamp(p), 1.9);
      const c = el.wchips.children[i];
      c.style.opacity = clamp(p * 4).toFixed(3);
      c.style.transform = `translate3d(0, ${((1 - ec) * 40).toFixed(2)}px, 0) scale(${(0.7 + 0.3 * ec).toFixed(4)}) rotate(${((1 - ec) * (i - 1) * 9).toFixed(2)}deg)`;
    }
  }

  // hero chat window rises from the bottom and settles into the standard hero pose
  const wIn2 = P(t, 5.12, 5.96);
  if (wIn2 > 0) {
    const ew = E.outQuint(clamp(wIn2));
    const settled = ew >= 0.999;
    const bob = settled ? Math.sin(t * 1.25) * 7 : 0;
    const x = 48;
    const y = settled ? 752 + bob : lerp(1480, 752, ew);
    const rz = settled ? -2.6 + Math.sin(t * 0.85 + 0.3) * 0.9 : lerp(13, -2.6, ew) + Math.sin(t * 0.85 + 0.3) * 0.9;
    const ry = settled ? 4 + Math.sin(t * 0.7) * 1.8 : lerp(-22, 4, ew) + Math.sin(t * 0.7) * 1.8;
    const rx = settled ? 1.8 + Math.sin(t * 0.8 + 1) * 0.9 : lerp(24, 1.8, ew) + Math.sin(t * 0.8 + 1) * 0.9;
    place(el.winChat, x, y, { rz, ry, rx, s: lerp(0.9, 1, ew), op: clamp(wIn2 * 5), persp: 1900 });
  }

  if (t >= 5.56 && t < 7.38) {
    S.capSpec = { on: 5.56, out: 7.22, cls: 'med', html: [`A REAL <span class="coral">CLAUDE</span> CHAT`, `FOR WINDOWS.`] };
  }
}

// ============================================================
//  SCENE 3 — AUTO-SWITCH  (7.5 – 13.125)
// ============================================================
function sceneSwitch(t, S) {
  if (t < 9.375) {
    // hero chat, settling; the real account picker pops over it
    const settle = E.inOutCubic(P(t, 7.5, 8.2));
    const bob = Math.sin(t * 1.25) * 7;
    place(el.winChat, 48, 752 + bob, {
      rz: -2.6 + 0.5 * settle + Math.sin(t * 0.85 + 0.3) * 0.9,
      ry: 4 + 2.4 * settle + Math.sin(t * 0.7) * 1.8,
      rx: 1.8 + 0.7 * settle + Math.sin(t * 0.8 + 1) * 0.9,
      s: 1 + 0.02 * settle, op: 1, persp: 1900,
    });
    const pIn = P(t, 7.95, 8.36), pOut = P(t, 9.22, 9.4);
    if (pIn > 0) {
      const ep = E.outBack(clamp(pIn), 1.15);
      const px = lerp(575, 462, ep), py = lerp(1000, 784, ep) + Math.sin(t * 1.45 + 0.7) * 6 * clamp(pIn);
      place(el.winPop, px, py, {
        rz: lerp(8, 2.2, ep) + Math.sin(t * 0.95) * 0.8, ry: lerp(-20, -4, ep), rx: lerp(9, 2, ep),
        s: lerp(0.8, 1, ep), op: clamp(pIn * 5) * (1 - pOut), persp: 1800,
      });
      // ring on the real "Main · Out of usage" row
      const ringIn = P(t, 8.3, 8.56), ringOut = P(t, 9.0, 9.18);
      el.hlMain.style.opacity = (clamp(ringIn) * (1 - ringOut)).toFixed(3);
      el.hlMain.style.transform = `scale(${(1 + 0.022 * Math.sin((t - 8.3) * TWO_PI / 0.75)).toFixed(4)})`;
      // cursor picks Main
      const cIn = P(t, 8.1, 8.28), cMove = E.inOutCubic(P(t, 8.28, 8.66)), cOut = P(t, 9.04, 9.24);
      if (cIn > 0) {
        const tx = px + 65.88, ty = py + 165.18;   // centre of Main row inside the popover crop
        const cx = lerp(tx + 120, tx, cMove), cy = lerp(ty + 230, ty, cMove);
        S.cursor = { x: cx - 8, y: cy - 4, s: (t >= 8.7 && t < 8.86) ? 0.84 : 1, op: clamp(cIn * 4) * (1 - cOut) };
      }
    }
    if (t >= 7.72 && t < 9.34) {
      S.capSpec = { on: 7.72, out: 9.16, cls: 'med', html: [`ONE ACCOUNT <span class="red">OUT?</span>`, `IT <span class="coral">SWITCHES</span> ITSELF.`] };
    }
  } else if (t < 11.25) {
    // switching portal (real app screen, portrait)
    const inP = P(t, 9.375, 9.66), outP = E.inCubic(P(t, 11.1, 11.25));
    const esc = E.outCubic(clamp(inP));
    const s = lerp(1.24, 1.0, esc) + 0.05 * E.inOutCubic(P(t, 9.75, 11.22));
    el.veilS.style.display = 'block';
    el.veilS.style.opacity = (clamp(inP * 4) * (1 - outP)).toFixed(3);
    el.veilS.style.transform = `scale(${s.toFixed(4)}) rotate(${(Math.sin(t * 1.3) * 0.7).toFixed(2)}deg)`;
    if (t >= 9.42 && t < 11.2) {
      S.capSpec = { on: 9.42, out: 11.0, cls: 'med', html: [`MAIN IS <span class="red">OUT.</span>`, `SWITCHING TO <span class="coral">BACKUP.</span>`] };
    }
  } else {
    // landed: "SWITCHED / Ready — carrying on as Backup", then zoom through into the chat
    const inP = P(t, 11.25, 11.52), outP = E.inCubic(P(t, 12.7, 13.125));
    const push = E.inOutCubic(P(t, 11.56, 12.72));
    const s = lerp(1.22, 1.0, E.outCubic(clamp(inP))) * (1 + 0.045 * push) * (1 + 0.8 * outP);
    el.veilD.style.display = 'block';
    el.veilD.style.opacity = (clamp(inP * 5) * (1 - clamp(outP * 1.15))).toFixed(3);
    el.veilD.style.transform = `scale(${s.toFixed(4)})`;
    if (t < 12.1) S.burst = { t0: 11.26, cx: 540, cy: 838, spread: 470, dur: 0.68, r0: 150, dense: true };
    if (t >= 11.34 && t < 12.86) {
      S.capSpec = { on: 11.34, out: 12.72, cls: 'huge', html: [`<span class="green">SWITCHED.</span>`, `BACKUP IS READY.`] };
      S.capPulse = [11.25, 0.26];
    }
  }
}

// ============================================================
//  SCENE 4 — HANDOFF  (13.125 – 16.875)
// ============================================================
function sceneHandoff(t, S) {
  // chat window waits at the right, pushes into the switch notice, then slides to the card
  const inP = P(t, 13.0, 13.44);
  const e = E.outCubic(clamp(inP));
  const h1 = E.inOutCubic(P(t, 14.48, 15.3));
  const h2 = E.inOutCubic(P(t, 16.02, 16.78));
  const zs = zoomBlend(h1, h2);
  const rotF = 1 - clamp(h1 * 2.2);
  const bob = Math.sin(t * 1.25) * 7 * rotF;
  const x = 48 + zs.dx + (1 - e) * 34;
  const y = 752 + bob + zs.dy;
  place(el.winChat, x, y, {
    rz: (-2.2 + 0.5 * e) * rotF + Math.sin(t * 0.85 + 0.3) * 0.9 * rotF,
    ry: (3.8 + 0.6 * e) * rotF + Math.sin(t * 0.7) * 1.8 * rotF,
    rx: (1.7 + 0.4 * e) * rotF + Math.sin(t * 0.8 + 1) * 0.9 * rotF,
    s: lerp(1.1, 1, e) * zs.s, op: clamp(inP * 3.2), persp: 1900, blur: (1 - e) * 6,
  });

  // ring on the real "Switched to Backup — …" notice
  el.hlNotice.style.opacity = (clamp(P(t, 14.55, 14.84)) * (1 - P(t, 15.86, 16.12))).toFixed(3);
  el.hlNotice.style.transform = `scale(${(1 + 0.018 * Math.sin((t - 14.55) * TWO_PI / 0.9375)).toFixed(4)})`;
  // ring arms on the artifact card for the cut
  el.hlCard.style.opacity = clamp(P(t, 16.42, 16.66)).toFixed(3);
  el.hlCard.style.transform = `scale(${(1 + 0.02 * Math.sin((t - 16.42) * TWO_PI / 0.9375)).toFixed(4)})`;

  if (t >= 13.32 && t < 14.98) {
    S.capSpec = { on: 13.32, out: 14.8, cls: 'med', html: [`THE CONVERSATION`, `<span class="coral">CARRIES OVER.</span>`] };
  } else if (t >= 15.08 && t < 16.3) {
    S.capSpec = { on: 15.08, out: 16.12, cls: 'huge', html: [`ZERO LOST`, `<span class="coral">CONTEXT.</span>`] };
  }
}

// ============================================================
//  SCENE 5 — ARTIFACTS  (16.875 – 24.375)
// ============================================================
function sceneArtifacts(t, S) {
  const punch = 1 + 0.055 * Math.exp(-Math.max(0, t - 16.875) * 8) * Math.cos((t - 16.875) * 18);
  if (t < 20.62) {
    // 5a: zoomed artifact card — cursor clicks the real Open button
    const zs = zoomBlend(1, 1);
    const outC = E.inCubic(P(t, 20.28, 20.62));
    place(el.winChat, 48 + zs.dx, 752 + zs.dy - outC * 24, {
      rz: 0.25 * Math.sin(t * 0.6), ry: 0, rx: 0,
      s: zs.s * punch * (1 - 0.04 * outC), op: 1 - outC, persp: 1900,
    });
    const ringIn = P(t, 16.875, 17.04), ringOut = P(t, 19.94, 20.2);
    el.hlCard.style.opacity = (clamp(ringIn) * (1 - ringOut)).toFixed(3);
    el.hlCard.style.transform = `scale(${(1 + 0.02 * Math.sin((t - 16.94) * TWO_PI / 0.9375)).toFixed(4)})`;
    // Open button centre on screen: sx 2429.5, sy 1532 (source px)
    const tx = zs.s * (2429.5 * K_CHAT) + zs.Cx, ty = zs.s * (1532 * K_CHAT) + zs.Cy;
    const cIn = P(t, 17.36, 17.6), cMove = E.inOutCubic(P(t, 17.6, 18.44)), clickT = 18.9;
    if (cIn > 0 && t < 19.5) {
      const cOut = P(t, 19.2, 19.5);
      const press = (t >= clickT && t < clickT + 0.18) ? 0.84 : 1;
      S.cursor = { x: lerp(tx + 130, tx, cMove) - 8, y: lerp(ty + 270, ty + 6, cMove) - 4, s: 1.05 * press, op: clamp(cIn * 4) * (1 - cOut) };
      S.ripple = [clickT, tx, ty + 2, 0.42];
    }
    if (t >= 16.95 && t < 18.62) S.capSpec = { on: 16.95, out: 18.46, cls: 'med', html: [`ARTIFACT CARD`, `<span class="coral">DROPS IN.</span>`] };
    else if (t >= 18.78 && t < 20.5) S.capSpec = { on: 18.78, out: 20.34, cls: 'med', html: [`CLICK <span class="coral">OPEN.</span>`, `IT OPENS LIVE.`] };
  }

  // 5b: the docked view (chat + live preview) as hero; the dock then pops out into a big card
  if (t >= 20.625) {
    const aIn = P(t, 20.625, 21.08);
    const aOut = P(t, 21.86, 22.3);
    const e = E.outQuint(clamp(aIn));
    const yA = lerp(860, 752, e) + Math.sin(t * 1.3) * 5 * clamp(aIn);
    if (t < 22.32) {
      place(el.winArt, 48, yA, {
        rz: lerp(5, 0, e), ry: 0, rx: 0, s: lerp(0.9, 1, e),
        op: clamp(aIn * 4) * (1 - aOut), persp: 1900, blur: aOut * 4,
      });
    }
    // dock pop (21.5 -> 21.9), starts exactly over the dock pane of the hero window
    const dp = clamp(P(t, 21.5, 21.94));
    if (t >= 21.5) {
      const ep = E.outBack(dp, 0.9);
      const yStart = 752 + Math.sin(21.5 * 1.3) * 5;
      const dW = lerp(DOCK_FULL_W, DOCK_BIG_W, ep);
      const dx = lerp(48 + DOCK_CROP.sx * K_CHAT, 250, ep);
      const dy = lerp(yStart, 648, ep) + Math.sin(t * 1.55 + 0.4) * 5 * dp;
      const dockExit = E.inCubic(P(t, 24.0, 24.34));
      const dOp = (clamp(dp * 14) * (1 - dockExit)).toFixed(3);
      // set crop at current width, then place
      const k = dW / DOCK_CROP.sw;
      el.winDock.style.width = dW.toFixed(2) + 'px';
      el.winDock.style.height = (DOCK_CROP.sh * k).toFixed(2) + 'px';
      el.imgDock.style.width = (SRC_W * k).toFixed(2) + 'px';
      el.imgDock.style.height = (SRC_H * k).toFixed(2) + 'px';
      el.imgDock.style.left = (-DOCK_CROP.sx * k).toFixed(2) + 'px';
      el.imgDock.style.top = '0px';
      // card colour + deeper shadow once it becomes the hero card
      el.winDock.style.background = '#FDF6EC';
      place(el.winDock, dx, dy + dockExit * 150, {
        rz: 0.35 * Math.sin(t * 0.7 + 0.5) * dp * (1 - dockExit),
        ry: 0, rx: 0, s: 1 - 0.05 * dockExit, op: parseFloat(dOp), persp: 1900,
      });
      // cursor -> Save button (icon button, source 3540,78), click, toast
      const cIn = P(t, 22.42, 22.62), cMove = E.inOutCubic(P(t, 22.62, 23.26)), clickT = 23.34;
      const sx = dx + (3540 - DOCK_CROP.sx) * k, sy = dy + (78 - DOCK_CROP.sy) * k;
      if (t >= 22.42 && t < 24.02) {
        const cOut = P(t, 23.78, 24.02);
        const press = (t >= clickT && t < clickT + 0.18) ? 0.84 : 1;
        S.cursor = { x: lerp(sx + 150, sx, cMove) - 8, y: lerp(sy + 260, sy + 5, cMove) - 4, s: 1.05 * press, op: clamp(cIn * 4) * (1 - cOut) };
        S.ripple = [clickT, sx, sy + 2, 0.42];
      }
      // Submit the real Save icon in the dock header: brief press ring
      const pressP = pulse(t, clickT - 0.02, 0.3);
      if (pressP > 0) {
        el.winDock.style.boxShadow = `0 46px 110px -28px rgba(0,0,0,.78), 0 22px 44px -18px rgba(0,0,0,.5), 0 0 0 ${(1.5 + 2.5 * pressP).toFixed(2)}px rgba(124,227,172,${(0.35 + 0.6 * pressP).toFixed(2)}), 0 0 0 11px rgba(16,8,6,.38)`;
      } else {
        el.winDock.style.boxShadow = '';
      }
      // toast
      const tIn = P(t, 23.46, 23.7), tOut = P(t, 24.02, 24.24);
      if (tIn > 0) {
        const et = E.outBack(clamp(tIn), 1.9);
        el.savedToast.style.opacity = (clamp(tIn * 4) * (1 - tOut)).toFixed(3);
        el.savedToast.style.transform = `translate3d(540px, ${(1372 + (1 - et) * 46).toFixed(2)}px, 0) translate(-50%, 0) scale(${(0.7 + 0.3 * et).toFixed(4)}) rotate(${((1 - et) * -4).toFixed(2)}deg)`;
      }
    }
    if (t >= 20.68 && t < 22.1) S.capSpec = { on: 20.68, out: 21.94, cls: 'med', html: [`LIVE <span class="coral">PREVIEW,</span>`, `BESIDE CHAT.`] };
    else if (t >= 22.26 && t < 24.02) S.capSpec = { on: 22.26, out: 23.84, cls: 'med', html: [`SAVE IT TO`, `<span class="coral">DOWNLOADS.</span>`] };
  }
}

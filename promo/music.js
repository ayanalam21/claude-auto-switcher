'use strict';
// Synthesises the 45 s promo soundtrack (128 BPM, 24 bars, D major / B minor) from scratch.
// Output: promo/audio/music.wav (48 kHz stereo 16-bit, ducked under the VO windows).
// Run: node promo/music.js
const fs = require('fs');
const path = require('path');

const SR = 48000, DUR = 45, N = SR * DUR, BEAT = 0.46875, BAR = BEAT * 4, S16 = BEAT / 4;
const OUT = path.join(__dirname, 'audio');
const bus = () => ({ L: new Float32Array(N), R: new Float32Array(N) });
const kickBus = bus(), drumBus = bus(), bassBus = bus(), padBus = bus(), arpBus = bus(), leadBus = bus(), fxBus = bus();
const midi = (n) => 440 * Math.pow(2, (n - 69) / 12);
const T = (b) => b * BEAT;
const TWO_PI = Math.PI * 2;

function put(b, i, v, pan = 0) {
  if (i < 0 || i >= N) return;
  const a = (pan + 1) * Math.PI / 4;
  b.L[i] += v * Math.cos(a);
  b.R[i] += v * Math.sin(a);
}

// ---- deterministic noise ----
let seed = 1234567;
function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1; }
const NOISE = new Float32Array(SR * 2);
for (let i = 0; i < NOISE.length; i++) NOISE[i] = rnd();

// ---- instruments ----
function kick(t, gain = 1, decay = 0.11, f0 = 168, f1 = 46) {
  const i0 = Math.round(t * SR), len = Math.round(0.5 * SR);
  let ph = 0;
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    const f = f1 + (f0 - f1) * Math.exp(-tt / 0.032);
    ph += TWO_PI * f / SR;
    const amp = Math.exp(-tt / decay) * (1 - Math.exp(-tt / 0.0012));
    const click = Math.exp(-tt / 0.003) * 0.3 * Math.sin(TWO_PI * 2100 * tt);
    const v = Math.tanh(1.9 * (Math.sin(ph) * amp + click)) * gain;
    put(kickBus, i0 + i, v, 0);
  }
}

// TPT state-variable band-pass (stable for any cutoff below Nyquist; the naive
// Chamberlin loop blows up on bright, high-Q hats and turns 0 * inf into NaN).
function svfBand(center, q) {
  const g = Math.tan(Math.PI * Math.min(center, SR * 0.45) / SR), k = 1 / q;
  const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
  let ic1 = 0, ic2 = 0;
  return (x) => {
    const v3 = x - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1; ic2 = 2 * v2 - ic2;
    return v1;
  };
}

function bandNoise(b, t, dur, gain, center, q, decay, attack = 0.001, pan = 0) {
  const i0 = Math.round(t * SR), len = Math.round(dur * SR);
  const filt = svfBand(center, q);
  const off = Math.floor(Math.abs(rnd()) * 1000);
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    const x = NOISE[(i + off) % NOISE.length];
    let env = Math.exp(-tt / decay);
    if (attack > 0) env *= Math.min(1, tt / attack);
    put(b, i0 + i, filt(x) * env * gain, pan);
  }
}

function clap(t, gain = 1, pan = 0) {
  // three micro-bursts then a tail
  const i0 = Math.round(t * SR), len = Math.round(0.4 * SR);
  const filt = svfBand(1500, 1.1);
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    const bandv = filt(NOISE[i % NOISE.length]);
    let env = 0;
    for (const o of [0, 0.011, 0.023]) if (tt >= o) env = Math.max(env, Math.exp(-(tt - o) / 0.012));
    if (tt >= 0.023) env = Math.max(env, 0.75 * Math.exp(-(tt - 0.023) / 0.115));
    const body = Math.sin(TWO_PI * 185 * tt) * Math.exp(-tt / 0.055) * 0.35;
    put(drumBus, i0 + i, (bandv * env * 1.6 + body) * gain, pan);
  }
}

function noiseSweep(t0, dur, gain, f0, f1, attackPow = 1.6, release = 0.04, pan = 0) {
  const i0 = Math.round(t0 * SR), len = Math.round(dur * SR);
  // piecewise-stable: rebuild the band-pass every 64 samples as the cutoff glides
  let filt = svfBand(f0, 1.2);
  for (let i = 0; i < len; i++) {
    const p = i / len, tt = i / SR;
    if ((i & 63) === 0) filt = svfBand(f0 * Math.pow(f1 / f0, p), 1.2);
    const x = NOISE[(i * 3 + 7) % NOISE.length];
    let env = Math.pow(p, attackPow);
    const rem = dur - tt;
    if (rem < release) env *= rem / release;
    put(fxBus, i0 + i, filt(x) * env * gain * 1.6, pan + 0.25 * Math.sin(p * 9));
  }
}

function impact(t, gain = 1) {
  const i0 = Math.round(t * SR), len = Math.round(1.4 * SR);
  let ph = 0;
  const crashF = svfBand(5200, 0.8);
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    const f = 36 + 70 * Math.exp(-tt / 0.09);
    ph += TWO_PI * f / SR;
    const sub = Math.sin(ph) * Math.exp(-tt / 0.42) * (1 - Math.exp(-tt / 0.004));
    const x = NOISE[(i * 5 + 11) % NOISE.length];
    const crash = crashF(x) * 0.5 * Math.exp(-tt / 0.33);
    put(fxBus, i0 + i, Math.tanh(1.4 * (sub * 0.85 + crash)) * gain, 0);
  }
}

function bassNote(t, note, dur, gain, cut = 520) {
  const i0 = Math.round(t * SR), len = Math.round((dur + 0.08) * SR), f0 = midi(note);
  let ph = 0, lp = 0, lp2 = 0;
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    ph += f0 / SR; ph -= Math.floor(ph);
    const saw = 2 * ph - 1;
    const sq = ph < 0.5 ? 0.55 : -0.55;
    let x = saw * 0.55 + sq * 0.45;
    const env = Math.exp(-tt / 0.22) * (1 - Math.exp(-tt / 0.004));
    const gate = tt > dur ? Math.max(0, 1 - (tt - dur) / 0.08) : 1;
    const c = cut * (0.55 + 0.45 * Math.exp(-tt / 0.12));
    const a = 1 - Math.exp(-TWO_PI * c / SR);
    lp += a * (x - lp); lp2 += a * (lp - lp2);
    put(bassBus, i0 + i, Math.tanh(1.2 * lp2 * 1.6) * env * gate * gain, 0);
  }
}

function padChord(t, dur, notes, gain, cutoff, attack = 0.22, release = 0.4, detune = 9) {
  const i0 = Math.round(t * SR), len = Math.round((dur + release) * SR);
  const a = 1 - Math.exp(-TWO_PI * cutoff / SR);
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    let x = 0;
    for (let k = 0; k < notes.length; k++) {
      const f = midi(notes[k]);
      for (const d of [-detune, 0, detune]) {
        const fd = d === 0 ? f : f * Math.pow(2, d / 1200);
        x += 2 * ((fd * tt + k * 0.37 + d * 0.013) % 1) - 1;
      }
    }
    let env = Math.min(1, tt / attack);
    const rem = dur + release - tt;
    if (rem < release) env *= Math.max(0, rem / release);
    const slow = 1 + 0.08 * Math.sin(TWO_PI * 0.35 * t + tt * TWO_PI * 0.22);
    put(padBus, i0 + i, (x / (notes.length * 3)) * env * slow * gain, 0);
  }
}

function rhodes(t, notes, dur, gain) {
  const i0 = Math.round(t * SR), len = Math.round((dur + 0.5) * SR);
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    let x = 0;
    for (let k = 0; k < notes.length; k++) {
      const f = midi(notes[k] + 12), ph = TWO_PI * f * tt;
      x += Math.sin(ph + 0.6 * Math.sin(ph * 2) * Math.exp(-tt / 0.25)) + 0.22 * Math.sin(2 * ph) + 0.08 * Math.sin(3 * ph);
    }
    const env = Math.min(1, tt / 0.012) * Math.exp(-tt / 0.9) * (1 - Math.exp(-Math.max(0, 0.55 + dur - tt) / 0.06));
    const trem = 1 + 0.08 * Math.sin(TWO_PI * 5.2 * tt);
    put(padBus, i0 + i, x / notes.length * env * trem * gain, 0.15 * Math.sin(tt * 3 + notes[0]));
  }
}

function pluck(t, note, gain, pan = 0, decay = 0.14, cutoff = 4200) {
  const i0 = Math.round(t * SR), len = Math.round(0.5 * SR), f0 = midi(note);
  let ph = 0, lp = 0;
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    ph += f0 / SR; ph -= Math.floor(ph);
    const saw = 2 * ph - 1;
    const tri = 1 - 4 * Math.abs(ph - 0.5);
    const x = saw * 0.45 + tri * 0.55;
    const env = Math.exp(-tt / decay) * (1 - Math.exp(-tt / 0.002));
    const c = cutoff * (0.35 + 0.65 * Math.exp(-tt / 0.05));
    const a = 1 - Math.exp(-TWO_PI * c / SR);
    lp += a * (x - lp);
    put(arpBus, i0 + i, lp * env * gain, pan);
  }
}

function marimba(t, note, gain, pan = 0) {
  const i0 = Math.round(t * SR), len = Math.round(0.55 * SR), f0 = midi(note);
  for (let i = 0; i < len; i++) {
    const tt = i / SR;
    const ph = TWO_PI * f0 * tt;
    let x = Math.sin(ph + 0.25 * Math.exp(-tt / 0.03) * Math.sin(ph)) * Math.exp(-tt / 0.17);
    x += 0.32 * Math.sin(4 * ph) * Math.exp(-tt / 0.035);
    x += 0.05 * Math.sin(9.2 * ph) * Math.exp(-tt / 0.012);
    x *= 1 - Math.exp(-tt / 0.0015);
    put(leadBus, i0 + i, x * gain, pan);
  }
}

function blip(t, f, dur, gain, pan = 0, type = 'sine') {
  const i0 = Math.round(t * SR), len = Math.round(dur * SR);
  for (let i = 0; i < len; i++) {
    const tt = i / SR, x = tt / dur;
    const env = Math.sin(Math.PI * Math.min(1, x * 1.0)) ** 1.2 * Math.exp(-tt / (dur * 0.8));
    let v;
    if (type === 'tri') v = 1 - 4 * Math.abs(((f * tt) % 1) - 0.5);
    else v = Math.sin(TWO_PI * f * tt);
    put(fxBus, i0 + i, v * env * gain, pan);
  }
}

function click(t, gain = 0.2, pan = 0) {
  bandNoise(fxBus, t, 0.03, gain, 2600, 2.5, 0.006, 0.0003, pan);
}

function typingTicks(t0, t1, step, gain = 0.1) {
  for (let t = t0; t < t1; t += step) click(t, gain * (0.7 + 0.3 * Math.abs(Math.sin(t * 91))), -0.2 + 0.4 * Math.abs(Math.sin(t * 37)));
}

// ---- harmony ----
const CH = {
  Bm: { root: 35, pad: [59, 62, 66, 71], arp: [71, 74, 78, 83], mel: [71, 74, 78, 74, 71, 78, 74, 71] },
  G: { root: 31, pad: [55, 59, 62, 67], arp: [67, 71, 74, 79], mel: [71, 74, 79, 74, 71, 79, 74, 71] },
  D: { root: 38, pad: [57, 62, 66, 69], arp: [69, 74, 78, 81], mel: [74, 78, 81, 78, 74, 81, 78, 74] },
  A: { root: 33, pad: [57, 61, 64, 69], arp: [69, 73, 76, 81], mel: [73, 76, 81, 76, 73, 81, 76, 73] },
};
const CYCLE = ['Bm', 'G', 'D', 'A'];
function chordOfBar(bar) { return CH[bar >= 22 ? 'D' : CYCLE[bar % 4]]; }
const kickTimes = [];
const k = (t, g, d) => { kickTimes.push(t); kick(t, g, d); };

// ================= SECTION 1: HOOK (beats 0-8) =================
{
  impact(0, 0.95);
  k(0, 1.0, 0.24);
  k(T(2), 0.7, 0.11); k(T(4), 0.72, 0.11); k(T(6), 0.75, 0.11); k(T(7.5), 0.62, 0.09);
  bassNote(0, 35, T(3.6), 0.42, 220);
  bassNote(T(4), 38, T(1.8), 0.46, 260); bassNote(T(6), 33, T(1.9), 0.5, 280);
  // filtered saw stab + pad swell
  padChord(0, T(8) - 0.05, CH.Bm.pad, 0.5, 1000, 0.9, 0.25, 14);
  padChord(T(4), T(2), CH.D.pad, 0.42, 1300, 0.25, 0.2, 12);
  padChord(T(6), T(2), CH.A.pad, 0.46, 1500, 0.2, 0.15, 12);
  // sparse pulse arp
  for (let i = 0; i < 8; i++) pluck(T(4.5 + i * 0.5), CH.A.arp[i % 4] + 12, 0.11 + i * 0.008, i % 2 ? 0.4 : -0.4, 0.2, 1600 + i * 260);
  // riser + snare roll into 8
  noiseSweep(T(4), T(4), 0.5, 300, 6500, 2.2, 0.03);
  for (let i = 0; i < 16; i++) { const t = T(7 + i / 16); noiseSweep(t, 0.09, 0.1 + i * 0.022, 1800, 3200, 0.4, 0.01); }
  // typing ticks for "IT KEPT TYPING" (beats 3.2-6.5)
  typingTicks(T(3.25), T(6.4), 0.085, 0.11);
}

// ================= SECTION 2: REVEAL (beats 8-16) =================
{
  impact(T(8), 0.75);
  for (let b = 8; b < 16; b++) k(T(b), 0.95, 0.105);
  for (let b = 8; b < 16; b++) if (b % 2 === 1) clap(T(b), 0.7);
  for (let b = 8; b < 16; b++) { bandNoise(drumBus, T(b) + BEAT / 2, 0.08, 0.26, 9200, 1.4, 0.028, 0.001, b % 2 ? 0.25 : -0.25); }
  for (let bar = 2; bar < 4; bar++) {
    const c = chordOfBar(bar);
    padChord(T(bar * 4), T(4) - 0.04, c.pad, 0.42, 1900, 0.12, 0.3);
    for (let e = 0; e < 8; e++) {
      const t = T(bar * 4 + e * 0.5), n = e === 4 ? c.root + 12 : (e % 2 ? c.root + 12 : c.root);
      bassNote(t, n, e % 2 ? T(0.3) : T(0.42), 0.52);
    }
  }
  noiseSweep(T(8) - 0.5, 0.5, 0.32, 900, 7000, 1.4, 0.06);
  blip(T(8), 1174.7, 0.14, 0.32, 0, 'tri'); blip(T(8) + 0.09, 1760, 0.2, 0.28, 0.2, 'tri');
}

// ================= SECTION 3: AUTO-SWITCH (beats 16-28) =================
{
  for (let b = 16; b < 28; b++) k(T(b), 0.97, 0.105);
  for (let b = 16; b < 28; b++) if (b % 2 === 1) clap(T(b), 0.78);
  for (let b = 16; b < 28; b++) {
    const off = T(b) + BEAT / 2;
    bandNoise(drumBus, off, 0.08, 0.3, 9500, 1.4, 0.03, 0.001, b % 2 ? 0.28 : -0.28);
    bandNoise(drumBus, T(b) + BEAT * 0.25, 0.05, 0.14, 10000, 1.6, 0.018, 0.001, b % 2 ? -0.2 : 0.2);
    bandNoise(drumBus, T(b) + BEAT * 0.75, 0.05, 0.14, 10000, 1.6, 0.018, 0.001, b % 2 ? 0.2 : -0.2);
  }
  const pat = [0, 1, 2, 3, 2, 1, 3, 2, 0, 2, 1, 3, 2, 3, 1, 2];
  for (let bar = 4; bar < 7; bar++) {
    const c = chordOfBar(bar);
    padChord(T(bar * 4), T(4) - 0.04, c.pad, 0.44, 2500, 0.1, 0.28);
    for (let e = 0; e < 8; e++) {
      const t = T(bar * 4 + e * 0.5), n = e === 7 ? c.root + 7 : (e % 2 ? c.root + 12 : c.root);
      bassNote(t, n, e % 2 ? T(0.3) : T(0.42), 0.54);
    }
    for (let s = 0; s < 16; s++) pluck(T(bar * 4 + s * 0.25), c.arp[pat[s]] + 12, 0.13, s % 2 ? 0.45 : -0.45, 0.11, 5200);
  }
  // portal opens at beat 20: impact + downward sweep; rise into beat 24
  impact(T(20), 0.55);
  noiseSweep(T(20), T(1.4), 0.34, 5200, 500, 0.3, 0.4);
  noiseSweep(T(22.4), T(1.6), 0.5, 380, 7200, 2.0, 0.03);
  for (let i = 0; i < 8; i++) noiseSweep(T(23 + i / 8), 0.08, 0.1 + i * 0.03, 1800, 3400, 0.4, 0.01);
  impact(T(24), 0.8);
  // portal transition sweep
  noiseSweep(T(20), 0.9, 0.26, 700, 6000, 1.2, 0.25);
  blip(T(24), 1318.5, 0.12, 0.26, -0.1, 'tri'); blip(T(24) + 0.085, 1760, 0.2, 0.26, 0.15, 'tri');
  blip(T(21), 987.8, 0.07, 0.14, 0.2, 'sine');
}

// ================= SECTION 4: HANDOFF (beats 28-36) =================
{
  for (const b of [28, 30, 32, 34]) k(T(b), 0.78, 0.14);
  for (const b of [29, 31, 33, 35]) bandNoise(drumBus, T(b), 0.14, 0.42, 1700, 0.9, 0.075, 0.001, 0.1);
  for (let i = 0; i < 16; i++) bandNoise(drumBus, T(28 + i * 0.5), 0.05, i % 2 ? 0.2 : 0.12, 1700, 3.0, 0.018, 0.001, i % 2 ? 0.3 : -0.3);
  for (let bar = 7; bar < 9; bar++) {
    const c = chordOfBar(bar);
    padChord(T(bar * 4), T(4) - 0.06, c.pad, 0.56, 1350, 0.18, 0.35);
    bassNote(T(bar * 4), c.root, T(1.7), 0.66, 320);
    bassNote(T(bar * 4 + 2), c.root, T(1.6), 0.62, 300);
    rhodes(T(bar * 4), c.pad, T(3.6), 0.55);
    rhodes(T(bar * 4 + 2.5), c.pad, T(1.3), 0.4);
    for (let e = 0; e < 8; e++) noiseSweep(T(bar * 4 + e * 0.5 + 0.25), 0.2, 0.07, 5000, 7000, 1.0, 0.08, e % 2 ? 0.4 : -0.4);
  }
  blip(T(28), 880, 0.2, 0.2, 0, 'sine'); blip(T(28) + 0.11, 1318.5, 0.3, 0.18, 0.15, 'sine');
}

// ================= SECTION 5: ARTIFACTS (beats 36-52) =================
{
  impact(T(36), 0.55);
  for (let b = 36; b < 52; b++) k(T(b), 0.92, 0.105);
  for (let b = 36; b < 52; b++) if (b % 2 === 1) clap(T(b), 0.72);
  for (let b = 36; b < 52; b++) {
    for (const o of [0.25, 0.5, 0.75]) bandNoise(drumBus, T(b) + BEAT * o, 0.06, o === 0.5 ? 0.28 : 0.15, 9800, 1.5, o === 0.5 ? 0.028 : 0.016, 0.001, o === 0.25 ? -0.25 : 0.25);
  }
  const pat = [0, 1, 2, 3, 1, 2, 3, 0, 2, 1, 3, 2, 0, 3, 1, 2];
  for (let bar = 9; bar < 13; bar++) {
    const c = chordOfBar(bar);
    padChord(T(bar * 4), T(4) - 0.04, c.pad, 0.4, 2100, 0.1, 0.28);
    for (let e = 0; e < 8; e++) {
      const t = T(bar * 4 + e * 0.5), n = e % 2 ? c.root + 12 : c.root;
      bassNote(t, n, e % 2 ? T(0.3) : T(0.42), 0.52);
    }
    for (let s = 0; s < 16; s++) pluck(T(bar * 4 + s * 0.25), c.arp[pat[s]] + 12, 0.1, s % 2 ? 0.5 : -0.5, 0.1, 4800);
    for (let e = 0; e < 8; e++) marimba(T(bar * 4 + e * 0.5), c.mel[e] + 12, 0.24, (e % 2 ? 0.25 : -0.2));
    for (let e = 0; e < 8; e++) marimba(T(bar * 4 + e * 0.5 + 0.25), c.mel[(e + 3) % 8] + 12, 0.07, (e % 2 ? -0.35 : 0.3));
  }
  // dock slide-in at beat 44
  noiseSweep(T(44) - 0.1, 0.5, 0.3, 500, 5200, 1.2, 0.12);
  blip(T(44), 1568, 0.09, 0.22, -0.1, 'tri'); blip(T(44) + 0.07, 2093, 0.14, 0.2, 0.15, 'tri');
  // save click blip around 23.35 s (beat 49.8)
  click(T(49.8), 0.2, 0.3); blip(T(49.9), 1760, 0.12, 0.16, 0.3, 'tri'); blip(T(49.99), 2637, 0.18, 0.14, 0.35, 'tri');
}

// ================= SECTION 6: THEMES (beats 52-64) =================
{
  impact(T(52), 0.6);
  for (let b = 52; b < 64; b++) k(T(b), 0.95, 0.105);
  for (let b = 52; b < 64; b++) if (b % 2 === 1) clap(T(b), 0.75);
  for (let b = 52; b < 64; b++) {
    bandNoise(drumBus, T(b) + BEAT / 2, 0.22, 0.2, 8800, 1.1, 0.085, 0.002, b % 2 ? 0.3 : -0.3);
    for (let s = 0; s < 4; s++) bandNoise(drumBus, T(b) + s * BEAT / 4, 0.05, 0.09, 6800, 1.8, 0.02, 0.004, s % 2 ? 0.35 : -0.35);
  }
  const pat = [0, 2, 1, 3, 2, 0, 3, 1, 2, 3, 0, 1, 3, 2, 1, 0];
  for (let bar = 13; bar < 16; bar++) {
    const c = chordOfBar(bar);
    padChord(T(bar * 4), T(4) - 0.04, c.pad, 0.48, 2900, 0.09, 0.26);
    for (let e = 0; e < 8; e++) {
      const t = T(bar * 4 + e * 0.5), n = e === 7 ? c.root + 7 : (e % 2 ? c.root + 12 : c.root);
      bassNote(t, n, e % 2 ? T(0.3) : T(0.42), 0.54);
    }
    for (let s = 0; s < 16; s++) pluck(T(bar * 4 + s * 0.25), c.arp[pat[s]] + 12, 0.11, s % 2 ? 0.5 : -0.5, 0.12, 5600);
  }
  // Glass hold starts at beat 58: shimmer + soft chime, groove lightens
  blip(T(58), 2637, 0.5, 0.16, -0.25, 'sine'); blip(T(58) + 0.08, 3520, 0.5, 0.13, 0.25, 'sine'); blip(T(58) + 0.16, 3951, 0.6, 0.1, 0.1, 'sine');
  noiseSweep(T(63), T(1), 0.45, 400, 7200, 2.0, 0.02);
  for (let i = 0; i < 8; i++) noiseSweep(T(63 + i / 8), 0.08, 0.08 + i * 0.03, 1800, 3600, 0.4, 0.01);
}

// ================= SECTION 7: TERMINAL (beats 64-76) =================
{
  impact(T(64), 0.35);
  for (let b = 64; b < 76; b++) {
    // rim on offbeats, muted sub pulses, sparse glitch
    const t = T(b);
    bandNoise(drumBus, t + BEAT / 2, 0.06, 0.55, 2300, 2.6, 0.022, 0.0008, (b % 2 ? 0.3 : -0.3));
    bandNoise(drumBus, t, 0.05, 0.22, 7600, 2.2, 0.016, 0.001, (b % 2 ? -0.25 : 0.25));
    if (b % 2 === 0) bassNote(t, chordOfBar(Math.floor(b / 4)).root, T(0.9), 0.85, 240);
    if (b % 2 === 1) bassNote(t, chordOfBar(Math.floor(b / 4)).root + 12, T(0.3), 0.4, 300);
    if (b % 4 === 1) noiseSweep(t + BEAT * 0.25, 0.16, 0.12, 3200, 6800, 1.0, 0.06, 0.3);
  }
  for (let bar = 16; bar < 19; bar++) {
    const c = chordOfBar(bar);
    padChord(T(bar * 4), T(4) - 0.1, c.pad, 0.92, 1150, 0.2, 0.3, 11);
    for (let s = 0; s < 8; s++) pluck(T(bar * 4 + s * 0.5 + 0.25), c.arp[(s * 3) % 4] + 12, 0.14, s % 2 ? 0.45 : -0.45, 0.09, 2600);
  }
  // typing + command blips synced to the terminal animation
  typingTicks(T(64) + 0.16, T(64) + 0.46, 0.1, 0.14);
  blip(T(64) + 0.5, 660, 0.07, 0.16, -0.2, 'tri');
  typingTicks(T(64) + 0.72, T(64) + 1.0, 0.045, 0.09);
  click(T(64) + 1.0, 0.22, -0.2);
  blip(T(64) + 1.18, 880, 0.06, 0.1, -0.3, 'tri'); blip(T(64) + 1.26, 987, 0.06, 0.1, -0.2, 'tri'); blip(T(64) + 1.34, 1174, 0.08, 0.1, -0.1, 'tri');
  blip(T(64) + 1.72, 523.25, 0.22, 0.18, 0.0, 'sine'); blip(T(64) + 1.86, 659.25, 0.26, 0.15, 0.1, 'sine');
  typingTicks(T(64) + 2.3, T(64) + 3.45, 0.045, 0.085);
  click(T(64) + 3.52, 0.2, -0.1);
  blip(T(64) + 3.82, 987.8, 0.07, 0.1, -0.3, 'tri'); blip(T(64) + 3.9, 1318.5, 0.07, 0.1, -0.2, 'tri'); blip(T(64) + 3.98, 1568, 0.09, 0.1, -0.1, 'tri');
  typingTicks(T(64) + 4.7, T(64) + 4.95, 0.05, 0.07);
}

// ================= SECTION 8: SPEED ROUND (beats 76-88) =================
{
  impact(T(76), 0.7);
  for (let b = 76; b < 88; b++) k(T(b), 1.0, 0.105);
  for (let b = 76; b < 88; b++) if (b % 2 === 1) clap(T(b), 0.8);
  for (let b = 76; b < 88; b++) {
    for (let s = 0; s < 4; s++) bandNoise(drumBus, T(b) + s * BEAT / 4, 0.06, s === 2 ? 0.3 : 0.16, s === 2 ? 9800 : 7600, 1.5, s === 2 ? 0.03 : 0.018, 0.001, s % 2 ? 0.3 : -0.3);
    if (b >= 80) bandNoise(drumBus, T(b) + BEAT / 2, 0.2, 0.16, 8600, 1.1, 0.08, 0.002, 0.25);
  }
  // snare roll on the last bar
  for (let s = 0; s < 16; s++) noiseSweep(T(87 + s / 16), 0.07, 0.1 + s * 0.022, 1900, 3600, 0.3, 0.006);
  noiseSweep(T(84), T(4), 0.5, 420, 7600, 2.2, 0.02);
  const pat = [0, 1, 2, 3, 2, 1, 3, 2, 0, 2, 1, 3, 2, 3, 1, 2];
  for (let bar = 19; bar < 22; bar++) {
    const c = chordOfBar(bar);
    padChord(T(bar * 4), T(4) - 0.04, c.pad, 0.46, 3000, 0.08, 0.24);
    for (let e = 0; e < 8; e++) {
      const t = T(bar * 4 + e * 0.5), n = e === 7 ? c.root + 7 : (e % 2 ? c.root + 12 : c.root);
      bassNote(t, n, e % 2 ? T(0.3) : T(0.42), 0.56);
    }
    for (let s = 0; s < 16; s++) pluck(T(bar * 4 + s * 0.25), c.arp[pat[s]] + 12, 0.12, s % 2 ? 0.5 : -0.5, 0.1, 5600);
  }
  // tile swap ticks
  for (const b of [79, 82, 85]) { click(T(b), 0.22, 0.2); blip(T(b), 1174.7, 0.07, 0.16, 0.1, 'tri'); }
}

// ================= SECTION 9: CTA (beats 88-96) =================
{
  impact(T(88), 1.0);
  k(T(88), 1.0, 0.2);
  k(T(90), 0.6, 0.12); k(T(92), 0.5, 0.12);
  const c = CH.D;
  padChord(T(88), T(8) - 0.2, [50, 57, 62, 66, 69, 74], 0.62, 2700, 0.03, 1.6, 10);
  bassNote(T(88), 38, T(7), 0.5, 320);
  // sparkle arp
  const spark = [86, 90, 93, 98, 93, 90, 98, 93, 86, 93, 90, 98, 102, 98, 93, 90];
  for (let s = 0; s < 16; s++) pluck(T(89 + s * 0.25), spark[s], 0.1 * Math.exp(-s / 22), s % 2 ? 0.5 : -0.5, 0.2, 6500);
  for (let s = 0; s < 8; s++) marimba(T(91 + s * 0.5), c.mel[s] + 12, 0.16 * Math.exp(-s / 9), s % 2 ? 0.3 : -0.3);
  // success ding + sparkles
  blip(T(88), 1174.7, 0.14, 0.3, 0, 'tri'); blip(T(88) + 0.08, 1760, 0.45, 0.26, 0.15, 'tri');
  for (let i = 0; i < 6; i++) blip(T(88) + 0.25 + i * 0.11, 2349 + (i % 3) * 392, 0.4, 0.06, i % 2 ? 0.5 : -0.5, 'sine');
  // soft tail whoosh
  noiseSweep(T(94.5), T(1.5), 0.1, 5000, 800, 1.0, 0.6);
}

// ================= FINAL MIX =================
// sidechain envelope from kick times
const scEnv = new Float32Array(N).fill(1);
for (const t of kickTimes) {
  const i0 = Math.round(t * SR), len = Math.round(0.42 * SR);
  for (let i = 0; i < len && i0 + i < N; i++) {
    const e = 1 - 0.5 * Math.exp(-(i / SR) / 0.1);
    if (e < scEnv[i0 + i]) scEnv[i0 + i] = e;
  }
}
// ping-pong delay on arp + lead
function applyDelay(b, delaySec, fb, wet) {
  const D = Math.round(delaySec * SR);
  const dl = new Float32Array(N), dr = new Float32Array(N);
  dl.set(b.L); dr.set(b.R);
  let l = 0, r = 0;
  for (let i = D; i < N; i++) {
    const fromL = dl[i - D] + wet * dr[i - D];
    const fromR = dr[i - D] + wet * dl[i - D];
    const addL = 0.32 * fromL * fb, addR = 0.32 * fromR * fb;
    b.L[i] += addR; b.R[i] += addL;
    dl[i] = b.L[i]; dr[i] = b.R[i];
  }
}
// (simple echo: copy arp into its own buffer before feedback)
function pingpong(b, delaySec, fb, wet) {
  const D = Math.round(delaySec * SR);
  const srcL = Float32Array.from(b.L), srcR = Float32Array.from(b.R);
  let fl = 0, fr = 0;
  for (let i = 0; i < N; i++) {
    const j = i - D;
    if (j >= 0) {
      const inL = srcR[j] + fl * fb, inR = srcL[j] + fr * fb;
      fl = inL; fr = inR;
      b.L[i] += inL * wet; b.R[i] += inR * wet;
    }
  }
}
pingpong(arpBus, 0.75 * BEAT, 0.36, 0.42);
pingpong(leadBus, 0.5 * BEAT, 0.3, 0.3);

// VO windows for ducking
const VO = [[0.22, 3.12], [3.84, 7.65], [7.95, 11.45], [13.20, 16.35], [17.05, 20.39], [20.65, 23.53], [24.85, 28.81], [30.30, 32.29], [35.80, 40.35], [41.50, 44.79]];
const duck = new Float32Array(N).fill(1);
for (const [a, z] of VO) {
  const i0 = Math.max(0, Math.round((a - 0.05) * SR)), iA = Math.round(a * SR), iZ = Math.round(z * SR), i1 = Math.min(N, Math.round((z + 0.28) * SR));
  for (let i = i0; i < iA && i < N; i++) { const p = (i - i0) / Math.max(1, iA - i0); duck[i] = Math.min(duck[i], 1 - 0.42 * p); }
  for (let i = iA; i < iZ && i < N; i++) duck[i] = Math.min(duck[i], 0.58);
  for (let i = iZ; i < i1 && i < N; i++) { const p = (i - iZ) / Math.max(1, i1 - iZ); duck[i] = Math.min(duck[i], 0.58 + 0.42 * p); }
}

const G = { kick: 0.82, drum: 0.95, bass: 0.78, pad: 0.5, arp: 0.4, lead: 0.5, fx: 0.52 };
if (process.env.MUSIC_DEBUG) {
  const barN = Math.round(BAR * SR);
  const buses = { kick: kickBus, drum: drumBus, bass: bassBus, pad: padBus, arp: arpBus, lead: leadBus, fx: fxBus };
  for (let b = 0; b < 24; b++) {
    const row = [];
    for (const [nm, bb] of Object.entries(buses)) {
      let s = 0; const a = b * barN, z = Math.min(N, a + barN);
      for (let i = a; i < z; i++) s += bb.L[i] * bb.L[i] + bb.R[i] * bb.R[i];
      row.push(nm + ' ' + (10 * Math.log10(s / (2 * (z - a)) + 1e-12)).toFixed(1));
    }
    console.log('bar', String(b).padStart(2), row.join('  '));
  }
}
const mL = new Float32Array(N), mR = new Float32Array(N);
let peak = 0;
for (let i = 0; i < N; i++) {
  const sc = scEnv[i], d = duck[i];
  const sw = 0.6 + 0.4 * sc; // pads/arp pump lightly
  let l = kickBus.L[i] * G.kick + drumBus.L[i] * G.drum * (0.75 + 0.25 * sc)
    + bassBus.L[i] * G.bass * sc + padBus.L[i] * G.pad * sw + arpBus.L[i] * G.arp * sw + leadBus.L[i] * G.lead * sw
    + fxBus.L[i] * G.fx;
  let r = kickBus.R[i] * G.kick + drumBus.R[i] * G.drum * (0.75 + 0.25 * sc)
    + bassBus.R[i] * G.bass * sc + padBus.R[i] * G.pad * sw + arpBus.R[i] * G.arp * sw + leadBus.R[i] * G.lead * sw
    + fxBus.R[i] * G.fx;
  l *= d; r *= d;
  // gentle bus glue: soft clip
  l = Math.tanh(l * 1.15); r = Math.tanh(r * 1.15);
  // fade out last 0.35 s
  const fade = Math.min(1, (N - i) / (0.35 * SR));
  mL[i] = l * fade; mR[i] = r * fade;
  const a = Math.max(Math.abs(mL[i]), Math.abs(mR[i]));
  if (a > peak) peak = a;
}
const norm = 0.9 / (peak || 1);
console.log('music peak before norm', peak.toFixed(4), 'norm gain', norm.toFixed(3));

// write 16-bit WAV
fs.mkdirSync(OUT, { recursive: true });
const data = Buffer.alloc(N * 4);
for (let i = 0; i < N; i++) {
  data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mL[i] * norm * 32767))), i * 4);
  data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mR[i] * norm * 32767))), i * 4 + 2);
}
const hdr = Buffer.alloc(44);
hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(2, 22); hdr.writeUInt32LE(SR, 24);
hdr.writeUInt32LE(SR * 4, 28); hdr.writeUInt16LE(4, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(data.length, 40);
const out = path.join(OUT, 'music.wav');
fs.writeFileSync(out, Buffer.concat([hdr, data]));
console.log('wrote', out, fs.statSync(out).size, 'bytes');

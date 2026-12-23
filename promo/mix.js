'use strict';
// Builds the promo's final 45 s soundtrack: trims + polishes each VO line, places it
// on the timeline, lays it over the ducked music bed and masters to -14 LUFS.
// Run: node promo/mix.js
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'audio');
const FF = 'C:\\Users\\mr_crabs\\AppData\\Local\\Programs\\Lunar Client\\ffmpeg.exe';
const SR = 48000, DUR = 45, N = SR * DUR;
// start (s) on the 45 s timeline, in video order
const PLAN = [
  ['01-hook', 0.22],
  ['02-reveal', 3.84],
  ['03-switch', 7.95],
  ['04-handoff', 13.20],
  ['05-artifacts-a', 17.05],
  ['06-artifacts-b', 20.65],
  ['07-themes', 24.85],
  ['08-cas', 30.30],
  ['09-speed', 36.00],
  ['10-cta', 41.40],
];
const run = (args) => {
  const r = spawnSync(FF, ['-hide_banner', '-y', ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) { console.error('ffmpeg failed:', args.join(' '), '\n', (r.stderr || '').slice(-1500)); process.exit(1); }
  return (r.stderr || '') + (r.stdout || '');
};

function readPcm(file) {
  const b = fs.readFileSync(file);
  // find 'data' chunk
  let off = 12, dataOff = -1, dataLen = 0, ch = 1;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') ch = b.readUInt16LE(off + 10);
    if (id === 'data') { dataOff = off + 8; dataLen = Math.min(size, b.length - dataOff); break; }
    off += 8 + size + (size & 1);
  }
  const frames = Math.floor(dataLen / (2 * ch));
  const left = new Float32Array(frames), right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = b.readInt16LE(dataOff + i * 2 * ch) / 32768;
    right[i] = ch > 1 ? b.readInt16LE(dataOff + i * 2 * ch + 2) / 32768 : left[i];
  }
  return { ch, frames, left, right };
}
function writeWav(file, L, R) {
  const data = Buffer.alloc(N * 4);
  for (let i = 0; i < N; i++) {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(L[i] * 32767))), i * 4);
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(R[i] * 32767))), i * 4 + 2);
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8); hdr.write('fmt ', 12);
  hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(2, 22); hdr.writeUInt32LE(SR, 24);
  hdr.writeUInt32LE(SR * 4, 28); hdr.writeUInt16LE(4, 32); hdr.writeUInt16LE(16, 34); hdr.write('data', 36); hdr.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([hdr, data]));
}

function speechEnd(wav) {
  const p = readPcm(wav);
  let z = p.frames - 1;
  while (z > 0 && Math.abs(p.left[z]) < 0.0055) z--;
  return Math.min(p.frames, z + Math.round(0.045 * SR)); // 45 ms tail
}

const voL = new Float32Array(N), voR = new Float32Array(N);
const ends = [];
for (const [id, start] of PLAN) {
  const src = path.join(DIR, id + '.wav');
  const out = path.join(DIR, id + '.trim.wav');
  const end = speechEnd(src);
  // trim + polish: rumble filter, warmth, presence, light compression
  run(['-i', src, '-t', (end / SR).toFixed(3),
    '-af', 'highpass=f=85,equalizer=f=240:t=q:w=1.0:g=1.2,equalizer=f=3200:t=q:w=1.1:g=2.6,equalizer=f=7200:t=q:w=1.4:g=1.2,acompressor=threshold=0.09:ratio=3:attack=6:release=90:makeup=2.2',
    '-ar', String(SR), '-ac', '1', '-c:a', 'pcm_s16le', out]);
  const probe = spawnSync(FF, ['-hide_banner', '-i', out, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const maxv = parseFloat((probe.stderr.match(/max_volume: (-?[\d.]+) dB/) || [])[1] || '-6');
  const gainDb = Math.min(9, -3.2 - maxv);
  const gain = Math.pow(10, gainDb / 20);
  const p = readPcm(out);
  const i0 = Math.round(start * SR);
  const fade = Math.round(0.004 * SR);
  for (let i = 0; i < p.frames; i++) {
    let v = p.left[i] * gain;
    if (i < fade) v *= i / fade;
    if (i > p.frames - fade) v *= Math.max(0, (p.frames - i) / fade);
    const j = i0 + i;
    if (j >= 0 && j < N) { voL[j] += v; voR[j] += v; }
  }
  const dur = p.frames / SR;
  ends.push({ id, start, end: start + dur });
  console.log(`${id.padEnd(15)} start=${start.toFixed(2)}  dur=${dur.toFixed(2)}  end=${(start + dur).toFixed(2)}  peak=${maxv.toFixed(1)}dB gain=${gainDb.toFixed(1)}dB`);
}
writeWav(path.join(DIR, 'vo-aligned.wav'), voL, voR);

// raw mix: ducked music bed (slightly lowered) + VO, pure PCM sum
const mus = readPcm(path.join(DIR, 'music.wav'));
const mL = new Float32Array(N), mR = new Float32Array(N);
const MGAIN = Math.pow(10, -2.2 / 20), VGAIN = Math.pow(10, 1.5 / 20);
let pk = 0;
for (let i = 0; i < N; i++) {
  const i2 = Math.min(i, mus.frames - 1);
  let l = mus.left[i2] * MGAIN + voL[i] * VGAIN;
  let r = mus.right[i2] * MGAIN + voR[i] * VGAIN;
  mL[i] = l; mR[i] = r;
  pk = Math.max(pk, Math.abs(l), Math.abs(r));
}
// soft knee to keep the raw mix under 0 dBFS before loudnorm
if (pk > 0.98) {
  const k = 0.98 / pk;
  for (let i = 0; i < N; i++) { mL[i] *= k; mR[i] *= k; }
  console.log('raw mix pre-scaled by', (20 * Math.log10(k)).toFixed(2), 'dB');
}
writeWav(path.join(DIR, 'rawmix.wav'), mL, mR);

// two-pass loudnorm to -14 LUFS / -1 dBTP
const probe = run(['-i', path.join(DIR, 'rawmix.wav'), '-af', 'loudnorm=I=-14:TP=-1.0:LRA=9:print_format=json', '-f', 'null', '-']);
const j = JSON.parse(probe.slice(probe.lastIndexOf('{'), probe.lastIndexOf('}') + 1));
console.log('loudnorm probe', JSON.stringify({ inI: j.input_i, inTP: j.input_tp, inLRA: j.input_lra, inThresh: j.input_thresh }));
const ln = `loudnorm=I=-14:TP=-1.0:LRA=9:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true`;
run(['-i', path.join(DIR, 'rawmix.wav'), '-af', ln, '-ar', String(SR), '-ac', '2', '-c:a', 'pcm_s16le', path.join(DIR, 'final-mix.wav')]);

const rep = spawnSync(FF, ['-hide_banner', '-i', path.join(DIR, 'final-mix.wav'), '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8' });
const tail = rep.stderr.slice(rep.stderr.lastIndexOf('Summary:'));
console.log(tail.split('\n').filter((l) => /I:|LRA:|Peak:/.test(l)).map((l) => l.trim()).join('  '));
console.log('final-mix.wav', fs.statSync(path.join(DIR, 'final-mix.wav')).size, 'bytes');
fs.writeFileSync(path.join(DIR, 'vo-timeline.json'), JSON.stringify(ends, null, 1));

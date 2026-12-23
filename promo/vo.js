'use strict';
// Generates the promo voiceover lines with edge-tts and converts them to 48 kHz mono WAV.
// Run: node promo/vo.js
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'audio');
const FF = 'C:\\Users\\mr_crabs\\AppData\\Local\\Programs\\Lunar Client\\ffmpeg.exe';
const VOICE = process.env.VO_VOICE || 'en-US-AndrewMultilingualNeural';
const LINES = [
  { id: '01-hook', rate: '+12%', text: 'Claude hit the usage limit mid-task — and just kept going.' },
  { id: '02-reveal', rate: '+14%', text: 'Claude Switcher. Free, open-source Claude chat for Windows.' },
  { id: '03-switch', rate: '+12%', text: 'When one account runs out, it switches to your next one automatically.' },
  { id: '04-handoff', rate: '+10%', text: 'The conversation carries over, so you never lose your place.' },
  { id: '05-artifacts-a', rate: '+10%', text: 'When Claude writes a page, it opens live beside the chat.' },
  { id: '06-artifacts-b', rate: '+10%', text: 'Preview it instantly. Save it straight to your downloads.' },
  { id: '07-themes', rate: '+10%', text: 'Fifteen themes — including Glass over your own wallpaper.' },
  { id: '08-cas', rate: '+8%', text: 'Prefer the terminal? Just type cas.' },
  { id: '09-speed', rate: '+12%', text: 'MCP connectors, plugins, auto-continue — plus one-line install.' },
  { id: '10-cta', rate: '+24%', text: 'Claude Switcher. Free, open source. Link in bio.' },
];

fs.mkdirSync(OUT, { recursive: true });
for (const l of LINES) {
  const mp3 = path.join(OUT, l.id + '.mp3');
  const wav = path.join(OUT, l.id + '.wav');
  const r = spawnSync('py', ['-m', 'edge_tts', '--voice', VOICE, '--rate=' + l.rate, '--text', l.text, '--write-media', mp3], { encoding: 'utf8', timeout: 60000 });
  if (!fs.existsSync(mp3)) { console.error('TTS failed', l.id, r.stderr || r.stdout); process.exitCode = 1; continue; }
  const c = spawnSync(FF, ['-y', '-hide_banner', '-loglevel', 'error', '-i', mp3, '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', wav], { encoding: 'utf8', timeout: 60000 });
  if (c.status !== 0) { console.error('ffmpeg failed', l.id, c.stderr); process.exitCode = 1; continue; }
  const b = fs.readFileSync(wav);
  const n = (b.length - 44) / 2;
  // measure leading / trailing silence (threshold -42 dBFS)
  let a = 0, z = n - 1;
  const s = (i) => Math.abs(b.readInt16LE(44 + i * 2));
  while (a < n && s(a) < 260) a++;
  while (z > a && s(z) < 260) z--;
  const ms = (x) => (x / 48).toFixed(0);
  console.log(`${l.id}: ${(n / 48000).toFixed(2)}s (speech ${ms(a)}..${ms(z + 1)} -> ${((z + 1 - a) / 48000).toFixed(2)}s)  rate ${l.rate}  "${l.text}"`);
}

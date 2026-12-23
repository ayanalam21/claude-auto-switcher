'use strict';
// Assembles promo/promo.html from promo/src/*. Run: node promo/build.js
const fs = require('fs');
const path = require('path');
const SRC = path.join(__dirname, 'src');
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
const out = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=1080, initial-scale=1">',
  '<link rel="icon" href="data:,">',
  '<title>Claude Switcher — 45s TikTok promo</title>',
  '<style>',
  read('style.css'),
  '</style>',
  '</head>',
  '<body>',
  read('body.html'),
  '<script>',
  read('app-core.js'),
  read('app-scenes-a.js'),
  read('app-scenes-b.js'),
  read('app-paint.js'),
  '</scr' + 'ipt>',
  '</body>',
  '</html>',
  '',
].join('\n');
fs.writeFileSync(path.join(__dirname, 'promo.html'), out);
console.log('promo.html', out.length, 'bytes');

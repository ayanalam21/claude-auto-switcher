'use strict';
// Compiles cas.exe, the console launcher for the terminal interface
// (`cas`, see build/cas-launcher.cs). Shared by build.js and build-lite.js.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { signExe } = require('./sign');

const CSC_CANDIDATES = [
  process.env.CSC_PATH,
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
].filter(Boolean);

function findCsc() {
  for (const p of CSC_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('csc.exe (.NET Framework 4.x compiler) was not found.');
}

/** Build cas.exe at outPath. Returns outPath. */
function buildCas(outPath) {
  const csc = findCsc();
  const args = [
    '/nologo',
    '/target:exe',
    '/optimize+',
    '/platform:anycpu',
    '/out:' + outPath,
  ];
  const icon = path.join(__dirname, 'icon.ico');
  if (fs.existsSync(icon)) args.push('/win32icon:' + icon);
  args.push(path.join(__dirname, 'cas-launcher.cs'));
  execFileSync(csc, args, { stdio: 'inherit' });
  console.log('Built ->', outPath, (fs.statSync(outPath).size / 1024).toFixed(1) + ' KB');
  signExe(outPath);
  return outPath;
}

module.exports = { buildCas, findCsc };

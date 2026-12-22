'use strict';
// Builds the tiny "lite" release for sharing (e.g. over Discord, under 1 MB):
//   dist/lite/Claude Switcher.exe   ~ a small launcher with the app script embedded
// On first run the launcher downloads the Node.js runtime once (~30 MB) into
// %LOCALAPPDATA%\ClaudeSwitcher\runtime, then runs the same app as the full exe.
// The release zip is written to Downloads (override with DOWNLOADS_DIR).
// Usage: node build/build-lite.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { signExe } = require('./sign');
const { buildCas } = require('./cas');

const root = path.join(__dirname, '..');
const buildDir = __dirname;
// Single source of truth for the release version (lite build).
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const outDir = process.env.BUILD_OUT_DIR ? path.resolve(process.env.BUILD_OUT_DIR) : path.join(root, 'dist', 'lite');
const downloadsDir = process.env.DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads');
const ZIP_NAME = `Claude Switcher ${VERSION}-lite.zip`;
const EXE_NAME = 'Claude Switcher.exe';
const CSC_CANDIDATES = [
  process.env.CSC_PATH,
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
].filter(Boolean);

function findCsc() {
  for (const p of CSC_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('csc.exe (.NET Framework 4.x compiler) was not found.');
}

async function main() {
  const esbuild = require('esbuild');
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Icon (shared with the full build).
  execFileSync(process.execPath, [path.join(buildDir, 'make-icon.js')], { stdio: 'inherit' });

  // 2. Bundle the app exactly like the full build (ui.html embedded as text).
  // Keep the lite bundle in its own file so it never clobbers build/app.cjs
  // (sea-config.json points at that one for the full exe).
  const bundlePath = path.join(buildDir, 'app-lite.cjs');
  await esbuild.build({
    entryPoints: [path.join(root, 'src', 'main.js')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: bundlePath,
    loader: { '.html': 'text' },
    legalComments: 'none',
    logLevel: 'warning',
  });
  console.log('Bundled ->', bundlePath, (fs.statSync(bundlePath).size / 1024).toFixed(1) + ' KB');

  // 3. Compile the small launcher with the bundle embedded as a resource.
  const exePath = path.join(outDir, EXE_NAME);
  const csc = findCsc();
  execFileSync(csc, [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/platform:anycpu',
    '/out:' + exePath,
    '/win32icon:' + path.join(buildDir, 'icon.ico'),
    '/resource:' + bundlePath + ',app.cjs',
    '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll',
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll',
    path.join(buildDir, 'launcher-lite.cs'),
  ], { stdio: 'inherit' });
  console.log('Built ->', exePath, (fs.statSync(exePath).size / 1024).toFixed(1) + ' KB');
  signExe(exePath);

  // 3b. Terminal launcher (cas.exe).
  const casPath = path.join(outDir, 'cas.exe');
  buildCas(casPath);

  // 4. README + zip into Downloads.
  const readmeSrc = path.join(buildDir, 'README-lite.txt');
  const readmeOut = path.join(outDir, 'README.txt');
  fs.copyFileSync(fs.existsSync(readmeSrc) ? readmeSrc : path.join(buildDir, 'README.txt'), readmeOut);
  fs.mkdirSync(downloadsDir, { recursive: true });
  const zipPath = path.join(downloadsDir, ZIP_NAME);
  try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch { /* ignore */ }
  const ps = `Compress-Archive -Path '${exePath}','${casPath}','${readmeOut}' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
  console.log('Zip   ->', zipPath, (fs.statSync(zipPath).size / 1048576).toFixed(2) + ' MB');
}

main().catch((e) => { console.error(e); process.exit(1); });

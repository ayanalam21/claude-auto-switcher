'use strict';
// Builds dist/Claude Auto Switcher.exe (Windows x64) using esbuild + Node SEA + postject.
// Usage: node build/build.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { signExe } = require('./sign');
const { buildCas } = require('./cas');

const root = path.join(__dirname, '..');
const buildDir = __dirname;
const distDir = path.join(root, 'dist');
// Single source of truth for the release version.
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
// Output dir for the built exe (override with BUILD_OUT_DIR, e.g. when dist\ is locked by a running copy).
const outDir = process.env.BUILD_OUT_DIR ? path.resolve(process.env.BUILD_OUT_DIR) : distDir;
const EXE_NAME = 'Claude Auto Switcher.exe';
// Release zips land in the user's Downloads folder (override with DOWNLOADS_DIR).
const downloadsDir = process.env.DOWNLOADS_DIR || path.join(os.homedir(), 'Downloads');
const ZIP_NAME = `Claude-Auto-Switcher-${VERSION}-win-x64.zip`;

/** Flip the PE subsystem to Windows GUI so double-clicking doesn't show a console window. */
function setGuiSubsystem(exePath) {
  const fd = fs.openSync(exePath, 'r+');
  try {
    const head = Buffer.alloc(4096);
    fs.readSync(fd, head, 0, 4096, 0);
    if (head.readUInt16LE(0) !== 0x5a4d) throw new Error('not an MZ executable');
    const peOff = head.readUInt32LE(0x3c);
    if (head.readUInt32LE(peOff) !== 0x00004550) throw new Error('no PE signature');
    const optOff = peOff + 4 + 20;
    const magic = head.readUInt16LE(optOff);
    if (magic !== 0x20b && magic !== 0x10b) throw new Error('unexpected optional header');
    const subOff = optOff + 68; // Subsystem field is at offset 68 in both PE32 and PE32+
    const cur = head.readUInt16LE(subOff);
    if (cur === 2) return 'already Windows GUI';
    head.writeUInt16LE(2, subOff);
    fs.writeSync(fd, head, subOff, 2, subOff);
    return cur === 3 ? 'console -> Windows GUI' : `subsystem ${cur} -> Windows GUI`;
  } finally {
    fs.closeSync(fd);
  }
}

async function main() {
  const esbuild = require('esbuild');
  const { inject } = require('postject');
  const { rcedit } = require('rcedit');

  fs.mkdirSync(distDir, { recursive: true });

  // 1. Icon
  execFileSync(process.execPath, [path.join(buildDir, 'make-icon.js')], { stdio: 'inherit' });

  // 2. Bundle the app into one CommonJS file (ui.html embedded as text).
  const bundlePath = path.join(buildDir, 'app.cjs');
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

  // 3. Generate the SEA blob.
  const seaConfigPath = path.join(buildDir, 'sea-config.json');
  const blobPath = path.join(buildDir, 'sea-prep.blob');
  fs.writeFileSync(seaConfigPath, JSON.stringify({
    main: bundlePath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  }, null, 2));
  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

  // 4. Copy node.exe, stamp icon + version info, then inject the blob.
  //    (rcedit must run before injection — it spins forever on the blob-padded exe.)
  fs.mkdirSync(outDir, { recursive: true });
  const exePath = path.join(outDir, EXE_NAME);
  fs.copyFileSync(process.execPath, exePath);
  console.log('Stamping icon + version info...');
  await rcedit(exePath, {
    icon: path.join(buildDir, 'icon.ico'),
    'file-version': VERSION + '.0',
    'product-version': VERSION,
    'version-string': {
      CompanyName: 'Claude Switcher',
      FileDescription: 'Claude Auto Switcher',
      ProductName: 'Claude Auto Switcher',
      OriginalFilename: EXE_NAME,
      InternalName: 'Claude Auto Switcher',
      LegalCopyright: '',
      Comments: 'Switches Claude accounts automatically when usage runs out and carries the chat history over.',
    },
  });
  const blob = fs.readFileSync(blobPath);
  await inject(exePath, 'NODE_SEA_BLOB', blob, {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    overwrite: true,
  });
  console.log('Subsystem:', setGuiSubsystem(exePath));
  signExe(exePath);

  console.log('Built ->', exePath, (fs.statSync(exePath).size / 1048576).toFixed(1) + ' MB');

  // 5. Terminal launcher: `cas` (cas.exe sits next to the app and hands the
  //    console over to `Claude Auto Switcher.exe --tui`).
  const casPath = path.join(outDir, 'cas.exe');
  buildCas(casPath);

  // 6. Release folder contents: copy README + cas.exe next to the exe and zip.
  //    The zip is written to Downloads; the exe stays in dist/.
  const readmeSrc = path.join(buildDir, 'README.txt');
  const readmeOut = path.join(outDir, 'README.txt');
  if (fs.existsSync(readmeSrc)) fs.copyFileSync(readmeSrc, readmeOut);
  fs.mkdirSync(downloadsDir, { recursive: true });
  const zipPath = path.join(downloadsDir, ZIP_NAME);
  try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch { /* ignore */ }
  // Copy release files to a scratch folder before zipping: a freshly built exe can be
  // locked briefly by antivirus / indexing, which makes Compress-Archive fail mid-read.
  const stage = path.join(os.tmpdir(), 'cas-release-stage-' + Date.now());
  fs.mkdirSync(stage, { recursive: true });
  const stagedExe = path.join(stage, EXE_NAME);
  const stagedCas = path.join(stage, 'cas.exe');
  const stagedReadme = path.join(stage, 'README.txt');
  let copied = false;
  for (let i = 0; i < 6 && !copied; i++) {
    try {
      fs.copyFileSync(exePath, stagedExe);
      copied = true;
    } catch {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds 2']);
    }
  }
  if (!copied) throw new Error('Could not read the built exe for zipping (it stayed locked).');
  fs.copyFileSync(casPath, stagedCas);
  fs.copyFileSync(readmeOut, stagedReadme);
  const ps = `Compress-Archive -Path '${stagedExe}','${stagedCas}','${stagedReadme}' -DestinationPath '${zipPath}' -CompressionLevel Optimal -Force`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'inherit' });
  fs.rmSync(stage, { recursive: true, force: true });
  console.log('Zip   ->', zipPath, (fs.statSync(zipPath).size / 1048576).toFixed(1) + ' MB');
}

main().catch((e) => { console.error(e); process.exit(1); });

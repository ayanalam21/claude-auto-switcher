'use strict';
// Builds dist/Claude Switcher.exe (Windows x64) using esbuild + Node SEA + postject.
// Usage: node build/build.js

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const buildDir = __dirname;
const distDir = path.join(root, 'dist');
const EXE_NAME = 'Claude Switcher Studio.exe';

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
  const exePath = path.join(distDir, EXE_NAME);
  fs.copyFileSync(process.execPath, exePath);
  console.log('Stamping icon + version info...');
  await rcedit(exePath, {
    icon: path.join(buildDir, 'icon.ico'),
    'file-version': (require(path.join(root, 'package.json')).version + '.0.0.0').split('.').slice(0, 4).join('.'),
    'product-version': require(path.join(root, 'package.json')).version,
    'version-string': {
      CompanyName: 'Claude Switcher',
      FileDescription: 'Claude Switcher',
      ProductName: 'Claude Switcher',
      OriginalFilename: EXE_NAME,
      InternalName: 'Claude Switcher',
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

  console.log('Built ->', exePath, (fs.statSync(exePath).size / 1048576).toFixed(1) + ' MB');


}

main().catch((e) => { console.error(e); process.exit(1); });

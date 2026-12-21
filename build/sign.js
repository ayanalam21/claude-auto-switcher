'use strict';
// Optional code signing hook for the built executables.
//
// Signing is skipped (with a note) unless one of these is configured:
//   CAS_SIGN_CMD            Full command template with {exe} where the file path goes, e.g.
//                           "trusted-signing-cli -e https://weu.codesigning.azure.net ... {exe}".
//                           Use this for Azure Trusted Signing or any custom provider.
//   CAS_SIGN_PFX            Path to a .pfx certificate. Signed with the Windows SDK signtool.exe
//                           (found automatically, or set CAS_SIGNTOOL to its full path).
//   CAS_SIGN_PFX_PASSWORD   Password for the .pfx (optional if the certificate has none).
//   CAS_SIGN_TIMESTAMP      RFC 3161 timestamp URL (default: http://timestamp.digicert.com).

const fs = require('fs');
const path = require('path');
const { execFileSync, execSync } = require('child_process');

function findSigntool() {
  if (process.env.CAS_SIGNTOOL && fs.existsSync(process.env.CAS_SIGNTOOL)) return process.env.CAS_SIGNTOOL;
  const kitsRoot = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const kits = path.join(kitsRoot, 'Windows Kits', '10', 'bin');
  const found = [];
  try {
    for (const ver of fs.readdirSync(kits)) {
      for (const arch of ['x64', 'x86']) {
        const p = path.join(kits, ver, arch, 'signtool.exe');
        if (fs.existsSync(p)) found.push({ ver, p });
      }
    }
  } catch { /* no Windows SDK installed */ }
  found.sort((a, b) => b.ver.localeCompare(a.ver, undefined, { numeric: true }));
  return found.length ? found[0].p : '';
}

function signExe(exePath) {
  if (!fs.existsSync(exePath)) throw new Error('signExe: file not found: ' + exePath);
  const cmdTemplate = String(process.env.CAS_SIGN_CMD || '').trim();
  if (cmdTemplate) {
    if (!cmdTemplate.includes('{exe}')) throw new Error('CAS_SIGN_CMD must contain {exe} where the file path goes.');
    const cmd = cmdTemplate.replace(/\{exe\}/g, () => '"' + exePath + '"');
    console.log('Signing via CAS_SIGN_CMD:', path.basename(exePath));
    execSync(cmd, { stdio: 'inherit', windowsHide: true });
    console.log('Signed ->', path.basename(exePath));
    return true;
  }
  const pfx = String(process.env.CAS_SIGN_PFX || '').trim();
  if (!pfx) {
    console.log('Code signing skipped (no CAS_SIGN_PFX or CAS_SIGN_CMD configured).');
    return false;
  }
  if (!fs.existsSync(pfx)) throw new Error('CAS_SIGN_PFX points to a missing file: ' + pfx);
  const signtool = findSigntool();
  if (!signtool) throw new Error('signtool.exe was not found. Install the Windows SDK or set CAS_SIGNTOOL (or use CAS_SIGN_CMD).');
  const ts = process.env.CAS_SIGN_TIMESTAMP || 'http://timestamp.digicert.com';
  const args = ['sign', '/fd', 'SHA256', '/f', pfx];
  if (process.env.CAS_SIGN_PFX_PASSWORD) args.push('/p', process.env.CAS_SIGN_PFX_PASSWORD);
  args.push('/tr', ts, '/td', 'SHA256', exePath);
  console.log('Signing with signtool:', path.basename(exePath));
  execFileSync(signtool, args, { stdio: 'inherit', windowsHide: true });
  console.log('Signed ->', path.basename(exePath));
  return true;
}

module.exports = { signExe, findSigntool };

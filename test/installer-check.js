'use strict';
// Dev-only check for the terminal installer (install.ps1). Run: node test/installer-check.js
// Verifies the file is pure ASCII + LF (so `irm ... | iex` never mangles it),
// parses cleanly in Windows PowerShell 5.1, falls back to plain output when
// redirected, and that every animation scene renders without errors and
// within a sane frame budget at full and small console sizes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..');
const PS1 = path.join(ROOT, 'install.ps1');

function check(name, ok, detail) {
  if (ok) console.log('  ok  ' + name);
  else {
    console.error('  FAIL ' + name + (detail ? ' :: ' + detail : ''));
    process.exitCode = 1;
  }
}

const raw = fs.readFileSync(PS1);
const text = raw.toString('utf8');
const nonAscii = [];
for (let i = 0; i < raw.length; i++) if (raw[i] > 127) nonAscii.push(i);
check('install.ps1 is pure ASCII', nonAscii.length === 0, nonAscii.length + ' non-ASCII bytes');
check('install.ps1 uses LF line endings', !text.includes('\r'), 'found CR');
for (const marker of [
  'Start-CasAnimation', 'Stop-CasAnimation', 'Show-CasPanel', 'Show-CasChecklist', 'Show-CasReady',
  'Invoke-CasCelebration', 'Draw-CasSky', 'Draw-CasFloor', 'Render-CasCube', 'Draw-CasProgress',
  'Show-CasWarp', 'Draw-CasWarp', 'CasFlash', '$script:CasNoAnim = [bool]$NoAnim',
  '[switch]$NoAnim', 'IsOutputRedirected', 'NO_COLOR', 'CAS_NO_ANIM', 'Get-Command Stop-CasAnimation',
]) {
  check('install.ps1 contains ' + marker, text.includes(marker));
}
check('install.ps1 has no leftover chunk markers', !text.includes('@@CHUNK'));
{
  const stopIdx = text.indexOf("Get-Process -Name 'Claude Switcher','Claude Auto Switcher'");
  const dlIdx = text.indexOf('$asset.browser_download_url');
  check('installer keeps the running app open until the download starts', stopIdx > dlIdx && dlIdx > 0);
  check('installer does not close the app before downloading', !text.includes('Stop any running copy'));
  check('installer stops both the new and the pre-rename process names', text.includes("Get-Process -Name 'Claude Switcher','Claude Auto Switcher'"));
  check('installer removes the old Claude Auto Switcher.exe from the app folder', text.includes("Join-Path $installDir 'Claude Auto Switcher.exe'"));
  check('installer removes the old Claude Auto Switcher.exe from Downloads', text.includes("Join-Path $downloadsDir 'Claude Auto Switcher.exe'"));
  check('installer retries and resumes interrupted downloads', text.includes('$dlAttempts = 3') && text.includes('$req.AddRange($have)') && text.includes('[System.IO.FileMode]::Append'));
  check('installer verifies the published SHA-256 checksum when present', text.includes(".sha256") && text.includes('SHA-256 checksum'));
  check('installer checksum fetch fails closed', text.includes('Could not verify the published SHA-256 checksum'));
  check('plain progress prints percent and ETA when size is known', text.includes('100.0 * $bytesDone') && text.includes('"  eta "'));
  check('installer aborts a stalled download and resumes', text.includes('stalled for 90 seconds') && text.includes('$req.Abort()') && text.includes('$lastByteMs'));
  check('installer validates the resumed range offset', text.includes("^bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)\\s*$") && text.includes('$crStart -ne $have'));
  check('installer treats HTTP 416 as an already-complete file', text.includes('StatusCode -eq 416'));
  check('installer swaps the exe atomically with rollback', text.includes("$dstExe + '.new'") && text.includes("$dstExe + '.old'") && text.includes('The previous version was kept'));
  check('installer only selects assets for the release tag', text.includes('$verTag') && text.includes('$zipPattern') && text.includes('Claude[ .]Switcher[ .]'));
  check('installer Downloads copy is written atomically', text.includes("$downloadsCopy + '.new'"));
  check('installer does not let README or colour output abort the install', text.includes('README.txt was not updated') && text.includes('function Write-CasLine'));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-installer-check-'));
const harness = path.join(tmp, 'harness.ps1');
const ps1Escaped = PS1.replace(/'/g, "''");
const body = `$ErrorActionPreference = 'Stop'
$p = '${ps1Escaped}'
$errs = $null; $tks = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$tks, [ref]$errs)
Write-Output ("PARSE_ERRS=" + $errs.Count)
if ($errs.Count -gt 0) { $errs | Select-Object -First 5 | ForEach-Object { Write-Output ("PARSE_ERR=" + $_.Message) }; exit 2 }

$src = [IO.File]::ReadAllText($p)
$cut = $src.IndexOf('# Installer flow (runs after the helpers above)')
if ($cut -lt 0) { throw 'flow marker missing' }
Invoke-Expression $src.Substring(0, $cut)

# 1. Redirected stdout: animation must decline and plain calls must be no-ops.
$started = [bool](Start-CasAnimation -Version 'v-test')
Write-Output ("FALLBACK=" + (-not $started) + "," + (-not $script:CasAnim))
if ($started -or $script:CasAnim) { exit 3 }
$before = $script:CasFrame
Show-CasPanel -Progress 0.5 -Done 10 -Total 20
Show-CasReady -Frames 4
if ($script:CasFrame -ne $before) { exit 4 }
Stop-CasAnimation

# 2. Frame harness with console blit neutralised.
function Blit-CasGrid { }
Initialize-CasEngine
Set-CasGlyphs
$script:CasAnim = $true
$script:CasVersion = 'v2.0.12'
$script:CasTitle = 'Claude Switcher 0.1.zip'
$hist = @(2.1, 3.4, 2.8, 4.1, 5.2, 4.7, 6.1, 5.5, 6.8, 7.2, 6.4, 7.9, 8.2, 7.1, 8.8, 9.4, 8.1, 9.9, 9.2, 10.5, 9.8, 10.2, 11.4, 10.6, 11.9, 11.1, 12.4, 10.9, 12.8, 12.1)
function GridText {
  $w = $script:CasWidth; $h = $script:CasHeight
  $sb = New-Object System.Text.StringBuilder
  for ($y = 0; $y -lt $h; $y++) {
    for ($x = 0; $x -lt $w; $x++) {
      $c = $script:CasCh[$y * $w + $x]
      if ($c -eq [char]0) { [void]$sb.Append(' ') } else { [void]$sb.Append($c) }
    }
    [void]$sb.Append("\`n")
  }
  return $sb.ToString()
}
function ResetScene {
  $script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @(); $script:CasConfetti = @(); $script:CasBurstPos = @()
  $script:CasMileFrame = -1; $script:CasMode = 'load'; $script:CasFrame = 0
}
function Fail { param([int]$Code) Write-Output ("FAIL_CODE=" + $Code); exit $Code }

Initialize-CasGrid -Width 124 -Height 34
ResetScene
$script:CasSpeedHist = $hist
$sw = [System.Diagnostics.Stopwatch]::StartNew()
for ($i = 0; $i -lt 12; $i++) {
  Show-CasPanel -Progress 0.41 -Done 15129000 -Total 36900000 -Elapsed 2.4 -Speed 10.46 -Eta 3.3 -Stage 'streaming installer package'
}
$sw.Stop()
$avgLoad = $sw.Elapsed.TotalMilliseconds / 12.0
$loadTxt = GridText
foreach ($needle in @('Claude Switcher 0.1.zip', 'CLAUDE SWITCHER', 'release v2.0.12', 'SPEED 10.5 MB/s', 'streaming installer', 'NET', 'elapsed', '41%')) {
  if ($loadTxt.IndexOf($needle) -lt 0) { Write-Output ("MISSING_LOAD=" + $needle); Fail 10 }
}
Write-Output ("LOAD_AVG_MS=" + $avgLoad.ToString('0.0', [Globalization.CultureInfo]::InvariantCulture))

$script:CasSpeedHist = @()
Show-CasPanel -Marquee -Done 4200000 -Total -1 -Elapsed 1.1 -Speed 3.8 -Eta -1 -Stage 'opening secure channel'
$marqTxt = GridText
if ($marqTxt.IndexOf('opening secure channel') -lt 0) { Write-Output 'MISSING_MARQUEE'; Fail 11 }
if ($marqTxt.IndexOf('MB /') -ge 0) { Write-Output 'MARQUEE_BAD_TOTAL'; Fail 12 }

$script:CasSpeedHist = $hist
$script:CasMileAt = 0.5; $script:CasMileFrame = 0
for ($i = 0; $i -lt 5; $i++) {
  Show-CasPanel -Progress 0.52 -Done 19200000 -Total 36900000 -Elapsed 1.9 -Speed 10.5 -Eta 1.7 -Stage 'streaming installer package'
}
if ($script:CasMileFrame -lt 1) { Write-Output 'MILESTONE_NOT_RENDERED'; Fail 13 }

$script:CasMode = 'celebrate'; $script:CasCeleFrame = 0
$script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @(); $script:CasConfetti = @(); $script:CasBurstPos = @()
Initialize-CasCelebration
if ($script:CasParts.Count + $script:CasPartsB.Count + $script:CasPartsC.Count -lt 100 -or $script:CasConfetti.Count -lt 40) { Write-Output 'CELEBRATION_PARTICLES_MISSING'; Fail 14 }
$sw = [System.Diagnostics.Stopwatch]::StartNew()
for ($i = 0; $i -lt 31; $i++) {
  Show-CasPanel -Progress 1 -Done 36900000 -Total 36900000 -Elapsed 3.5 -Speed 10.6 -Eta -1 -Stage 'download complete' -Complete
  $script:CasCeleFrame++
}
$sw.Stop()
$avgCele = $sw.Elapsed.TotalMilliseconds / 31.0
Write-Output ("CELE_AVG_MS=" + $avgCele.ToString('0.0', [Globalization.CultureInfo]::InvariantCulture))

$script:CasMode = 'load'; $script:CasFrame = 200
Show-CasChecklist -States @(2, 1, 0, 0) -Note 'Installing Claude Switcher into your app folder...' -Elapsed 1.4
$chk1 = GridText
foreach ($needle in @('INSTALLING', 'Unpacking package', 'Installing the app', 'Saving Downloads copy', 'Launching app', 'done', 'working', 'queued', 'INSTALLING')) {
  if ($chk1.IndexOf($needle) -lt 0) { Write-Output ("MISSING_CHECK1=" + $needle); Fail 20 }
}
Show-CasChecklist -States @(2, 2, 2, 2) -Note 'Ready. Claude Switcher is opening...' -Elapsed 2.8
if ((GridText).IndexOf('4/4') -lt 0) { Write-Output 'CHECK_DONE_COUNT'; Fail 21 }

$script:CasMode = 'ready'; $script:CasCeleFrame = 0
$script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @(); $script:CasConfetti = @(); $script:CasBurstPos = @()
Initialize-CasCelebration
for ($i = 0; $i -lt 26; $i++) {
  $script:CasFrame = 400 + $i
  $script:CasCeleFrame = $i
  Show-CasPanel -Progress 1 -Done 0 -Total -1 -Elapsed 0 -Speed 0 -Eta -1 -Stage 'ready to chat' -Complete
}
$readyTxt = GridText
foreach ($needle in @('INSTALL COMPLETE', 'Claude Switcher', 'v2.0.12 installed', 'Open it from your Downloads folder')) {
  if ($readyTxt.IndexOf($needle) -lt 0) { Write-Output ("MISSING_READY=" + $needle); Fail 22 }
}

# Hyperspace transition between scenes: tunnel + rushing streaks + block word.
$script:CasMode = 'warp'; $script:CasWarpWord = 'DOWNLOAD'; $script:CasWarpFrames = 14
$script:CasFrame = 0; $script:CasFlash = 0
for ($i = 0; $i -lt 14; $i++) {
  Show-CasPanel -Stage 'opening secure channel'
}
$warpTxt = GridText
if ($warpTxt.IndexOf('DOWNLOADING') -lt 0) { Write-Output 'MISSING_WARP_LABEL'; Fail 23 }
if ($warpTxt.Trim().Length -lt 200) { Write-Output 'WARP_EMPTY'; Fail 24 }
if ($script:CasFlash -lt 1) { Write-Output 'WARP_NO_FLASH'; Fail 25 }

foreach ($sz in @(@(88, 24), @(60, 18), @(48, 14))) {
  Initialize-CasGrid -Width $sz[0] -Height $sz[1]
  ResetScene
  $script:CasTitle = 'Claude Switcher 0.1.zip'
  $script:CasSpeedHist = $hist
  Show-CasPanel -Progress 0.62 -Done 22878000 -Total 36900000 -Elapsed 2.2 -Speed 10.4 -Eta 1.3 -Stage 'streaming installer package'
  $t = GridText
  if ($t.Trim().Length -lt 80) { Write-Output ("SMALL_EMPTY=" + $sz[0]); Fail 30 }
  $script:CasMode = 'celebrate'; $script:CasCeleFrame = 0
  $script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @(); $script:CasConfetti = @(); $script:CasBurstPos = @()
  Initialize-CasCelebration
  for ($i = 0; $i -lt 20; $i++) {
    Show-CasPanel -Progress 1 -Done 36900000 -Total 36900000 -Elapsed 3.5 -Speed 10.6 -Eta -1 -Stage 'download complete' -Complete
    $script:CasCeleFrame++
  }
  $script:CasMode = 'load'; $script:CasFrame = 520
  Show-CasChecklist -States @(2, 2, 1, 0) -Note 'Saving a ready-to-open copy to your Downloads folder...' -Elapsed 1.2
  $smallChk = GridText
  if ($smallChk.Trim().Length -lt 60) { Write-Output ("SMALL_CHECK_EMPTY=" + $sz[0]); Fail 31 }
  foreach ($stepWord in @('Unpacking package', 'Installing the app', 'Saving Downloads copy', 'Launching app')) {
    if ($smallChk.IndexOf($stepWord) -lt 0) { Write-Output ("SMALL_CHECK_MISSING=" + $sz[0] + "x" + $sz[1] + ":" + $stepWord); Fail 34 }
  }
}
Write-Output ("ERRORS=" + $script:CasErrors)
if ($script:CasErrors -ne 0) { Fail 32 }
if ($avgLoad -gt 200 -or $avgCele -gt 200) { Write-Output ("SLOW_FRAME=" + $avgLoad + "," + $avgCele); Fail 33 }
Write-Output 'HARNESS_OK'
exit 0
`;
fs.writeFileSync(harness, body, 'ascii');

const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], {
  encoding: 'utf8', timeout: 240000, windowsHide: true,
});
const out = (r.stdout || '') + (r.stderr || '');
console.log(out.trim());
check('PowerShell harness exits cleanly', r.status === 0, 'exit ' + r.status + (r.error ? ' ' + r.error.message : ''));
check('install.ps1 parses in PowerShell 5.1', /PARSE_ERRS=0/.test(out));
check('redirected output uses plain fallback', /FALLBACK=True,True/.test(out));
check('frame scenes report zero errors', /ERRORS=0/.test(out));
check('harness finished every scene', /HARNESS_OK/.test(out));
const avgMatch = out.match(/LOAD_AVG_MS=([\d.]+)/);
const celeMatch = out.match(/CELE_AVG_MS=([\d.]+)/);
check('load frame budget sane', !!avgMatch && Number(avgMatch[1]) < 200, avgMatch && avgMatch[1]);
check('celebration frame budget sane', !!celeMatch && Number(celeMatch[1]) < 200, celeMatch && celeMatch[1]);

try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }); } catch (e) { /* ignore */ }
console.log(process.exitCode ? 'INSTALLER CHECK FAILED' : 'INSTALLER CHECK DONE');

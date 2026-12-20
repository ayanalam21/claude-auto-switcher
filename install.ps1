# Claude Auto Switcher - one-command installer / updater.
#
# Friends run this in PowerShell:
#   irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1 | iex
#
# Optional lite build (tiny launcher, downloads the Node runtime on first run):
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1))) -Lite
#
# Repo constants are set below.

param(
  [switch]$Lite,     # install the tiny lite build instead of the full exe
  [switch]$NoLaunch  # install only, don't start the app
)

$ErrorActionPreference = 'Stop'

# ---- GitHub repo ----
$Owner = 'ayanalam21'
$Repo  = 'claude-auto-switcher'
# ----------------------------------------------------------------------

try {
  [Net.ServicePointManager]::SecurityProtocol =
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

# ======================================================================
# Terminal animation helpers
# (All glyphs are built from code points so this file stays ASCII-only.)
# ======================================================================

$script:CasAnim    = $false
$script:CasBox     = 0
$script:CasWidth   = 0
$script:CasHeight  = 9
$script:CasTop     = 0
$script:CasFrame   = 0
$script:CasStars   = @()
$script:CasTitle   = ''

$script:CasTL    = [string][char]0x256D  # rounded top-left
$script:CasTR    = [string][char]0x256E  # rounded top-right
$script:CasBL    = [string][char]0x2570  # rounded bottom-left
$script:CasBR    = [string][char]0x256F  # rounded bottom-right
$script:CasH     = [string][char]0x2500  # horizontal line
$script:CasV     = [string][char]0x2502  # vertical line
$script:CasFull  = [string][char]0x2588  # full block
$script:CasDark  = [string][char]0x2593  # dark shade
$script:CasMed   = [string][char]0x2592  # medium shade
$script:CasLight = [string][char]0x2591  # light shade
$script:CasDot   = [string][char]0x00B7  # middle dot
$script:CasSpin  = @('|', '/', '-', '\')

function Get-CasInv { [Globalization.CultureInfo]::InvariantCulture }

function Get-CasMb {
  param([long]$Bytes)
  return ($Bytes / 1MB).ToString('0.0', (Get-CasInv))
}

function Initialize-CasStars {
  param([int]$Width)
  $list = @()
  $seed = 4242
  $chars = @($script:CasDot, '.', '+', $script:CasDot, '*')
  $span = [Math]::Max(6, $Width - 8)
  for ($i = 0; $i -lt 18; $i++) {
    $seed = ($seed * 75 + 74) % 65537
    $col = 2 + ($seed % $span)
    $seed = ($seed * 75 + 74) % 65537
    $row = $seed % 9
    $bright = '*'
    if (($i % 2) -eq 0) { $bright = '+' }
    $bcol = 'Cyan'
    if (($i % 3) -eq 0) { $bcol = 'Yellow' }
    $list += [pscustomobject]@{
      Id    = $i
      Row   = $row
      Col   = $col
      Ch    = $chars[$i % $chars.Length]
      Bright = $bright
      BrightCol = $bcol
    }
  }
  return $list
}

function Write-CasAt {
  param([int]$Row, [int]$Col, [string]$Text, [string]$Color)
  try {
    [Console]::SetCursorPosition($Col, $script:CasTop + $Row)
    if ($Color) { Write-Host -NoNewline -ForegroundColor $Color $Text }
    else { Write-Host -NoNewline $Text }
  } catch {}
}

function Write-CasLine {
  param([int]$Row, [object[]]$Parts)
  try {
    [Console]::SetCursorPosition(0, $script:CasTop + $Row)
    $used = 0
    for ($i = 0; $i -lt $Parts.Count; $i += 2) {
      $t = [string]$Parts[$i]
      $c = [string]$Parts[$i + 1]
      if ($t.Length -eq 0) { continue }
      if ($c) { Write-Host -NoNewline -ForegroundColor $c $t }
      else { Write-Host -NoNewline $t }
      $used += $t.Length
    }
    $rest = $script:CasWidth - $used
    if ($rest -gt 0) { Write-Host -NoNewline (' ' * $rest) }
  } catch {}
}

function Show-CasSky {
  param([int]$From = 0, [int]$To = 8)
  if (-not $script:CasAnim) { return }
  $w = $script:CasWidth
  for ($r = $From; $r -le $To; $r++) {
    $chars = New-Object char[] $w
    for ($i = 0; $i -lt $w; $i++) { $chars[$i] = ' ' }
    foreach ($st in $script:CasStars) {
      if ($st.Row -eq $r) { $chars[$st.Col] = [char]$st.Ch }
    }
    Write-CasAt -Row $r -Col 0 -Text (-join $chars) -Color 'DarkGray'
  }
  $f = $script:CasFrame
  foreach ($st in $script:CasStars) {
    if ($st.Row -lt $From -or $st.Row -gt $To) { continue }
    if (((($st.Id + $f) % 3) -eq 0)) {
      Write-CasAt -Row $st.Row -Col $st.Col -Text $st.Bright -Color $st.BrightCol
    }
  }
}

function Show-CasPanel {
  param(
    [double]$Progress = 0,
    [long]$Done = 0,
    [long]$Total = -1,
    [double]$Elapsed = 0,
    [switch]$Marquee,
    [switch]$Complete,
    [switch]$NoSky,
    [int]$Flash = 0
  )
  if (-not $script:CasAnim) { return }
  try {
    $script:CasFrame++
    $frame = $script:CasFrame
    $box = $script:CasBox
    $barW = $box - 14
    $inner = $box - 4

    if ($NoSky) {
      $blank = ' ' * $script:CasWidth
      for ($r = 4; $r -lt $script:CasHeight; $r++) {
        Write-CasAt -Row $r -Col 0 -Text $blank -Color ''
      }
    } else {
      Show-CasSky -From 4 -To 8
    }

    $border = 'Cyan'
    if ($Complete) { $border = 'Green' }
    if ($Flash -eq 1) { $border = 'White' }
    elseif ($Flash -eq 2) { $border = 'Yellow' }

    $title = $script:CasTitle
    $maxTitle = $box - 12
    if ($maxTitle -lt 8) { $maxTitle = 8 }
    if ($title.Length -gt $maxTitle) { $title = $title.Substring(0, $maxTitle) }
    $dash = $box - 7 - $title.Length
    if ($dash -lt 3) { $dash = 3 }

    # ----- row 0: top border with title -----
    $line0 = @('  ', '') +
             @(($script:CasTL + $script:CasH + ' '), $border) +
             @(($title + ' '), 'White') +
             @((($script:CasH * $dash) + $script:CasTR), $border)
    Write-CasLine -Row 0 -Parts $line0

    # ----- row 1: progress bar -----
    $baseCol = 'Cyan'
    $waveCol = 'White'
    $headCol = 'Yellow'
    if ($Complete) {
      $baseCol = 'Green'
      $waveCol = 'White'
      $headCol = 'White'
    }

    $filledCount = 0
    $frac = 0.0
    if (-not $Marquee) {
      if ($Progress -lt 0) { $Progress = 0 }
      if ($Progress -gt 1) { $Progress = 1 }
      $filledCount = [int][Math]::Floor($Progress * $barW)
      $frac = ($Progress * $barW) - $filledCount
    }
    $shPos = (($frame * 3) % ($barW + 12)) - 6
    $mSpan = 14
    $mPos = (($frame * 2) % ($barW + $mSpan)) - $mSpan

    $barParts = @()
    $runT = ''
    $runC = ''
    for ($i = 0; $i -lt $barW; $i++) {
      $ch = $script:CasLight
      $col = 'DarkGray'
      if ($Marquee) {
        $d = $i - $mPos
        if ($d -ge 0 -and $d -lt $mSpan) {
          $ch = $script:CasFull
          if ($d -lt 3 -or $d -ge $mSpan - 3) { $col = $baseCol }
          else { $col = 'White' }
        }
      } else {
        if ($i -lt $filledCount) {
          $ch = $script:CasFull
          $col = $baseCol
          if ([Math]::Abs($i - $shPos) -le 1) { $col = $waveCol }
          elseif ($i -eq ($filledCount - 1)) { $col = $headCol }
        } elseif ($i -eq $filledCount -and $frac -gt 0.04) {
          if ($frac -ge 0.55) { $ch = $script:CasDark }
          else { $ch = $script:CasMed }
          $col = $headCol
        }
      }
      if ($col -eq $runC) { $runT += $ch }
      else {
        if ($runT.Length -gt 0) { $barParts += $runT; $barParts += $runC }
        $runT = $ch
        $runC = $col
      }
    }
    if ($runT.Length -gt 0) { $barParts += $runT; $barParts += $runC }

    $pctVal = 0
    if ($Complete) { $pctVal = 100 }
    elseif (-not $Marquee) { $pctVal = [int][Math]::Floor($Progress * 100) }
    if ($pctVal -gt 100) { $pctVal = 100 }
    $pctText = '{0,3}%' -f $pctVal
    if ($Marquee) { $pctText = ' --%' }
    $pctCol = 'Cyan'
    if ($Complete) { $pctCol = 'Green' }

    $line1 = @('  ', '') +
             @($script:CasV, $border) +
             @(' [', 'DarkGray') +
             $barParts +
             @('] ', 'DarkGray') +
             @($pctText, $pctCol) +
             @('  ', '') +
             @($script:CasV, $border)
    Write-CasLine -Row 1 -Parts $line1

    # ----- row 2: status line -----
    $spin = $script:CasSpin[$frame % $script:CasSpin.Length]
    $spinCol = 'Yellow'
    if ($Complete) {
      $spin = '*'
      $spinCol = 'Green'
    }
    $el = $Elapsed.ToString('0.0', (Get-CasInv))
    if ($Complete) {
      $status = "Download complete!  " + (Get-CasMb $Done) + " MB in " + $el + "s"
    } elseif ($Total -gt 0) {
      $status = (Get-CasMb $Done) + " MB / " + (Get-CasMb $Total) + " MB  " + $script:CasDot + "  downloading"
    } else {
      $status = (Get-CasMb $Done) + " MB  " + $script:CasDot + "  downloading"
    }
    $maxStatus = $inner - 4
    if ($maxStatus -lt 8) { $maxStatus = 8 }
    if ($status.Length -gt $maxStatus) { $status = $status.Substring(0, $maxStatus) }
    $statusPad = ' ' * [Math]::Max(0, ($inner - 4 - $status.Length))

    $line2 = @('  ', '') +
             @($script:CasV, $border) +
             @(' ', '') +
             @($spin, $spinCol) +
             @('  ', '') +
             @($status, 'Gray') +
             @($statusPad, '') +
             @($script:CasV, $border)
    Write-CasLine -Row 2 -Parts $line2

    # ----- row 3: bottom border -----
    $line3 = @('  ', '') +
             @(($script:CasBL + ($script:CasH * ($box - 4)) + $script:CasBR), $border)
    Write-CasLine -Row 3 -Parts $line3
  } catch {}
}

function Start-CasAnimation {
  param([string]$Version)
  $script:CasAnim = $false
  try {
    if ([Console]::IsOutputRedirected) { return }
    if ($Host.Name -ne 'ConsoleHost') { return }
    $w = [Console]::WindowWidth
    $h = [Console]::WindowHeight
    if ($w -lt 50 -or $h -lt 14) { return }

    $script:CasBox = [Math]::Min(58, $w - 4)
    $script:CasWidth = $script:CasBox + 2
    $script:CasHeight = 9
    $script:CasTitle = "Claude Auto Switcher $Version"
    $script:CasStars = @(Initialize-CasStars -Width $script:CasWidth)
    $script:CasFrame = 0

    Write-Host ''
    for ($i = 0; $i -lt $script:CasHeight; $i++) { Write-Host '' }
    $top = [Console]::CursorTop - $script:CasHeight
    if ($top -lt 0) { return }
    $script:CasTop = $top
    [Console]::CursorVisible = $false
    $script:CasAnim = $true
  } catch {
    $script:CasAnim = $false
    try { [Console]::CursorVisible = $true } catch {}
  }
}

function Stop-CasAnimation {
  param([int]$Row = -1)
  if (-not $script:CasAnim) { return }
  try {
    $y = $script:CasTop + $script:CasHeight
    if ($Row -ge 0) { $y = $script:CasTop + $Row }
    [Console]::SetCursorPosition(0, $y)
    [Console]::CursorVisible = $true
  } catch {
    try { [Console]::CursorVisible = $true } catch {}
  }
  $script:CasAnim = $false
}

function Invoke-CasCelebration {
  param([long]$Done, [double]$Elapsed)
  if (-not $script:CasAnim) { return }
  try {
    # Flash the completed bar a couple of times.
    Show-CasPanel -Progress 1 -Done $Done -Total $Done -Elapsed $Elapsed -Complete -Flash 1
    Start-Sleep -Milliseconds 75
    Show-CasPanel -Progress 1 -Done $Done -Total $Done -Elapsed $Elapsed -Complete -Flash 2
    Start-Sleep -Milliseconds 75
    Show-CasPanel -Progress 1 -Done $Done -Total $Done -Elapsed $Elapsed -Complete
    Start-Sleep -Milliseconds 110

    $w = $script:CasWidth
    $h = $script:CasHeight
    $cx = [int]($w / 2)
    $rocket = @('   /\    ', '  |  |   ', ' /|  |\  ', '/_|__|_\ ')
    $flames = @('   /||\   ', '    ||    ', '   /  \   ')
    $flameCols = @('Yellow', 'DarkYellow', 'Red')
    $rx = $cx - 4
    $tops = @(4, 3, 2, 1, 0)
    $waits = @(95, 90, 85, 80, 75)

    for ($f = 0; $f -lt $tops.Count; $f++) {
      $script:CasFrame++
      Show-CasSky -From 0 -To 8
      $topR = $tops[$f]
      for ($k = 0; $k -lt $rocket.Count; $k++) {
        Write-CasAt -Row ($topR + $k) -Col $rx -Text $rocket[$k] -Color 'White'
      }
      $fl = $flames[$f % $flames.Count]
      Write-CasAt -Row ($topR + 4) -Col $rx -Text $fl -Color $flameCols[$f % $flameCols.Count]
      Start-Sleep -Milliseconds $waits[$f]
    }

    # Starburst at the top of the launch.
    $cy = 2
    $bursts = @(
      @(@(-1,-1,'\'), @(-1,0,'|'), @(-1,1,'/'), @(0,-1,'-'), @(0,0,'*'), @(0,1,'-'), @(1,-1,'/'), @(1,0,'|'), @(1,1,'\')),
      @(@(-2,0,'|'), @(-2,-2,'.'), @(-2,2,'.'), @(-1,-2,'*'), @(-1,2,'*'), @(0,-4,'-'), @(0,-3,'-'), @(0,0,'+'), @(0,3,'-'), @(0,4,'-'), @(1,-2,'*'), @(1,2,'*'), @(2,-2,'.'), @(2,2,'.'), @(2,0,'|')),
      @(@(-3,0,'*'), @(-3,-4,'.'), @(-3,4,'.'), @(-2,-6,'.'), @(-2,6,'.'), @(0,-7,'*'), @(0,7,'*'), @(0,-5,'+'), @(0,5,'+'), @(2,-6,'.'), @(2,6,'.'), @(3,-4,'.'), @(3,4,'.'), @(3,0,'*'), @(-1,-5,'*'), @(-1,5,'*'), @(1,-5,'*'), @(1,5,'*'))
    )
    $bcols = @('White', 'Yellow', 'DarkYellow')
    $bwait = @(70, 70, 100)
    for ($f = 0; $f -lt $bursts.Count; $f++) {
      $script:CasFrame++
      Show-CasSky -From 0 -To 8
      foreach ($pt in $bursts[$f]) {
        $r = $cy + [int]$pt[0]
        $c = $cx + [int]$pt[1]
        if ($r -ge 0 -and $r -lt $h -and $c -ge 0 -and $c -lt $w) {
          Write-CasAt -Row $r -Col $c -Text ([string]$pt[2]) -Color $bcols[$f]
        }
      }
      Start-Sleep -Milliseconds $bwait[$f]
    }

    # Settle on the completed panel.
    Show-CasPanel -Progress 1 -Done $Done -Total $Done -Elapsed $Elapsed -Complete -NoSky
  } catch {}
}

# ======================================================================

Write-Host ''
Write-Host 'Claude Auto Switcher - installer' -ForegroundColor Cyan
Write-Host "Repo: $Owner/$Repo"

# 1. Find the newest published release and pick the right zip.
$headers = @{ 'User-Agent' = 'claude-auto-switcher-installer'; 'Accept' = 'application/vnd.github+json' }
$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Owner/$Repo/releases/latest" -Headers $headers

$asset = $release.assets |
  Where-Object { $_.name -like '*.zip' -and (($_.name -like '*lite*') -eq [bool]$Lite) } |
  Select-Object -First 1

if (-not $asset) {
  throw "No matching zip found in the latest release ($($release.tag_name)). Check that the repo is public and has a release."
}

Write-Host "Latest version: $($release.tag_name)  ->  $($asset.name)"

# 2. Stop any running copy so the exe can be replaced.
Get-Process -Name 'Claude Auto Switcher' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 600

# 3. Download with the animated progress panel.
$tmp = Join-Path $env:TEMP ('cas-install-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$zip = Join-Path $tmp 'release.zip'

Start-CasAnimation -Version $release.tag_name
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$bytesDone = 0L
$downloadOk = $false
try {
  if (-not $script:CasAnim) { Write-Host "Downloading $($asset.name) ..." }

  $req = [System.Net.HttpWebRequest]::Create($asset.browser_download_url)
  $req.UserAgent = 'claude-auto-switcher-installer'
  $req.AllowAutoRedirect = $true
  $req.Timeout = 30000
  $req.ReadWriteTimeout = 60000
  $resp = $req.GetResponse()
  try {
    $total = -1L
    if ($resp.ContentLength -gt 0) { $total = [long]$resp.ContentLength }
    $inStream = $resp.GetResponseStream()
    $outStream = [System.IO.File]::Create($zip)
    try {
      $buf = New-Object byte[] 65536
      $last = -1000
      while (($n = $inStream.Read($buf, 0, $buf.Length)) -gt 0) {
        $outStream.Write($buf, 0, $n)
        $bytesDone += $n
        $now = $sw.ElapsedMilliseconds
        if ($script:CasAnim) {
          if (($now - $last) -ge 70) {
            $last = $now
            $secs = $now / 1000.0
            if ($total -gt 0) {
              $p = $bytesDone / [double]$total
              if ($p -gt 1) { $p = 1 }
              Show-CasPanel -Progress $p -Done $bytesDone -Total $total -Elapsed $secs
            } else {
              Show-CasPanel -Done $bytesDone -Total $total -Elapsed $secs -Marquee
            }
          }
        } elseif (($now - $last) -ge 500) {
          $last = $now
          Write-Host ("  ... " + (Get-CasMb $bytesDone) + " MB")
        }
      }
      $outStream.Flush()
    } finally {
      $outStream.Close()
    }
  } finally {
    $resp.Close()
  }
  $sw.Stop()

  if ($script:CasAnim) {
    Invoke-CasCelebration -Done $bytesDone -Elapsed $sw.Elapsed.TotalSeconds
  } else {
    Write-Host ("Downloaded " + (Get-CasMb $bytesDone) + " MB in " + $sw.Elapsed.TotalSeconds.ToString('0.0', (Get-CasInv)) + "s") -ForegroundColor Green
  }
  $downloadOk = $true
} finally {
  if ($downloadOk) { Stop-CasAnimation -Row 4 } else { Stop-CasAnimation }
}

Expand-Archive -Path $zip -DestinationPath $tmp -Force

$srcExe  = Join-Path $tmp 'Claude Auto Switcher.exe'
$srcRead = Join-Path $tmp 'README.txt'
if (-not (Test-Path $srcExe)) { throw 'The downloaded zip did not contain Claude Auto Switcher.exe.' }

# 4. Install into %LOCALAPPDATA%\ClaudeSwitcher\app and keep user data in %LOCALAPPDATA%\ClaudeSwitcher.
$installDir = Join-Path $env:LOCALAPPDATA 'ClaudeSwitcher\app'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$dstExe = Join-Path $installDir 'Claude Auto Switcher.exe'

$copied = $false
for ($i = 0; $i -lt 6 -and -not $copied; $i++) {
  try { Copy-Item -LiteralPath $srcExe -Destination $dstExe -Force; $copied = $true }
  catch { Start-Sleep -Seconds 1 }
}
if (-not $copied) { throw 'Could not replace the installed exe (it may still be running).' }
if (Test-Path $srcRead) { Copy-Item -LiteralPath $srcRead -Destination (Join-Path $installDir 'README.txt') -Force }

Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue

Write-Host "Installed to: $dstExe" -ForegroundColor Green

# 5. Launch it.
if (-not $NoLaunch) {
  Start-Process -FilePath $dstExe
  Write-Host 'Claude Auto Switcher is opening...' -ForegroundColor Green
}

Write-Host ''
Write-Host 'Done! Run the same command again any time to update to the newest version.' -ForegroundColor Cyan

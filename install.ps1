# Claude Auto Switcher - one-command installer / updater.
#
# Friends run this in PowerShell:
#   irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1 | iex
#
# Optional lite build (tiny launcher, downloads the Node runtime on first run):
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1))) -Lite
#
# Installs into %LOCALAPPDATA%\ClaudeSwitcher\app, launches the app, and also
# leaves a ready-to-open "Claude Auto Switcher.exe" in your real Downloads folder
# so you can start it again from File Explorer any time without re-running this.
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
#
# The download plays as a full-terminal scene: a deep-space gradient, a small
# shaded 3D cube spinning in the middle, orbiting sparkles and a glossy
# progress bar. When the download finishes the cube bursts into a firework
# and the whole terminal spells DONE. Everything uses 24-bit ANSI colour
# (enabled below); if the console does not support it, the installer falls
# back to plain progress lines.
# (All glyphs are built from code points so this file stays ASCII-only.)
# ======================================================================

$script:CasEsc    = [string][char]27
$script:CasAnim   = $false
$script:CasAlt    = $false
$script:CasWidth  = 0
$script:CasHeight = 0
$script:CasFrame  = 0
$script:CasTitle  = ''
$script:CasMode   = 'load'
$script:CasCeleFrame = 0
$script:CasParts  = @()
$script:CasCh     = $null
$script:CasCol    = $null
$script:CasStars  = @()
$script:CasFgCache = @{}
$script:CasRgbCache = @{}

function Get-CasInv { [Globalization.CultureInfo]::InvariantCulture }

function Get-CasMb {
  param([long]$Bytes)
  return ($Bytes / 1MB).ToString('0.0', (Get-CasInv))
}

# ---- ANSI / grid plumbing ------------------------------------------------

function Enable-CasVt {
  try {
    if (-not ('CasNative.Native' -as [type])) {
      Add-Type -Namespace CasNative -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern System.IntPtr GetStdHandle(int nStdHandle);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern bool GetConsoleMode(System.IntPtr hConsoleHandle, out uint lpMode);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern bool SetConsoleMode(System.IntPtr hConsoleHandle, uint dwMode);
'@
    }
    $h = [CasNative.Native]::GetStdHandle(-11)
    $m = [uint32]0
    if ([CasNative.Native]::GetConsoleMode($h, [ref]$m)) {
      [void][CasNative.Native]::SetConsoleMode($h, ($m -bor [uint32]4))
      return $true
    }
  } catch {}
  return $false
}

function Cas-Pack {
  param([int]$R, [int]$G, [int]$B)
  if ($R -lt 0) { $R = 0 } elseif ($R -gt 255) { $R = 255 }
  if ($G -lt 0) { $G = 0 } elseif ($G -gt 255) { $G = 255 }
  if ($B -lt 0) { $B = 0 } elseif ($B -gt 255) { $B = 255 }
  $v = ($R -shl 16) -bor ($G -shl 8) -bor $B
  if ($v -eq 0) { $v = 1 }
  return [int]$v
}

function Cas-FgSeq {
  param([int]$Rgb)
  $s = $script:CasFgCache[$Rgb]
  if ($null -ne $s) { return $s }
  $r = ($Rgb -shr 16) -band 255
  $g = ($Rgb -shr 8) -band 255
  $b = $Rgb -band 255
  $s = "$($script:CasEsc)[38;2;$r;$g;${b}m"
  $script:CasFgCache[$Rgb] = $s
  return $s
}

function Cas-RgbSeq {
  param([int]$R, [int]$G, [int]$B)
  $key = $R * 65536 + $G * 256 + $B
  $s = $script:CasRgbCache[$key]
  if ($null -ne $s) { return $s }
  $s = "$($script:CasEsc)[38;2;$R;$G;${B}m"
  $script:CasRgbCache[$key] = $s
  return $s
}

function Cas-Mix {
  param([int]$R1, [int]$G1, [int]$B1, [int]$R2, [int]$G2, [int]$B2, [double]$T)
  if ($T -lt 0) { $T = 0 } elseif ($T -gt 1) { $T = 1 }
  return @([int]($R1 + ($R2 - $R1) * $T), [int]($G1 + ($G2 - $G1) * $T), [int]($B1 + ($B2 - $B1) * $T))
}

function Clear-CasGrid {
  if ($null -eq $script:CasCh) { return }
  [Array]::Clear($script:CasCh, 0, $script:CasCh.Length)
  [Array]::Clear($script:CasCol, 0, $script:CasCol.Length)
}

function Set-CasCell {
  param([int]$X, [int]$Y, [string]$Ch, [int]$Rgb)
  if ($Y -lt 0 -or $Y -ge $script:CasHeight -or $X -lt 0 -or $X -ge $script:CasWidth) { return }
  if ([string]::IsNullOrEmpty($Ch)) { return }
  $i = $Y * $script:CasWidth + $X
  $script:CasCh[$i] = [char]$Ch[0]
  $script:CasCol[$i] = [int]$Rgb
}

function Set-CasCellSoft {
  # Draw only where nothing has been drawn yet (keeps the cube on top).
  param([int]$X, [int]$Y, [string]$Ch, [int]$Rgb)
  if ($Y -lt 0 -or $Y -ge $script:CasHeight -or $X -lt 0 -or $X -ge $script:CasWidth) { return }
  $i = $Y * $script:CasWidth + $X
  if ($script:CasCh[$i] -ne [char]0) { return }
  $script:CasCh[$i] = [char]$Ch[0]
  $script:CasCol[$i] = [int]$Rgb
}

function Set-CasGradText {
  param([int]$Row, [string]$Text, [object[]]$Stops, [int]$FromX = -1)
  if ($Row -lt 0 -or $Row -ge $script:CasHeight) { return }
  $len = $Text.Length
  if ($len -eq 0) { return }
  $x = [int][Math]::Floor(($script:CasWidth - $len) / 2)
  if ($FromX -ge 0) { $x = $FromX }
  for ($i = 0; $i -lt $len; $i++) {
    $c = $Text[$i]
    if ($c -eq ' ') { continue }
    $t = 0.0
    if ($len -gt 1) { $t = $i / [double]($len - 1) }
    $seg = $t * ($Stops.Count - 1)
    $si = [int][Math]::Floor($seg)
    if ($si -ge ($Stops.Count - 1)) { $si = $Stops.Count - 2 }
    if ($si -lt 0) { $si = 0 }
    $f = $seg - $si
    $a = $Stops[$si]; $b = $Stops[$si + 1]
    $col = Cas-Pack ([int]($a[0] + ($b[0] - $a[0]) * $f)) ([int]($a[1] + ($b[1] - $a[1]) * $f)) ([int]($a[2] + ($b[2] - $a[2]) * $f))
    Set-CasCell -X ($x + $i) -Y $Row -Ch ([string]$c) -Rgb $col
  }
}

# ---- scene pieces ---------------------------------------------------------

function Initialize-CasStars {
  param([int]$Width, [int]$Height)
  $list = @()
  $seed = 987654321
  $chars = @('.', '+', '*', '.', '-', '.')
  $pal = @(
    @(93, 143, 239), @(147, 197, 253), @(196, 181, 253),
    @(249, 168, 212), @(125, 211, 252), @(226, 232, 240)
  )
  $count = [Math]::Max(34, [int]($Width * $Height / 62))
  for ($i = 0; $i -lt $count; $i++) {
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $x = $seed % [Math]::Max(1, $Width)
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $y = $seed % [Math]::Max(1, $Height)
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $ph = ($seed % 100) / 100.0
    $list += [pscustomobject]@{
      X = $x; Y = $y; Ph = $ph
      Ch = [string]$chars[$i % $chars.Length]
      Rgb = Cas-Pack $pal[$i % $pal.Count][0] $pal[$i % $pal.Count][1] $pal[$i % $pal.Count][2]
    }
  }
  return $list
}

function Draw-CasBackdrop {
  # Stars + a slow halo orbiting the cube sit behind everything else.
  $f = $script:CasFrame
  foreach ($st in $script:CasStars) {
    $tw = 0.5 + 0.5 * [Math]::Sin(($f * 0.085) + $st.Ph * 6.283)
    if ($tw -lt 0.22) { continue }
    $x = $st.X; $y = $st.Y
    # Keep the title / progress bands clean.
    if ($y -le 4 -or $y -ge ($script:CasHeight - 5)) { continue }
    $r = [int](($st.Rgb -shr 16) -band 255)
    $g = [int](($st.Rgb -shr 8) -band 255)
    $b = [int]($st.Rgb -band 255)
    $k = 0.35 + 0.65 * $tw
    $col = Cas-Pack ([int]($r * $k)) ([int]($g * $k)) ([int]($b * $k))
    Set-CasCellSoft -X $x -Y $y -Ch $st.Ch -Rgb $col
  }

  $cx = [int][Math]::Floor($script:CasWidth / 2)
  $cy = [int][Math]::Floor($script:CasHeight * 0.48)
  $sz = [Math]::Min(8.4, [Math]::Max(3.6, [Math]::Min($script:CasWidth / 18.0, $script:CasHeight / 4.2)))
  $orbit = 12
  $rot = $f * 0.055
  for ($i = 0; $i -lt $orbit; $i++) {
    $a = $rot + ($i * 6.2831853 / $orbit)
    $rx = $sz * (2.5 + 0.18 * [Math]::Sin($f * 0.06 + $i))
    $ry = $sz * 1.05
    $x = [int][Math]::Round($cx + [Math]::Cos($a) * $rx)
    $y = [int][Math]::Round($cy + [Math]::Sin($a) * $ry)
    $front = [Math]::Sin($a) -gt 0
    $ch = '.'
    if (($i + $f) % 4 -eq 0) { $ch = '+' }
    if ($front) {
      $m = Cas-Mix 125 211 252 196 181 253 ($i / [double]$orbit)
      $col = Cas-Pack ([int]$m[0]) ([int]$m[1]) ([int]$m[2])
    } else {
      $m = Cas-Mix 59 130 246 147 51 234 ($i / [double]$orbit)
      $col = Cas-Pack ([int]($m[0] * 0.62)) ([int]($m[1] * 0.62)) ([int]($m[2] * 0.62))
    }
    Set-CasCellSoft -X $x -Y $y -Ch $ch -Rgb $col
  }
}

function Render-CasCube {
  param([int]$Cx, [int]$Cy, [double]$Size, [double]$Ax, [double]$Ay, [double]$Fade = 1.0)
  if ($Size -le 0.4) { return }
  $ca = [Math]::Cos($Ax); $sa = [Math]::Sin($Ax)
  $cb = [Math]::Cos($Ay); $sb = [Math]::Sin($Ay)
  $base = @(
    @(-1, -1, -1), @(1, -1, -1), @(1, 1, -1), @(-1, 1, -1),
    @(-1, -1, 1),  @(1, -1, 1),  @(1, 1, 1),  @(-1, 1, 1)
  )
  $vx = New-Object 'double[]' 8
  $vy = New-Object 'double[]' 8
  $vz = New-Object 'double[]' 8
  $sx = New-Object 'double[]' 8
  $sy = New-Object 'double[]' 8
  $focal = 6.4
  for ($i = 0; $i -lt 8; $i++) {
    $x = [double]$base[$i][0]; $y = [double]$base[$i][1]; $z = [double]$base[$i][2]
    $x1 = $x * $cb + $z * $sb
    $z1 = -$x * $sb + $z * $cb
    $y2 = $y * $ca - $z1 * $sa
    $z2 = $y * $sa + $z1 * $ca
    $vx[$i] = $x1; $vy[$i] = $y2; $vz[$i] = $z2
    $per = $focal / ($focal - $z2)
    $sx[$i] = $Cx + $x1 * $Size * $per
    $sy[$i] = $Cy - $y2 * $Size * 0.60 * $per
  }

  $lx = -0.38; $ly = 0.62; $lz = 0.69
  $faces = @(
    @{ V = @(4, 5, 6, 7); C = @(103, 232, 249) },
    @{ V = @(1, 0, 3, 2); C = @(59, 130, 246) },
    @{ V = @(5, 1, 2, 6); C = @(167, 139, 250) },
    @{ V = @(0, 4, 7, 3); C = @(240, 171, 252) },
    @{ V = @(7, 6, 2, 3); C = @(224, 242, 254) },
    @{ V = @(0, 1, 5, 4); C = @(99, 102, 241) }
  )
  $drawn = @()
  foreach ($face in $faces) {
    $a = $face.V[0]; $b = $face.V[1]; $c = $face.V[2]; $d = $face.V[3]
    $avgZ = ($vz[$a] + $vz[$b] + $vz[$c] + $vz[$d]) / 4.0
    $ux = $vx[$b] - $vx[$a]; $uy = $vy[$b] - $vy[$a]; $uz = $vz[$b] - $vz[$a]
    $wx = $vx[$c] - $vx[$a]; $wy = $vy[$c] - $vy[$a]; $wz = $vz[$c] - $vz[$a]
    $nx = $uy * $wz - $uz * $wy
    $ny = $uz * $wx - $ux * $wz
    $nz = $ux * $wy - $uy * $wx
    $nl = [Math]::Sqrt($nx * $nx + $ny * $ny + $nz * $nz)
    if ($nl -lt 0.0001) { continue }
    $nx /= $nl; $ny /= $nl; $nz /= $nl
    # outward normal (points away from the cube centre)
    $cx3 = ($vx[$a] + $vx[$b] + $vx[$c] + $vx[$d]) / 4.0
    $cy3 = ($vy[$a] + $vy[$b] + $vy[$c] + $vy[$d]) / 4.0
    $cz3 = ($vz[$a] + $vz[$b] + $vz[$c] + $vz[$d]) / 4.0
    if (($nx * $cx3 + $ny * $cy3 + $nz * $cz3) -lt 0) { $nx = -$nx; $ny = -$ny; $nz = -$nz }
    $dot = $nx * $lx + $ny * $ly + $nz * $lz
    if ($dot -lt 0) { $dot = 0 }
    $spec = [Math]::Pow($dot, 12) * 0.55
    $bright = (0.34 + 0.78 * $dot) * $Fade
    $drawn += [pscustomobject]@{
      Z = $avgZ; SX = @($sx[$a], $sx[$b], $sx[$c], $sx[$d]); SY = @($sy[$a], $sy[$b], $sy[$c], $sy[$d])
      R = [int](($face.C[0] * $bright) + 255 * $spec)
      G = [int](($face.C[1] * $bright) + 255 * $spec)
      B = [int](($face.C[2] * $bright) + 255 * $spec)
      Shade = $bright + $spec
    }
  }
  foreach ($fc in ($drawn | Sort-Object Z)) {
    $xs = $fc.SX; $ys = $fc.SY
    $minX = [Math]::Max(0, [int][Math]::Floor(($xs | Measure-Object -Minimum).Minimum) - 1)
    $maxX = [Math]::Min($script:CasWidth - 1, [int][Math]::Ceiling(($xs | Measure-Object -Maximum).Maximum) + 1)
    $minY = [Math]::Max(0, [int][Math]::Floor(($ys | Measure-Object -Minimum).Minimum) - 1)
    $maxY = [Math]::Min($script:CasHeight - 1, [int][Math]::Ceiling(($ys | Measure-Object -Maximum).Maximum) + 1)
    $shade = $fc.Shade
    $ch = [string][char]0x2588      # full block
    if ($shade -lt 0.52) { $ch = [string][char]0x2593 }      # dark shade
    elseif ($shade -lt 0.72) { $ch = [string][char]0x2592 }  # medium shade
    if ($shade -lt 0.30) { $ch = [string][char]0x2591 }      # light shade
    $col = Cas-Pack $fc.R $fc.G $fc.B
    for ($y = $minY; $y -le $maxY; $y++) {
      for ($x = $minX; $x -le $maxX; $x++) {
        $px = $x + 0.5; $py = $y + 0.5
        $sgn = 0; $inside = $true
        for ($e = 0; $e -lt 4; $e++) {
          $x1 = $xs[$e]; $y1 = $ys[$e]
          $x2 = $xs[($e + 1) % 4]; $y2 = $ys[($e + 1) % 4]
          $cr = ($x2 - $x1) * ($py - $y1) - ($y2 - $y1) * ($px - $x1)
          if ([Math]::Abs($cr) -lt 0.0001) { continue }
          $s = 1
          if ($cr -lt 0) { $s = -1 }
          if ($sgn -eq 0) { $sgn = $s }
          elseif ($sgn -ne $s) { $inside = $false; break }
        }
        if ($inside) { Set-CasCell -X $x -Y $y -Ch $ch -Rgb $col }
      }
    }
  }
  # Little glints on the front corners.
  $glint = @(5, 6, 7, 4)
  for ($i = 0; $i -lt $glint.Count; $i++) {
    $idx = $glint[$i]
    if (($script:CasFrame + $i * 2) % 5 -eq 0) {
      $gx = [int][Math]::Round($sx[$idx]); $gy = [int][Math]::Round($sy[$idx])
      Set-CasCell -X ($gx - 1) -Y $gy -Ch '+' -Rgb (Cas-Pack 255 250 235)
      Set-CasCell -X ($gx + 1) -Y $gy -Ch '+' -Rgb (Cas-Pack 186 230 253)
    }
  }
}

function Draw-CasProgress {
  param([double]$Progress, [long]$Done, [long]$Total, [double]$Elapsed, [bool]$Complete)
  $w = $script:CasWidth
  $h = $script:CasHeight
  $row = $h - 4
  $barW = [Math]::Min(58, $w - 20)
  if ($barW -lt 12) { $barW = [Math]::Max(8, $w - 12) }
  $x0 = [int][Math]::Floor(($w - ($barW + 2)) / 2)
  if ($Progress -lt 0) { $Progress = 0 }
  if ($Progress -gt 1) { $Progress = 1 }
  $filled = [int][Math]::Floor($Progress * $barW)
  if ($Progress -ge 0.9999) { $filled = $barW }
  $bright = Cas-Pack 120 130 190
  Set-CasCell -X ($x0 - 1) -Y $row -Ch '[' -Rgb (Cas-Pack 160 178 224)
  Set-CasCell -X ($x0 + $barW) -Y $row -Ch ']' -Rgb (Cas-Pack 160 178 224)

  $shift = ($script:CasFrame * 0.09)
  for ($i = 0; $i -lt $barW; $i++) {
    $t = $i / [double][Math]::Max(1, $barW - 1)
    if ($i -lt $filled) {
      if ($Complete) {
        # Gold / white / pink flush after a finished download.
        $wave = 0.5 + 0.5 * [Math]::Sin($i * 0.38 - $script:CasFrame * 0.55)
        $col = Cas-Mix 255 179 71 255 245 214 $wave
        if (($i - $filled + $script:CasFrame) % 9 -eq 0) { $col = Cas-Mix 255 245 214 125 211 252 0.65 }
      } else {
        # Cyan -> violet -> pink across the filled portion, with a moving sheen.
        if ($t -lt 0.5) { $col = Cas-Mix 56 189 248 167 139 250 ($t * 2) }
        else { $col = Cas-Mix 167 139 250 244 114 182 (($t - 0.5) * 2) }
        $sheen = 0.5 + 0.5 * [Math]::Sin($i * 0.5 - $shift)
        if ($sheen -gt 0.84) { $col = Cas-Mix $col[0] $col[1] $col[2] 255 255 255 (($sheen - 0.84) * 4.4) }
      }
      $ch = [string][char]0x2588
      if ($i -eq ($filled - 1) -and -not $Complete) { $ch = [string][char]0x2593 }
      Set-CasCell -X ($x0 + $i) -Y $row -Ch $ch -Rgb (Cas-Pack $col[0] $col[1] $col[2])
    } else {
      # Empty track: faint dotted shimmer.
      $glow = 0.5 + 0.5 * [Math]::Sin($i * 0.34 - $shift * 1.6)
      $ch = [string][char]0x2591
      if ($glow -gt 0.78 -and $i -lt ($filled + 6) -and -not $Complete) { $ch = [string][char]0x2592 }
      Set-CasCell -X ($x0 + $i) -Y $row -Ch $ch -Rgb (Cas-Pack (38 + [int](20 * $glow)) (44 + [int](24 * $glow)) (78 + [int](34 * $glow)))
    }
  }

  $pct = [int][Math]::Round($Progress * 100)
  if ($Complete) { $pct = 100 }
  $pctTxt = ('' + $pct).PadLeft(3) + '%'
  $pctRgb = Cas-Pack 226 232 255
  if ($Complete) { $pctRgb = Cas-Pack 253 230 138 }
  $px = $x0 + $barW + 3
  for ($i = 0; $i -lt $pctTxt.Length; $i++) {
    Set-CasCell -X ($px + $i) -Y $row -Ch ([string]$pctTxt[$i]) -Rgb $pctRgb
  }

  # Status line under the bar.
  $status = ''
  if ($Total -gt 0) { $status = (Get-CasMb $Done) + ' / ' + (Get-CasMb $Total) + ' MB' }
  else { $status = (Get-CasMb $Done) + ' MB' }
  $elapsedTxt = $Elapsed.ToString('0.0', (Get-CasInv)) + 's'
  $left = [int][Math]::Floor(($w - $barW) / 2)
  if ($left -lt 3) { $left = 3 }
  for ($i = 0; $i -lt $status.Length; $i++) {
    Set-CasCell -X ($left + $i) -Y ($row + 1) -Ch ([string]$status[$i]) -Rgb (Cas-Pack 142 158 204)
  }
  $rightX = [int][Math]::Floor(($w + $barW) / 2) - $elapsedTxt.Length
  if ($rightX -lt ($left + $status.Length + 2)) { $rightX = $left + $status.Length + 2 }
  for ($i = 0; $i -lt $elapsedTxt.Length; $i++) {
    Set-CasCell -X ($rightX + $i) -Y ($row + 1) -Ch ([string]$elapsedTxt[$i]) -Rgb (Cas-Pack 142 158 204)
  }
}

function Draw-CasDoneWord {
  param([int]$Reveal, [int]$Frame)
  $font = @{
    D = @('11110', '10001', '10001', '10001', '11110')
    O = @('01110', '10001', '10001', '10001', '01110')
    N = @('10001', '11001', '10101', '10011', '10001')
    E = @('11111', '10000', '11110', '10000', '11111')
  }
  $word = 'DONE'
  $cellW = 2
  $gap = 1
  $letterW = 5 * $cellW
  $totalW = 4 * $letterW + 3 * $gap
  $startX = [int][Math]::Floor(($script:CasWidth - $totalW) / 2)
  $startY = [int][Math]::Floor($script:CasHeight * 0.42) - 2
  $shown = [int]$Reveal
  for ($li = 0; $li -lt 4; $li++) {
    $rows = $font[[string]$word[$li]]
    for ($r = 0; $r -lt 5; $r++) {
      $line = [string]$rows[$r]
      for ($c = 0; $c -lt 5; $c++) {
        if ($line[$c] -ne '1') { continue }
        $bx = $startX + $li * ($letterW + $gap) + $c * $cellW
        for ($k = 0; $k -lt $cellW; $k++) {
          $x = $bx + $k
          if (($x - $startX) -ge $shown) { continue }
          $y = $startY + $r
          $diag = ($x - $startX) * 0.55 + $y * 1.45 - $Frame * 4.6
          $ph = 0.5 + 0.5 * [Math]::Sin($diag * 0.13)
          $ph2 = 0.5 + 0.5 * [Math]::Sin($diag * 0.13 + 1.9)
          $a = Cas-Mix 255 179 71 255 248 225 $ph
          $col = Cas-Mix $a[0] $a[1] $a[2] 125 211 252 ($ph2 * 0.38)
          Set-CasCell -X $x -Y $y -Ch ([string][char]0x2588) -Rgb (Cas-Pack $col[0] $col[1] $col[2])
          # soft coloured shadow row below for depth
          if (($x - $startX) -lt ($shown - 4)) {
            $sh = Cas-Pack ([int]($col[0] * 0.28)) ([int]($col[1] * 0.28)) ([int]($col[2] * 0.42))
            if ($y + 1 -lt ($script:CasHeight - 5)) { Set-CasCell -X $x -Y ($y + 1) -Ch ([string][char]0x2591) -Rgb $sh }
          }
        }
      }
    }
  }
}

function Initialize-CasBurst {
  $list = @()
  $seed = 246813579
  $chars = @('*', '+', 'o', '.', 'x', '.')
  $pal = @(@(125, 211, 252), @(255, 208, 102), @(244, 114, 182), @(196, 181, 253), @(255, 255, 255), @(103, 232, 249))
  for ($i = 0; $i -lt 76; $i++) {
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $ang = ($seed % 6283) / 1000.0
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $sp = 0.55 + (($seed % 1000) / 1000.0) * 1.9
    $life = 9 + ($i % 8)
    $list += [pscustomobject]@{
      A = $ang; S = $sp; Life = $life
      Ch = [string]$chars[$i % $chars.Length]
      Pal = $pal[$i % $pal.Count]
      Twist = (($i % 5) - 2) * 0.045
    }
  }
  return $list
}

function Draw-CasBurst {
  param([int]$T)
  if ($T -lt 0) { return }
  $cx = [int][Math]::Floor($script:CasWidth / 2)
  $cy = [int][Math]::Floor($script:CasHeight * 0.48)
  # expanding shock ring
  if ($T -le 7) {
    $rad = 2.2 + $T * 2.15
    for ($i = 0; $i -lt 44; $i++) {
      if (($i + $T) % 3 -eq 0) { continue }
      $a = $i * 6.2831853 / 44.0
      $x = [int][Math]::Round($cx + [Math]::Cos($a) * $rad * 1.9)
      $y = [int][Math]::Round($cy + [Math]::Sin($a) * $rad * 0.95)
      $k = 1.0 - ($T / 9.0)
      $ch = '.'
      if ($i % 4 -eq 0) { $ch = '+' }
      Set-CasCell -X $x -Y $y -Ch $ch -Rgb (Cas-Pack ([int](120 * $k + 60)) ([int](190 * $k + 40)) 255)
    }
  }
  foreach ($p in $script:CasParts) {
    if ($T -gt $p.Life) { continue }
    $a = $p.A + $p.Twist * $T
    $dist = $p.S * $T
    $x = [int][Math]::Round($cx + [Math]::Cos($a) * $dist * 2.0)
    $y = [int][Math]::Round($cy + [Math]::Sin($a) * $dist * 1.05 + 0.050 * $T * $T)
    $fade = 1.0 - ($T / [double]$p.Life)
    if ($fade -lt 0.08) { continue }
    $ch = $p.Ch
    if ($fade -lt 0.35) { $ch = '.' }
    $r = [int](($p.Pal[0] * 0.35 + 255 * 0.65) * $fade + 20)
    $g = [int](($p.Pal[1] * 0.35 + 255 * 0.65) * $fade + 20)
    $b = [int](($p.Pal[2] * 0.35 + 255 * 0.65) * $fade + 20)
    # tiny trail
    if ($T -gt 2 -and $p.S -gt 1.0) {
      $xa = [int][Math]::Round($cx + [Math]::Cos($p.A + $p.Twist * ($T - 1)) * $p.S * ($T - 1) * 2.0)
      $ya = [int][Math]::Round($cy + [Math]::Sin($p.A + $p.Twist * ($T - 1)) * $p.S * ($T - 1) * 1.05 + 0.050 * ($T - 1) * ($T - 1))
      if ($script:CasCh[$ya * $script:CasWidth + $xa] -eq [char]0) {
        Set-CasCell -X $xa -Y $ya -Ch '.' -Rgb (Cas-Pack ([int]($r * 0.5)) ([int]($g * 0.5)) ([int]($b * 0.5)))
      }
    }
    Set-CasCell -X $x -Y $y -Ch $ch -Rgb (Cas-Pack $r $g $b)
  }
}

# ---- frame renderer -------------------------------------------------------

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
    $f = $script:CasFrame
    $w = $script:CasWidth
    $h = $script:CasHeight
    Clear-CasGrid

    $celebrating = ($script:CasMode -eq 'celebrate')
    $celeF = $script:CasCeleFrame
    $cx = [int][Math]::Floor($w / 2)
    $cy = [int][Math]::Floor($h * 0.48)
    $size = [Math]::Min(8.4, [Math]::Max(3.6, [Math]::Min($w / 18.0, $h / 4.2)))

    Draw-CasBackdrop

    if ($celebrating) {
      if ($celeF -lt 8) {
        $size2 = $size * (1.0 + 0.28 * [Math]::Sin($celeF * 0.62))
        Render-CasCube -Cx $cx -Cy $cy -Size $size2 -Ax (0.45 + 0.40 * [Math]::Sin($celeF * 0.3)) -Ay ($celeF * 0.52) -Fade 1.0
      } elseif ($celeF -lt 13) {
        $t = $celeF - 8
        $size2 = $size * [Math]::Max(0.0, (1.0 - ($t + 1) / 5.5))
        Render-CasCube -Cx $cx -Cy $cy -Size $size2 -Ax (0.65 + 0.3 * [Math]::Sin($t)) -Ay ($t * 0.9) -Fade 1.0
      }
      Draw-CasBurst -T ($celeF - 8)
      if ($celeF -ge 12) {
        $reveal = ($celeF - 11) * 16
        Draw-CasDoneWord -Reveal $reveal -Frame $celeF
      }
      # celebration header
      if ($celeF -ge 7) {
        Set-CasGradText -Row 2 -Text 'D O W N L O A D   C O M P L E T E' -Stops @(@(255, 236, 179), @(253, 186, 116), @(244, 114, 182))
        $sub = ($script:CasTitle + '  |  unpacking and installing')
        Set-CasGradText -Row 3 -Text $sub -Stops @(@(147, 197, 253), @(196, 181, 253))
      } else {
        Set-CasGradText -Row 2 -Text 'C L A U D E   A U T O   S W I T C H E R' -Stops @(@(125, 211, 252), @(196, 181, 253), @(244, 114, 182))
        Set-CasGradText -Row 3 -Text ($script:CasTitle + '  |  finishing download') -Stops @(@(147, 197, 253), @(196, 181, 253))
      }
      Draw-CasProgress -Progress 1 -Done $Done -Total $Done -Elapsed $Elapsed -Complete $true
    } else {
      Render-CasCube -Cx $cx -Cy $cy -Size $size -Ax (0.62 + 0.26 * [Math]::Sin($f * 0.075)) -Ay ($f * 0.135) -Fade 1.0
      Set-CasGradText -Row 2 -Text 'C L A U D E   A U T O   S W I T C H E R' -Stops @(@(125, 211, 252), @(196, 181, 253), @(244, 114, 182))
      $sub = ($script:CasTitle + '  |  downloading your installer')
      Set-CasGradText -Row 3 -Text $sub -Stops @(@(147, 197, 253), @(196, 181, 253))
      $prog = $Progress
      if ($Marquee) {
        $prog = 0.12 + 0.1 * (0.5 + 0.5 * [Math]::Sin($f * 0.18))
      }
      Draw-CasProgress -Progress $prog -Done $Done -Total $Total -Elapsed $Elapsed -Complete $false
    }

    # ---- paint the whole screen in one write (smooth, no flicker) ----
    $sb = New-Object System.Text.StringBuilder (($w + 8) * ($h + 4))
    [void]$sb.Append($script:CasEsc + '[?25l' + $script:CasEsc + '[H')
    $curFg = -1
    $defaultFg = Cas-Pack 208 218 246
    $t = $f * 0.045
    for ($y = 0; $y -lt $h; $y++) {
      # vertical gradient: deep indigo top -> midnight blue bottom, gentle aurora sway
      $v = $y / [double][Math]::Max(1, $h - 1)
      $br = [int](7 + 9 * $v + 5 * [Math]::Sin($v * 3.4 + $t))
      $bg = [int](11 + 12 * $v + 4 * [Math]::Sin($v * 2.6 + $t * 0.7 + 1.2))
      $bb = [int](27 + 22 * $v + 10 * [Math]::Sin($v * 4.0 - $t * 0.8 + 0.6))
      if ($celebrating -and $celeF -ge 7) {
        $glow = 0.5 + 0.5 * [Math]::Sin($celeF * 0.4)
        $br += [int](10 * $glow); $bg += [int](5 * $glow); $bb += [int](3 * $glow)
      }
      if ($br -lt 2) { $br = 2 }
      [void]$sb.Append($script:CasEsc + '[48;2;' + $br + ';' + $bg + ';' + $bb + 'm')
      $curFg = -1
      $base = $y * $w
      for ($x = 0; $x -lt $w; $x++) {
        $idx = $base + $x
        $ch = $script:CasCh[$idx]
        $fg = $script:CasCol[$idx]
        if ($fg -eq 0) { $fg = $defaultFg }
        if ($fg -ne $curFg) {
          if ($curFg -ne -1) {
            # explicit foreground sequence for 24-bit colour (uses cache)
            $r2 = ($fg -shr 16) -band 255; $g2 = ($fg -shr 8) -band 255; $b2 = $fg -band 255
            [void]$sb.Append($script:CasEsc + '[38;2;' + $r2 + ';' + $g2 + ';' + $b2 + 'm')
          }
          $curFg = $fg
        }
        if ($ch -eq [char]0) { [void]$sb.Append(' ') } else { [void]$sb.Append($ch) }
      }
      [void]$sb.Append($script:CasEsc + '[0m')
    }
    [void]$sb.Append($script:CasEsc + '[?25l')
    [Console]::Out.Write($sb.ToString())
    [Console]::Out.Flush()
  } catch {}
}

# ---- lifecycle ------------------------------------------------------------

function Start-CasAnimation {
  param([string]$Version)
  $script:CasAnim = $false
  $script:CasAlt = $false
  $script:CasMode = 'load'
  $script:CasCeleFrame = 0
  try {
    if ([Console]::IsOutputRedirected) { return }
    if ($Host.Name -ne 'ConsoleHost') { return }
    if (-not (Enable-CasVt)) { return }
    $w = [Console]::WindowWidth
    $h = [Console]::WindowHeight
    if ($w -lt 46 -or $h -lt 14) { return }
    $script:CasWidth = $w
    $script:CasHeight = $h
    $script:CasTitle = "Claude Auto Switcher $Version"
    $script:CasFrame = 0
    $script:CasCh = New-Object char[] ($w * $h)
    $script:CasCol = New-Object int[] ($w * $h)
    $script:CasStars = @(Initialize-CasStars -Width $w -Height $h)
    $script:CasFgCache = @{}
    [Console]::Out.Write($script:CasEsc + '[?1049h' + $script:CasEsc + '[2J' + $script:CasEsc + '[?25l')
    [Console]::Out.Flush()
    $script:CasAlt = $true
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
    [Console]::Out.Write($script:CasEsc + '[0m' + $script:CasEsc + '[?25h' + $script:CasEsc + '[?1049l')
    [Console]::Out.Flush()
  } catch {}
  try { [Console]::CursorVisible = $true } catch {}
  $script:CasAnim = $false
  $script:CasAlt = $false
  $script:CasMode = 'load'
}

function Invoke-CasCelebration {
  param([long]$Done, [double]$Elapsed)
  if (-not $script:CasAnim) { return }
  try {
    $script:CasMode = 'celebrate'
    $script:CasParts = @(Initialize-CasBurst)
    for ($f = 0; $f -lt 27; $f++) {
      $script:CasCeleFrame = $f
      Show-CasPanel -Progress 1 -Done $Done -Total $Done -Elapsed $Elapsed -Complete
      if ($f -lt 7) { Start-Sleep -Milliseconds 62 }
      elseif ($f -lt 12) { Start-Sleep -Milliseconds 46 }
      else { Start-Sleep -Milliseconds 55 }
    }
    Start-Sleep -Milliseconds 140
  } catch {}
  $script:CasMode = 'load'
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

# Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue

# 4b. Leave a ready-to-open copy in the user's real Downloads folder so the app
# can be opened again from File Explorer without re-running this command.
function Get-CasDownloadsDir {
  $guid = '{374DE290-123F-4565-9164-39C4925E467B}'
  $candidates = @()
  foreach ($key in @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders'
  )) {
    try {
      $item = Get-ItemProperty -Path $key -ErrorAction Stop
      $prop = $item.PSObject.Properties[$guid]
      if ($prop -and $prop.Value) {
        $candidates += [Environment]::ExpandEnvironmentVariables([string]$prop.Value)
      }
    } catch {}
  }
  if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE 'Downloads') }
  foreach ($c in $candidates) {
    if (-not $c) { continue }
    $c = ([string]$c).Trim().Trim('"')
    if (-not $c) { continue }
    try {
      if (-not (Test-Path -LiteralPath $c)) { New-Item -ItemType Directory -Force -Path $c | Out-Null }
      if (Test-Path -LiteralPath $c -PathType Container) { return (Resolve-Path -LiteralPath $c).Path }
    } catch {}
  }
  return $null
}

$downloadsCopy = ''
$downloadsDir = Get-CasDownloadsDir
if ($downloadsDir) {
  $downloadsCopy = Join-Path $downloadsDir 'Claude Auto Switcher.exe'
  $placed = $false
  for ($i = 0; $i -lt 6 -and -not $placed; $i++) {
    try { Copy-Item -LiteralPath $dstExe -Destination $downloadsCopy -Force; $placed = $true }
    catch { Start-Sleep -Milliseconds 700 }
  }
  if ($placed) {
    Write-Host "Copy saved to: $downloadsCopy" -ForegroundColor Green
  } else {
    Write-Host "Could not save a copy to $downloadsDir - use the installed path above." -ForegroundColor Yellow
    $downloadsCopy = ''
  }
} else {
  Write-Host 'Could not find your Downloads folder - use the installed path above.' -ForegroundColor Yellow
}

Write-Host "Installed to: $dstExe" -ForegroundColor Green

# 5. Launch it.
if (-not $NoLaunch) {
  Start-Process -FilePath $dstExe
  Write-Host 'Claude Auto Switcher is opening...' -ForegroundColor Green
}

Write-Host ''
if ($downloadsCopy) {
  Write-Host "Done! Open 'Claude Auto Switcher' from your Downloads folder any time (or run this command again to update)." -ForegroundColor Cyan
} else {
  Write-Host 'Done! Run the same command again any time to update to the newest version.' -ForegroundColor Cyan
}

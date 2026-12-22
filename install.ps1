# Claude Switcher - one-command installer / updater.
#
# Friends run this in PowerShell:
#   irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1 | iex
#
# Optional lite build (tiny launcher, downloads the Node runtime on first run):
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/ayanalam21/claude-auto-switcher/main/install.ps1))) -Lite
#
# Installs into %LOCALAPPDATA%\ClaudeSwitcher\app, launches the app, and also
# leaves a ready-to-open "Claude Switcher.exe" in your real Downloads folder
# so you can start it again from File Explorer any time without re-running this.
#
# Repo constants are set below.

param(
  [switch]$Lite,     # install the tiny lite build instead of the full exe
  [switch]$NoLaunch, # install only, don't start the app
  [switch]$NoAnim    # plain progress lines (also honoured via CAS_NO_ANIM / NO_COLOR)
)

$ErrorActionPreference = 'Stop'
$script:CasNoAnim = [bool]$NoAnim

# Whatever happens (Ctrl+C, failed download, locked file), never leave the
# console stuck in the animated alternate screen. The guard matters because
# this trap can fire before Stop-CasAnimation has been defined.
trap {
  try { if (Get-Command Stop-CasAnimation -ErrorAction SilentlyContinue) { Stop-CasAnimation } } catch {}
  throw $_.Exception
}

# NO_COLOR is a colour switch only; it must not emit colour codes in plain mode.
function Write-CasLine([string]$Text, [string]$Color = '') {
  if ($Color -and -not $env:NO_COLOR) { Write-Host $Text -ForegroundColor $Color }
  else { Write-Host $Text }
}

# Sweep leftovers from an interrupted earlier run (Ctrl+C leaves a ~35 MB zip).
try {
  Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'cas-install-*' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
} catch {}

# ---- GitHub repo ----
$Owner = 'ayanalam21'
$Repo  = 'claude-auto-switcher'
# ----------------------------------------------------------------------

try {
  [Net.ServicePointManager]::SecurityProtocol =
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

# ======================================================================
# Terminal animation engine
#
# Full-terminal show in 24-bit ANSI colour: parallax stars, comets, data rain,
# synthwave floor, energy rings, a shaded spinning 3D cube, speed/ETA HUD,
# sparkline, glossy comet-headed progress bar with milestone bursts. Then a
# multi-burst firework + confetti DONE celebration, an animated install-stage
# checklist, and a READY finale. Falls back to plain progress lines whenever
# the console cannot render it. All glyphs are built from code points so this
# file stays pure ASCII.
# ======================================================================

$script:CasEsc      = [string][char]27
$script:CasAnim     = $false
$script:CasAltUp    = $false
$script:CasCancelReg = $false
$script:CasCancelHandler = $null
$script:CasUtf8     = $false
$script:CasEnc      = $null
$script:CasHasMode  = $false
$script:CasModeOrig = [uint32]0
$script:CasWidth    = 0
$script:CasHeight   = 0
$script:CasFrame    = 0
$script:CasTitle    = 'Claude Switcher'
$script:CasVersion  = ''
$script:CasNoAnim   = [bool]$NoAnim
$script:CasFlash    = 0
$script:CasWarpWord = ''
$script:CasWarpFrames = 20
$script:CasMode     = 'load'
$script:CasBurstPos = @()
$script:CasCeleFrame = 0
$script:CasParts    = @()
$script:CasPartsB   = @()
$script:CasPartsC   = @()
$script:CasConfetti = @()
$script:CasCh       = $null
$script:CasCol      = $null
$script:CasStars    = @()
$script:CasRain     = @()
$script:CasSpeedHist = @()
$script:CasSpin     = 0.9
$script:CasErrors   = 0
$script:CasMileFrame = -1
$script:CasMileAt   = 0.0
$script:CasSb       = $null
$script:CasZero     = [char]0
$script:CasRowH1    = 2
$script:CasRowH2    = 3
$script:CasRowBar   = 0
$script:CasRowStatus = 0
$script:CasRowMeta  = -1
$script:CasCy       = 0
$script:CasSize     = 6.0
$script:CasFull     = [char]0x2588
$script:CasDark     = [char]0x2593
$script:CasMed      = [char]0x2592
$script:CasLight    = [char]0x2591
$script:CasDotCh    = [char]'.'
$script:CasCheckCh  = [char]'+'
$script:CasSparkCh  = [char]'*'
$script:CasRamp     = @([char]'.', [char]':', [char]'-', [char]'=', [char]'+', [char]'*', [char]'#', [char]'@')
$script:CasSpinChars = @([char]'|', [char]'/', [char]'-', [char]'\')
$script:CasBarRamp  = $null
$script:CasStepLabels  = @('Unpacking package', 'Installing the app', 'Saving Downloads copy', 'Launching app')
$script:CasStepDetails = @('release zip', 'app folder', 'Downloads folder', 'ready to chat')

# Reusable 3D / grid scratch arrays (allocated once by Initialize-CasEngine).
$script:CasVx = $null; $script:CasVy = $null; $script:CasVz = $null
$script:CasSx = $null; $script:CasSy = $null; $script:CasXint = $null
$script:CasFaceV = @()
$script:CasFaceC = @()
$script:CasFaceOrder = $null
$script:CasFaceZ = $null
$script:CasFaceCol = $null
$script:CasFaceGlyph = $null
$script:CasFaceMinX = $null; $script:CasFaceMaxX = $null
$script:CasFaceMinY = $null; $script:CasFaceMaxY = $null
$script:CasFont = $null

function Get-CasInv { [Globalization.CultureInfo]::InvariantCulture }

function Get-CasMb {
  param([long]$Bytes)
  return ($Bytes / 1MB).ToString('0.0', (Get-CasInv))
}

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
      $script:CasModeOrig = $m
      $script:CasHasMode = $true
      return [bool][CasNative.Native]::SetConsoleMode($h, ($m -bor [uint32]4))
    }
  } catch {}
  return $false
}

function Write-CasLeaveAlt {
  # Leave the alternate screen and make the cursor + wrap visible again.
  try {
    if ($script:CasAltUp) {
      $script:CasAltUp = $false
      [Console]::Out.Write($script:CasEsc + '[0m' + $script:CasEsc + '[?7h' + $script:CasEsc + '[?25h' + $script:CasEsc + '[?1049l')
      [Console]::Out.Flush()
    }
  } catch {}
}

function Register-CasCancelGuard {
  # Ctrl+C stops the pipeline without running finally blocks; restore the
  # terminal right here so the window is never left blank or cursorless.
  if ($script:CasCancelReg) { return }
  try {
    $script:CasCancelHandler = [ConsoleCancelEventHandler]{
      param($casSender, $casEvent)
      try {
        if ($script:CasAltUp) {
          $casEsc = [string][char]27
          [Console]::Out.Write($casEsc + '[0m' + $casEsc + '[?7h' + $casEsc + '[?25h' + $casEsc + '[?1049l')
          [Console]::Out.Flush()
          $script:CasAltUp = $false
        }
        if ($script:CasHasMode) {
          try {
            $casH = [CasNative.Native]::GetStdHandle(-11)
            [void][CasNative.Native]::SetConsoleMode($casH, $script:CasModeOrig)
          } catch {}
          $script:CasHasMode = $false
        }
      } catch {}
    }
    [Console]::CancelKeyPress += $script:CasCancelHandler
    $script:CasCancelReg = $true
  } catch {}
}

function Restore-CasConsoleMode {
  if (-not $script:CasHasMode) { return }
  $script:CasHasMode = $false
  try {
    $h = [CasNative.Native]::GetStdHandle(-11)
    [void][CasNative.Native]::SetConsoleMode($h, $script:CasModeOrig)
  } catch {}
}

function Restore-CasEncoding {
  if ($null -ne $script:CasEnc) {
    try { [Console]::OutputEncoding = $script:CasEnc } catch {}
    $script:CasEnc = $null
  }
  $script:CasUtf8 = $false
}

function Set-CasGlyphs {
  # Block shade glyphs are CP437-safe and always available.
  $script:CasFull  = [char]0x2588
  $script:CasDark  = [char]0x2593
  $script:CasMed   = [char]0x2592
  $script:CasLight = [char]0x2591
  if ($script:CasUtf8) {
    $script:CasRamp = @([char]0x2581, [char]0x2582, [char]0x2583, [char]0x2584, [char]0x2585, [char]0x2586, [char]0x2587, [char]0x2588)
    $script:CasCheckCh = [char]0x2714
    $script:CasSparkCh = [char]0x2726
    $script:CasDotCh = [char]0x00B7
  } else {
    $script:CasRamp = @([char]'.', [char]':', [char]'-', [char]'=', [char]'+', [char]'*', [char]'#', [char]'@')
    $script:CasCheckCh = [char]'+'
    $script:CasSparkCh = [char]'*'
    $script:CasDotCh = [char]'.'
  }
  $script:CasSpinChars = @([char]'|', [char]'/', [char]'-', [char]'\')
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

function Cas-Mix {
  param([int]$R1, [int]$G1, [int]$B1, [int]$R2, [int]$G2, [int]$B2, [double]$T)
  if ($T -lt 0) { $T = 0 } elseif ($T -gt 1) { $T = 1 }
  return @(
    [int]($R1 + ($R2 - $R1) * $T),
    [int]($G1 + ($G2 - $G1) * $T),
    [int]($B1 + ($B2 - $B1) * $T)
  )
}

function Initialize-CasEngine {
  # Scratch arrays and static tables so frame rendering allocates almost nothing.
  $script:CasVx = New-Object 'double[]' 8
  $script:CasVy = New-Object 'double[]' 8
  $script:CasVz = New-Object 'double[]' 8
  $script:CasSx = New-Object 'double[]' 8
  $script:CasSy = New-Object 'double[]' 8
  $script:CasXint = New-Object 'double[]' 4
  $script:CasFaceOrder = New-Object 'int[]' 6
  $script:CasFaceZ = New-Object 'double[]' 6
  $script:CasFaceCol = New-Object 'int[]' 6
  $script:CasFaceGlyph = New-Object 'char[]' 6
  $script:CasFaceMinX = New-Object 'int[]' 6
  $script:CasFaceMaxX = New-Object 'int[]' 6
  $script:CasFaceMinY = New-Object 'int[]' 6
  $script:CasFaceMaxY = New-Object 'int[]' 6
  $script:CasFaceV = @(
    @(4, 5, 6, 7), @(1, 0, 3, 2), @(5, 1, 2, 6),
    @(0, 4, 7, 3), @(7, 6, 2, 3), @(0, 1, 5, 4)
  )
  $script:CasFaceC = @(
    @(103, 232, 249), @(59, 130, 246), @(167, 139, 250),
    @(240, 171, 252), @(224, 242, 254), @(99, 102, 241)
  )
  # Glyph ramp is chosen by Set-CasGlyphs (UTF-8 vs ASCII fallback).
  # Precomputed progress-bar fill gradient (cyan -> violet -> pink), 64 steps.
  $ramp = New-Object 'int[]' 64
  for ($i = 0; $i -lt 64; $i++) {
    $t = $i / 63.0
    if ($t -lt 0.5) { $c = Cas-Mix 56 189 248 167 139 250 ($t * 2) }
    else { $c = Cas-Mix 167 139 250 244 114 182 (($t - 0.5) * 2) }
    $ramp[$i] = Cas-Pack $c[0] $c[1] $c[2]
  }
  $script:CasBarRamp = $ramp
  $script:CasFont = @{
    D = @('11110', '10001', '10001', '10001', '11110')
    O = @('01110', '10001', '10001', '10001', '01110')
    N = @('10001', '11001', '10101', '10011', '10001')
    E = @('11111', '10000', '11110', '10000', '11111')
    R = @('11110', '10001', '11110', '10100', '10011')
    A = @('01110', '10001', '11111', '10001', '10001')
    Y = @('10001', '10001', '01110', '00100', '00100')
    B = @('11110', '10001', '11110', '10001', '11110')
    T = @('11111', '00100', '00100', '00100', '00100')
    S = @('01111', '10000', '01110', '00001', '11110')
    W = @('10001', '10001', '10101', '11011', '10001')
    I = @('11111', '00100', '00100', '00100', '11111')
    C = @('01111', '10000', '10000', '10000', '01111')
    H = @('10001', '10001', '11111', '10001', '10001')
    L = @('10000', '10000', '10000', '10000', '11111')
    U = @('10001', '10001', '10001', '10001', '01110')
    G = @('01110', '10001', '10000', '10011', '01110')
    F = @('11111', '10000', '11110', '10000', '10000')
    K = @('10001', '10010', '11100', '10010', '10001')
    P = @('11110', '10001', '11110', '10000', '10000')
  }
}

function Update-CasLayout {
  $w = $script:CasWidth; $h = $script:CasHeight
  $h1 = 2
  if ($h -lt 17) { $h1 = 1 }
  $h2 = $h1 + 1
  $bar = $h - 4
  $meta = $bar - 1
  if ($h -lt 17) { $meta = -1 }
  $cy = [int][Math]::Floor(($h2 + 1 + $bar - 1) / 2)
  $size = [Math]::Min(8.6, [Math]::Max(3.4, [Math]::Min($w / 18.0, ($bar - $h2 - 2) / 2.6)))
  $script:CasRowH1 = $h1
  $script:CasRowH2 = $h2
  $script:CasRowBar = $bar
  $script:CasRowStatus = $bar + 1
  $script:CasRowMeta = $meta
  $script:CasCy = $cy
  $script:CasSize = $size
}

function Initialize-CasGrid {
  param([int]$Width, [int]$Height)
  $script:CasWidth = $Width
  $script:CasHeight = $Height
  $script:CasCh = New-Object char[] ($Width * $Height)
  $script:CasCol = New-Object int[] ($Width * $Height)
  $script:CasSb = New-Object System.Text.StringBuilder (($Width * 26) * ($Height + 4))
  Update-CasLayout
  $script:CasStars = @(Initialize-CasStars -Width $Width -Height $Height)
  $script:CasRain = @(Initialize-CasRain -Width $Width -Height $Height)
  $script:CasSpeedHist = @()
  $script:CasMileFrame = -1
}

function Clear-CasGrid {
  if ($null -eq $script:CasCh) { return }
  [Array]::Clear($script:CasCh, 0, $script:CasCh.Length)
  [Array]::Clear($script:CasCol, 0, $script:CasCol.Length)
}

function Draw-CasText {
  param([int]$X, [int]$Y, [string]$Text, [int]$Rgb)
  if ($Y -lt 0 -or $Y -ge $script:CasHeight -or [string]::IsNullOrEmpty($Text)) { return }
  $ch = $script:CasCh; $col = $script:CasCol
  $W = $script:CasWidth
  $x = $X
  $n = $Text.Length
  for ($i = 0; $i -lt $n; $i++) {
    if ($x -ge 0 -and $x -lt $W) {
      $idx = $Y * $W + $x
      $ch[$idx] = $Text[$i]
      $col[$idx] = $Rgb
    }
    $x++
  }
}

function Limit-CasText {
  param([string]$Text, [int]$Max)
  if ($null -eq $Text) { return '' }
  if ($Max -lt 1) { return '' }
  if ($Text.Length -le $Max) { return $Text }
  if ($Max -le 2) { return $Text.Substring(0, $Max) }
  return $Text.Substring(0, $Max - 1) + [char]'.'
}

function Set-CasGradText {
  param([int]$Row, [string]$Text, [object[]]$Stops, [int]$FromX = -1)
  $h = $script:CasHeight; $w = $script:CasWidth
  if ($Row -lt 0 -or $Row -ge $h -or [string]::IsNullOrEmpty($Text)) { return }
  if ($null -eq $Stops -or $Stops.Count -lt 1) { return }
  $len = $Text.Length
  $x0 = [int][Math]::Floor(($w - $len) / 2)
  if ($FromX -ge 0) { $x0 = $FromX }
  $nStops = $Stops.Count
  $ch = $script:CasCh; $col = $script:CasCol
  $base = $Row * $w
  for ($i = 0; $i -lt $len; $i++) {
    $x = $x0 + $i
    if ($x -lt 0 -or $x -ge $w) { continue }
    $c = $Text[$i]
    if ($c -eq ' ') { continue }
    $idx = $base + $x
    if ($nStops -eq 1) {
      $a = $Stops[0]
      $ch[$idx] = $c
      $col[$idx] = (([int]$a[0] -shl 16) -bor ([int]$a[1] -shl 8) -bor [int]$a[2])
      continue
    }
    $t = 0.0
    if ($len -gt 1) { $t = $i / [double]($len - 1) }
    $seg = $t * ($nStops - 1)
    $si = [int][Math]::Floor($seg)
    if ($si -ge ($nStops - 1)) { $si = $nStops - 2 }
    if ($si -lt 0) { $si = 0 }
    $f = $seg - $si
    $a = $Stops[$si]; $b = $Stops[$si + 1]
    $rr = [int]($a[0] + ($b[0] - $a[0]) * $f)
    $gg = [int]($a[1] + ($b[1] - $a[1]) * $f)
    $bb = [int]($a[2] + ($b[2] - $a[2]) * $f)
    $ch[$idx] = $c
    $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
  }
}

function Test-CasResize {
  try {
    $nw = [Console]::WindowWidth
    $nh = [Console]::WindowHeight
    if ($nw -gt 0 -and $nh -gt 0 -and ($nw -ne $script:CasWidth -or $nh -ne $script:CasHeight)) {
      if ($nw -lt 46 -or $nh -lt 14) { Stop-CasAnimation; return $false }
      $wasMode = $script:CasMode
      Initialize-CasGrid -Width $nw -Height $nh
      if ($wasMode -eq 'celebrate' -or $wasMode -eq 'ready') {
        # Recompute burst origins + confetti for the new size.
        $script:CasMode = $wasMode
        Initialize-CasCelebration
      }
    }
    return $true
  } catch { return $true }
}

function Blit-CasGrid {
  $w = $script:CasWidth; $h = $script:CasHeight
  $sb = $script:CasSb
  if ($null -eq $sb) { return }
  [void]$sb.Clear()
  $esc = $script:CasEsc
  [void]$sb.Append($esc + '[?2026h' + $esc + '[?25l' + $esc + '[H')
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  $curFg = -1
  $defaultFg = Cas-Pack 208 218 246
  $celebrating = ($script:CasMode -eq 'celebrate')
  $t = $script:CasFrame * 0.045
  $flash = $script:CasFlash
  for ($y = 0; $y -lt $h; $y++) {
    $v = $y / [double][Math]::Max(1, $h - 1)
    $br = [int](7 + 9 * $v + 5 * [Math]::Sin($v * 3.4 + $t))
    $bg = [int](11 + 12 * $v + 4 * [Math]::Sin($v * 2.6 + $t * 0.7 + 1.2))
    $bb = [int](27 + 22 * $v + 10 * [Math]::Sin($v * 4.0 - $t * 0.8 + 0.6))
    if ($celebrating) { $br += 6; $bg += 4; $bb += 3 }
    if ($flash -gt 0) { $br += 18 * $flash; $bg += 16 * $flash; $bb += 14 * $flash }
    if ($br -lt 2) { $br = 2 }
    [void]$sb.Append($esc + '[48;2;' + $br + ';' + $bg + ';' + $bb + 'm')
    $base = $y * $w
    for ($x = 0; $x -lt $w; $x++) {
      $idx = $base + $x
      $fg = $col[$idx]
      if ($fg -eq 0) { $fg = $defaultFg }
      if ($fg -ne $curFg) {
        [void]$sb.Append($esc + '[38;2;' + (($fg -shr 16) -band 255) + ';' + (($fg -shr 8) -band 255) + ';' + ($fg -band 255) + 'm')
        $curFg = $fg
      }
      $c = $ch[$idx]
      if ($c -eq $zero) { [void]$sb.Append(' ') } else { [void]$sb.Append($c) }
    }
  }
  [void]$sb.Append($esc + '[0m' + $esc + '[?25l' + $esc + '[?2026l')
  [Console]::Out.Write($sb.ToString())
  [Console]::Out.Flush()
  if ($script:CasFlash -gt 0) { $script:CasFlash-- }
}

function Initialize-CasStars {
  param([int]$Width, [int]$Height)
  $list = New-Object System.Collections.ArrayList
  $seed = 987654321
  $chars = @('.', '+', '*', '.', '-', '.')
  $pal = @(
    @(93, 143, 239), @(147, 197, 253), @(196, 181, 253),
    @(249, 168, 212), @(125, 211, 252), @(226, 232, 240)
  )
  $count = [Math]::Max(38, [int]($Width * $Height / 52))
  for ($i = 0; $i -lt $count; $i++) {
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $x = $seed % [Math]::Max(1, $Width)
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $y = $seed % [Math]::Max(1, $Height)
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $ph = ($seed % 1000) / 1000.0
    $layer = [int]($i % 3)
    $sp = 0.016; $br = 0.5; $ch = '.'
    if ($layer -eq 1) { $sp = 0.042; $br = 0.74 }
    elseif ($layer -eq 2) { $sp = 0.095; $br = 1.0; $ch = [string]$chars[$i % $chars.Length] }
    $c = $pal[$i % $pal.Count]
    [void]$list.Add([pscustomobject]@{
      X = $x; Y = $y; Ph = $ph; Layer = $layer; Sp = $sp; Br = $br
      Ch = [char]$ch[0]; R = [int]$c[0]; G = [int]$c[1]; B = [int]$c[2]
    })
  }
  return $list
}

function Initialize-CasRain {
  param([int]$Width, [int]$Height)
  $list = New-Object System.Collections.ArrayList
  if ($Width -lt 88 -or $Height -lt 22) { return $list }
  $cols = @(0.045, 0.085, 0.125, 0.875, 0.915, 0.955)
  $seed = 13579
  for ($i = 0; $i -lt $cols.Count; $i++) {
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $off = ($seed % 1000) / 1000.0
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $sp = 0.22 + ($seed % 100) / 100.0 * 0.26
    [void]$list.Add([pscustomobject]@{
      X = [int][Math]::Floor($Width * $cols[$i]); Off = $off; Sp = $sp
      Len = 4 + ($i % 3); Cyan = (($i % 2) -eq 0)
    })
  }
  return $list
}

function Draw-CasMeteor {
  param([int]$T, [int]$Cycle, [int]$Top, [int]$Bottom)
  $w = $script:CasWidth
  $maxSpan = $Bottom - $Top - 1
  if ($maxSpan -lt 2) { return }
  $sx0 = $w - 8 - (($Cycle * 37 + 11) % [Math]::Max(1, [int]($w * 0.45)))
  $sy0 = $Top + (($Cycle * 13 + 3) % [Math]::Max(1, [int]($maxSpan * 0.45)))
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  for ($k = 0; $k -lt 9; $k++) {
    $tt = $T - $k
    if ($tt -lt 0) { break }
    $x = $sx0 - $tt * 2
    $y = $sy0 + $tt
    if ($x -lt 1 -or $x -ge ($w - 1) -or $y -lt $Top -or $y -gt $Bottom) { continue }
    $idx = $y * $w + $x
    if ($ch[$idx] -ne $zero) { continue }
    $fade = 1.0 - ($k / 9.0)
    if ($k -eq 0) { $ch[$idx] = $script:CasSparkCh; $col[$idx] = (Cas-Pack 255 255 255) }
    elseif ($k -lt 3) { $ch[$idx] = [char]'*'; $col[$idx] = (Cas-Pack ([int](125 * $fade + 60)) ([int](211 * $fade + 30)) 252) }
    else { $ch[$idx] = [char]'.'; $col[$idx] = (Cas-Pack ([int](92 * $fade + 16)) ([int](130 * $fade + 20)) ([int](226 * $fade + 20))) }
  }
}

function Draw-CasSky {
  param([switch]$NoSun)
  $w = $script:CasWidth; $h = $script:CasHeight
  $f = $script:CasFrame
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  $top = $script:CasRowH2 + 1
  $bot = $script:CasRowBar - 2
  if ($bot -lt $top) { $bot = $top }
  $span = $bot - $top + 1
  # Synthwave sun sitting on the horizon: gradient disc with scanline bands.
  # (Skipped during warp interludes so the big lettering stays crisp.)
  if (-not $NoSun -and $w -ge 60 -and $h -ge 20) {
    $hy = [int]($script:CasCy + $script:CasSize * 1.25)
    if ($hy -gt $bot) { $hy = $bot }
    $sr = [Math]::Max(7, [Math]::Min(9, [int]($w * 0.075)))
    $baseY = $hy - 1
    $scy = $baseY - $sr
    $sunCx = [int][Math]::Floor($w / 2)
    for ($sy = $scy - $sr; $sy -le $baseY; $sy++) {
      if ($sy -lt $top -or $sy -gt $bot) { continue }
      $dy = ($sy - $scy) / [double][Math]::Max(1, $sr)
      if ($dy -lt -1) { continue }
      $spanX = [int]($sr * 1.75 * [Math]::Sqrt([Math]::Max(0.0, 1 - $dy * $dy)))
      for ($sx = $sunCx - $spanX; $sx -le $sunCx + $spanX; $sx++) {
        if ($sx -lt 1 -or $sx -ge $w - 1) { continue }
        $idx = $sy * $w + $sx
        if ($ch[$idx] -ne $zero) { continue }
        $band = ($sy - ($scy - $sr)) % 3
        if ($band -eq 2 -and $sy -gt $scy) { continue }
        $k = [Math]::Max(0.0, 1.0 - [Math]::Abs($dy) * 0.72)
        $rr = [int](255 * $k); $gg = [int](168 * $k + 30); $bb = [int](120 * $k + 50)
        $ch[$idx] = $script:CasFull
        $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
      }
    }
  }
  # Twinkling parallax starfield (three depth layers drifting sideways).
  foreach ($st in $script:CasStars) {
    $y = $st.Y
    if ($y -lt $top -or $y -gt $bot) { continue }
    $x = ($st.X + [int]($f * $st.Sp)) % $w
    if ($x -lt 0) { $x += $w }
    $tw = 0.5 + 0.5 * [Math]::Sin($f * (0.055 + $st.Layer * 0.022) + $st.Ph * 6.283)
    if ($tw -lt 0.18 -and $st.Layer -lt 2) { continue }
    $k = $st.Br * (0.38 + 0.62 * $tw)
    $rr = [int]($st.R * $k); $gg = [int]($st.G * $k); $bb = [int]($st.B * $k)
    $idx = $y * $w + $x
    if ($ch[$idx] -ne $zero) { continue }
    $ch[$idx] = $st.Ch
    $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
  }
  # Shooting stars / comets crossing the sky.
  $cyc = [int][Math]::Floor($f / 113)
  $ct = $f % 113
  if ($ct -lt 15) { Draw-CasMeteor -T $ct -Cycle $cyc -Top $top -Bottom $bot }
  $f2 = $f + 53
  $cyc2 = [int][Math]::Floor($f2 / 131)
  $ct2 = $f2 % 131
  if ($ct2 -lt 13) { Draw-CasMeteor -T $ct2 -Cycle ($cyc2 + 7) -Top $top -Bottom $bot }
  # Faint binary data rain hugging the far edges.
  if ($script:CasRain.Count -gt 0) {
    foreach ($drop in $script:CasRain) {
      $y = $top + [int](($drop.Off * $span + $f * $drop.Sp) % $span)
      for ($k = 0; $k -lt $drop.Len; $k++) {
        $yy = $y - $k
        if ($yy -lt $top -or $yy -gt $bot) { continue }
        $idx = $yy * $w + $drop.X
        if ($ch[$idx] -ne $zero) { continue }
        if ($k -eq 0) {
          if ($drop.Cyan) { $ch[$idx] = [char]'1'; $col[$idx] = (Cas-Pack 125 240 252) }
          else { $ch[$idx] = [char]'0'; $col[$idx] = (Cas-Pack 196 181 253) }
        } else {
          $dim = 1.0 - ($k / [double]($drop.Len + 1))
          if ($drop.Cyan) { $ch[$idx] = [char]':'; $col[$idx] = (Cas-Pack ([int](38 * $dim + 12)) ([int](132 * $dim + 16)) ([int](168 * $dim + 24))) }
          else { $ch[$idx] = [char]'.'; $col[$idx] = (Cas-Pack ([int](104 * $dim + 12)) ([int](84 * $dim + 16)) ([int](168 * $dim + 24))) }
        }
      }
    }
  }
}

function Draw-CasFloor {
  $w = $script:CasWidth; $h = $script:CasHeight
  if ($w -lt 58 -or $h -lt 20) { return }
  $f = $script:CasFrame
  $hy = [int]($script:CasCy + $script:CasSize * 1.25)
  $by = $script:CasRowBar - 2
  if ($by - $hy -lt 3) {
    # Short terminals: lift the horizon a little so the synthwave floor still shows.
    $hy = [Math]::Max($script:CasRowH2 + 2, $by - 3)
  }
  if ($by - $hy -lt 1) { return }
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  $cx = [int][Math]::Floor($w / 2)
  $floorH = $by - $hy
  $ph = ($f * 0.05) % 1.0
  # Horizontal grid lines scroll toward the viewer.
  for ($k = 0; $k -lt 4; $k++) {
    $fr = ($k + $ph) / 4.0
    $fr2 = $fr * $fr
    $y = $hy + [int][Math]::Round($floorH * $fr2)
    if ($y -le $hy -or $y -gt $by) { continue }
    $bright = 0.35 + 0.65 * $fr
    $rr = [int](66 * $bright + 20); $gg = [int](112 * $bright + 22); $bb = [int](214 * $bright + 26)
    $base = $y * $w
    for ($x = 1; $x -lt ($w - 1); $x += 2) {
      $idx = $base + $x
      if ($ch[$idx] -ne $zero) { continue }
      $ch[$idx] = [char]'-'
      $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
    }
  }
  # Vertical lines converge on the vanishing point at the horizon.
  for ($li = 0; $li -lt 12; $li++) {
    $bx = $cx + ($li - 5.5) * ($w / 5.4)
    for ($r = $hy + 1; $r -le $by; $r++) {
      $t = ($r - $hy) / [double]$floorH
      $t2 = $t * $t
      $x = [int][Math]::Round($cx + ($bx - $cx) * $t2)
      if ($x -le 0 -or $x -ge ($w - 1)) { continue }
      $idx = $r * $w + $x
      if ($ch[$idx] -ne $zero) { continue }
      if ((($r + $li + $f) -band 1) -eq 0) { $ch[$idx] = [char]':'; $col[$idx] = (Cas-Pack ([int](52 + 78 * $t)) ([int](62 + 66 * $t)) ([int](124 + 92 * $t))) }
      else { $ch[$idx] = [char]'.'; $col[$idx] = (Cas-Pack ([int](38 + 52 * $t)) ([int](46 + 46 * $t)) ([int](92 + 72 * $t))) }
    }
  }
  # Pulsing horizon glow.
  if ($hy -gt $script:CasRowH2) {
    $base = $hy * $w
    for ($x = 1; $x -lt ($w - 1); $x += 2) {
      $idx = $base + $x
      if ($ch[$idx] -ne $zero) { continue }
      $pulse = 0.5 + 0.5 * [Math]::Sin($f * 0.08 + $x * 0.09)
      $ch[$idx] = [char]'.'
      $col[$idx] = (Cas-Pack ([int](74 + 46 * $pulse)) ([int](122 + 60 * $pulse)) ([int](226 + 24 * $pulse)))
    }
  }
}

function Draw-CasOrbitDots {
  param([double]$Size)
  $w = $script:CasWidth
  $f = $script:CasFrame
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  $cx = [int][Math]::Floor($w / 2); $cy = $script:CasCy
  $hTop = $script:CasRowH2
  $hBot = $script:CasRowBar - 1
  # Two pulsing energy halo rings.
  for ($ring = 0; $ring -lt 2; $ring++) {
    $radX = $Size * (2.75 + 0.42 * $ring + 0.10 * [Math]::Sin($f * 0.07 + $ring))
    $radY = $Size * (1.02 + 0.16 * $ring + 0.05 * [Math]::Sin($f * 0.09 + $ring * 1.7))
    $seg = 30 + $ring * 10
    for ($i = 0; $i -lt $seg; $i++) {
      if ((($i + $f + $ring * 2) % 3) -eq 0) { continue }
      $a = $i * 6.2831853 / $seg
      $x = [int][Math]::Round($cx + [Math]::Cos($a) * $radX)
      $y = [int][Math]::Round($cy + [Math]::Sin($a) * $radY)
      if ($x -lt 0 -or $x -ge $w -or $y -le $hTop -or $y -ge $hBot) { continue }
      $idx = $y * $w + $x
      if ($ch[$idx] -ne $zero) { continue }
      $pulse = 0.5 + 0.5 * [Math]::Sin($f * 0.12 + $i * 0.7)
      if ($ring -eq 0) { $ch[$idx] = [char]'.'; $col[$idx] = (Cas-Pack ([int](56 + 42 * $pulse)) ([int](90 + 58 * $pulse)) ([int](178 + 40 * $pulse))) }
      else { $ch[$idx] = [char]':'; $col[$idx] = (Cas-Pack ([int](92 + 50 * $pulse)) ([int](54 + 40 * $pulse)) ([int](148 + 50 * $pulse))) }
    }
  }
  # Twelve little satellites with fading comet trails.
  $orbit = 12
  $rot = $f * 0.055
  for ($i = 0; $i -lt $orbit; $i++) {
    for ($tr = 2; $tr -ge 0; $tr--) {
      $ff = $f - $tr * 2.0
      $aa = $rot + ($i * 6.2831853 / $orbit) - $tr * 0.05
      $rx = $Size * (2.5 + 0.18 * [Math]::Sin($ff * 0.06 + $i))
      $ry = $Size * 1.05
      $x = [int][Math]::Round($cx + [Math]::Cos($aa) * $rx)
      $y = [int][Math]::Round($cy + [Math]::Sin($aa) * $ry)
      if ($x -lt 0 -or $x -ge $w -or $y -le $hTop -or $y -ge $hBot) { continue }
      $idx = $y * $w + $x
      if ($ch[$idx] -ne $zero) { continue }
      $front = [Math]::Sin($aa) -gt 0
      if ($tr -eq 0) {
        if ($front) {
          $m = Cas-Mix 125 211 252 196 181 253 ($i / [double]$orbit)
          $ch[$idx] = [char]'*'
          $col[$idx] = (($m[0] -shl 16) -bor ($m[1] -shl 8) -bor $m[2])
        } else {
          $m = Cas-Mix 59 130 246 147 51 234 ($i / [double]$orbit)
          $ch[$idx] = [char]'+'
          $col[$idx] = (([int]($m[0] * 0.62) -shl 16) -bor ([int]($m[1] * 0.62) -shl 8) -bor [int]($m[2] * 0.62))
        }
      } else {
        $ch[$idx] = [char]'.'
        if ($front) { $col[$idx] = (Cas-Pack 120 170 238) } else { $col[$idx] = (Cas-Pack 62 82 152) }
      }
    }
  }
}

function Render-CasCube {
  param([int]$Cx, [int]$Cy, [double]$Size, [double]$Ax, [double]$Ay, [double]$Fade = 1.0)
  if ($Size -le 0.4) { return }
  $ca = [Math]::Cos($Ax); $sa = [Math]::Sin($Ax)
  $cb = [Math]::Cos($Ay); $sb = [Math]::Sin($Ay)
  $vx = $script:CasVx; $vy = $script:CasVy; $vz = $script:CasVz
  $sx = $script:CasSx; $sy = $script:CasSy
  $bx = @(-1, 1, 1, -1, -1, 1, 1, -1)
  $by = @(-1, -1, 1, 1, -1, -1, 1, 1)
  $bz = @(-1, -1, -1, -1, 1, 1, 1, 1)
  $focal = 6.4
  for ($i = 0; $i -lt 8; $i++) {
    $x = [double]$bx[$i]; $y = [double]$by[$i]; $z = [double]$bz[$i]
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
  $faceV = $script:CasFaceV; $faceC = $script:CasFaceC
  $faceZ = $script:CasFaceZ; $faceCol = $script:CasFaceCol
  $faceG = $script:CasFaceGlyph
  $minXs = $script:CasFaceMinX; $maxXs = $script:CasFaceMaxX
  $minYs = $script:CasFaceMinY; $maxYs = $script:CasFaceMaxY
  $w = $script:CasWidth; $h = $script:CasHeight
  $full = $script:CasFull; $darkG = $script:CasDark; $medG = $script:CasMed; $lightG = $script:CasLight
  for ($fi = 0; $fi -lt 6; $fi++) {
    $fv = $faceV[$fi]
    $a = $fv[0]; $b = $fv[1]; $c = $fv[2]; $d = $fv[3]
    $ux = $vx[$b] - $vx[$a]; $uy = $vy[$b] - $vy[$a]; $uz = $vz[$b] - $vz[$a]
    $wx = $vx[$c] - $vx[$a]; $wy = $vy[$c] - $vy[$a]; $wz = $vz[$c] - $vz[$a]
    $nx = $uy * $wz - $uz * $wy
    $ny = $uz * $wx - $ux * $wz
    $nz = $ux * $wy - $uy * $wx
    $nl = [Math]::Sqrt($nx * $nx + $ny * $ny + $nz * $nz)
    if ($nl -lt 0.0001) { $faceZ[$fi] = -1e9; continue }
    $nx /= $nl; $ny /= $nl; $nz /= $nl
    $cx3 = ($vx[$a] + $vx[$b] + $vx[$c] + $vx[$d]) * 0.25
    $cy3 = ($vy[$a] + $vy[$b] + $vy[$c] + $vy[$d]) * 0.25
    $cz3 = ($vz[$a] + $vz[$b] + $vz[$c] + $vz[$d]) * 0.25
    if (($nx * $cx3 + $ny * $cy3 + $nz * $cz3) -lt 0) { $nx = -$nx; $ny = -$ny; $nz = -$nz }
    $dot = $nx * $lx + $ny * $ly + $nz * $lz
    if ($dot -lt 0) { $dot = 0 }
    $spec = [Math]::Pow($dot, 12) * 0.34
    $bright = (0.40 + 0.62 * $dot) * $Fade
    $fc = $faceC[$fi]
    $faceCol[$fi] = Cas-Pack ([int]($fc[0] * $bright + 255 * $spec)) ([int]($fc[1] * $bright + 255 * $spec)) ([int]($fc[2] * $bright + 255 * $spec))
    $shade = $bright + $spec
    $g = $full
    if ($shade -lt 0.80) { $g = $darkG }
    if ($shade -lt 0.66) { $g = $medG }
    if ($shade -lt 0.50) { $g = $lightG }
    $faceG[$fi] = $g
    $faceZ[$fi] = ($vz[$a] + $vz[$b] + $vz[$c] + $vz[$d]) * 0.25
    $x0 = $sx[$a]; $x1 = $sx[$b]; $x2 = $sx[$c]; $x3 = $sx[$d]
    $mn = $x0; $mx = $x0
    if ($x1 -lt $mn) { $mn = $x1 }
    if ($x1 -gt $mx) { $mx = $x1 }
    if ($x2 -lt $mn) { $mn = $x2 }
    if ($x2 -gt $mx) { $mx = $x2 }
    if ($x3 -lt $mn) { $mn = $x3 }
    if ($x3 -gt $mx) { $mx = $x3 }
    $minXs[$fi] = [int][Math]::Floor($mn) - 1
    $maxXs[$fi] = [int][Math]::Ceiling($mx) + 1
    $y0 = $sy[$a]; $y1 = $sy[$b]; $y2 = $sy[$c]; $y3 = $sy[$d]
    $mn = $y0; $mx = $y0
    if ($y1 -lt $mn) { $mn = $y1 }
    if ($y1 -gt $mx) { $mx = $y1 }
    if ($y2 -lt $mn) { $mn = $y2 }
    if ($y2 -gt $mx) { $mx = $y2 }
    if ($y3 -lt $mn) { $mn = $y3 }
    if ($y3 -gt $mx) { $mx = $y3 }
    $minYs[$fi] = [int][Math]::Floor($mn) - 1
    $maxYs[$fi] = [int][Math]::Ceiling($mx) + 1
  }
  # Insertion-sort faces back-to-front by average depth.
  $order = $script:CasFaceOrder
  for ($i = 0; $i -lt 6; $i++) { $order[$i] = $i }
  for ($i = 1; $i -lt 6; $i++) {
    $key = $order[$i]; $kz = $faceZ[$key]; $j = $i - 1
    while ($j -ge 0 -and $faceZ[$order[$j]] -gt $kz) { $order[$j + 1] = $order[$j]; $j-- }
    $order[$j + 1] = $key
  }
  $ch = $script:CasCh; $col = $script:CasCol
  $xint = $script:CasXint
  # Scanline polygon fill: far fewer checks than per-pixel edge tests.
  for ($oi = 0; $oi -lt 6; $oi++) {
    $fi = $order[$oi]
    if ($faceZ[$fi] -lt -1e8) { continue }
    $fv = $faceV[$fi]
    $glyph = $faceG[$fi]; $rgb = $faceCol[$fi]
    $minY = $minYs[$fi]; if ($minY -lt 0) { $minY = 0 }
    $maxY = $maxYs[$fi]; if ($maxY -ge $h) { $maxY = $h - 1 }
    for ($yy = $minY; $yy -le $maxY; $yy++) {
      $py = $yy + 0.5
      $ix = 0
      for ($e = 0; $e -lt 4; $e++) {
        $i1 = $fv[$e]; $i2 = $fv[($e + 1) -band 3]
        $y1 = $sy[$i1]; $y2 = $sy[$i2]
        if (($y1 -le $py -and $y2 -gt $py) -or ($y2 -le $py -and $y1 -gt $py)) {
          $x1 = $sx[$i1]; $x2 = $sx[$i2]
          $xint[$ix] = $x1 + ($py - $y1) * ($x2 - $x1) / ($y2 - $y1)
          $ix++
        }
      }
      if ($ix -lt 2) { continue }
      $xa = $xint[0]; $xb = $xint[0]
      for ($q = 1; $q -lt $ix; $q++) {
        if ($xint[$q] -lt $xa) { $xa = $xint[$q] }
        if ($xint[$q] -gt $xb) { $xb = $xint[$q] }
      }
      $fx0 = [int][Math]::Ceiling($xa - 0.5)
      $fx1 = [int][Math]::Floor($xb - 0.5)
      if ($fx0 -lt 0) { $fx0 = 0 }
      if ($fx1 -ge $w) { $fx1 = $w - 1 }
      if ($fx1 -lt $fx0) { continue }
      $base = $yy * $w
      for ($xx = $fx0; $xx -le $fx1; $xx++) {
        $idx = $base + $xx
        $ch[$idx] = $glyph
        $col[$idx] = $rgb
      }
    }
  }
  # Sparkling corner glints on the front vertices.
  if ((($script:CasFrame) % 5) -eq 0) {
    $gi = 5; $gx = [int][Math]::Round($sx[$gi]); $gy = [int][Math]::Round($sy[$gi])
    for ($k = -1; $k -le 1; $k += 2) {
      $xx = $gx + $k
      if ($xx -ge 0 -and $xx -lt $w -and $gy -ge 0 -and $gy -lt $h) {
        $idx = $gy * $w + $xx
        $ch[$idx] = [char]'+'
        $col[$idx] = (Cas-Pack 255 250 235)
      }
    }
  }
}

function Get-CasStageName {
  param([double]$Progress, [switch]$Marquee, [bool]$Complete)
  if ($Complete) { return 'download complete' }
  if ($Marquee) { return 'streaming installer package' }
  if ($Progress -lt 0.03) { return 'opening secure channel' }
  if ($Progress -lt 0.14) { return 'accelerating transfer' }
  if ($Progress -lt 0.80) { return 'streaming installer package' }
  if ($Progress -lt 0.985) { return 'packaging bytes' }
  return 'verifying download'
}

function Draw-CasProgress {
  param(
    [double]$Progress = 0, [long]$Done = 0, [long]$Total = -1, [double]$Elapsed = 0,
    [bool]$Complete = $false, [switch]$Marquee, [double]$Speed = 0,
    [string]$Stage = '', [double]$Eta = -1, [switch]$HideStats
  )
  $w = $script:CasWidth; $h = $script:CasHeight
  $f = $script:CasFrame
  $row = $script:CasRowBar
  if ($row -lt 0 -or $row -ge $h) { return }
  $ch = $script:CasCh; $col = $script:CasCol
  $full = $script:CasFull; $dark = $script:CasDark; $med = $script:CasMed; $light = $script:CasLight
  $p = $Progress
  if ($p -lt 0) { $p = 0 } elseif ($p -gt 1) { $p = 1 }
  if ($Complete) { $p = 1.0 }
  $barW = [Math]::Min(58, $w - 26)
  if ($barW -lt 10) { $barW = [Math]::Max(6, $w - 22) }
  $x0 = [int][Math]::Floor(($w - $barW - 7) / 2)
  if ($x0 -lt 1) { $x0 = 1 }
  $base = $row * $w
  $filled = [int][Math]::Floor($p * $barW + 0.0001)
  if ($Complete) { $filled = $barW }
  $ramp = $script:CasBarRamp
  $sweep = (($f * 0.055) % 1.0) * ($barW + 16) - 8
  $isMarq = [bool]$Marquee -and -not $Complete
  for ($i = 0; $i -lt $barW; $i++) {
    $x = $x0 + 1 + $i
    $idx = $base + $x
    if ($Complete) {
      $wave = 0.5 + 0.5 * [Math]::Sin($i * 0.52 - $f * 0.34)
      $m = Cas-Mix 255 196 84 255 226 140 ($i / [double][Math]::Max(1, $barW - 1))
      $k = 0.18 + 0.55 * $wave
      $rr = [int]($m[0] + (255 - $m[0]) * $k)
      $gg = [int]($m[1] + (252 - $m[1]) * $k)
      $bb = [int]($m[2] + (226 - $m[2]) * $k)
      $ch[$idx] = $full
      $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
      continue
    }
    if ($isMarq) {
      $dist = [Math]::Abs($i - $sweep)
      if ($dist -lt 7.0) {
        $fade = 1.0 - ($dist / 7.0)
        $m = Cas-Mix 56 189 248 196 181 253 ($i / [double][Math]::Max(1, $barW - 1))
        $k = $fade * $fade
        $rr = [int]($m[0] + (255 - $m[0]) * $k * 0.75)
        $gg = [int]($m[1] + (255 - $m[1]) * $k * 0.75)
        $bb = [int]($m[2] + (255 - $m[2]) * $k * 0.75)
        $ch[$idx] = $full
        if ($dist -gt 2.2) { $ch[$idx] = $dark }
        if ($dist -gt 4.6) { $ch[$idx] = $med }
        $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
        continue
      }
      $ch[$idx] = $light
      $col[$idx] = (Cas-Pack 44 54 86)
      continue
    }
    if ($i -lt $filled) {
      $ri = [int]($i * 63 / [double][Math]::Max(1, $barW - 1))
      $rgb = $ramp[$ri]
      $rr = ($rgb -shr 16) -band 255; $gg = ($rgb -shr 8) -band 255; $bb = $rgb -band 255
      $wv = 0.5 + 0.5 * [Math]::Sin($i * 0.5 - $f * 0.25)
      if ($wv -gt 0.72) {
        $k = ($wv - 0.72) * 1.1
        if ($i -eq ($filled - 1) -and $filled -lt $barW) { $k = 0.82 } else { $k = $k * 0.7 }
        $rr = [int]($rr + (255 - $rr) * $k)
        $gg = [int]($gg + (255 - $gg) * $k)
        $bb = [int]($bb + (255 - $bb) * $k)
      }
      $g = $full
      if ($i -eq ($filled - 1) -and $filled -lt $barW) { $g = $full }
      elseif ($i -eq ($filled - 2) -and $filled -lt $barW) { $g = $dark }
      elseif ($i -eq ($filled - 3) -and $filled -lt $barW) { $g = $dark }
      elseif ($i -eq ($filled - 4) -and $filled -lt $barW) { $g = $med }
      $ch[$idx] = $g
      $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
    } else {
      $d = $i - $filled
      $k = 0.0
      if ($d -lt 6) { $k = (1.0 - $d / 6.0) * 0.55 }
      $ch[$idx] = $light
      $col[$idx] = (Cas-Pack ([int](44 + 70 * $k)) ([int](54 + 86 * $k)) ([int](86 + 132 * $k)))
    }
  }
  # Caps + percentage pill.
  $capCol = Cas-Pack 150 182 244
  if ($Complete) { $capCol = Cas-Pack 255 224 140 }
  $lidx = $base + $x0
  $ch[$lidx] = [char]0x2590
  $col[$lidx] = $capCol
  $ridx = $base + $x0 + $barW + 1
  $ch[$ridx] = [char]0x258C
  $col[$ridx] = $capCol
  $pct = [int][Math]::Round($p * 100)
  if ($pct -gt 100) { $pct = 100 }
  $pctTxt = ($pct.ToString((Get-CasInv))).PadLeft(3) + '%'
  $pillCol = Cas-Pack 236 242 255
  if ($Complete) { $pillCol = Cas-Pack 255 232 160 }
  Draw-CasText -X ($x0 + $barW + 3) -Y $row -Text $pctTxt -Rgb $pillCol
  # Comet sparks skipping around the leading edge.
  if ($filled -gt 0 -and $filled -lt $barW -and -not $isMarq) {
    $hx = $x0 + $filled
    $spCols = @((Cas-Pack 255 236 179), (Cas-Pack 125 211 252), (Cas-Pack 244 114 182))
    for ($s = 0; $s -lt 3; $s++) {
      $dx = (($f * 3 + $s * 2) % 5) - 2
      $dy = (($f + $s) % 3) - 1
      if ($dy -eq 0 -and $dx -eq 0) { $dx = 2 }
      $sxp = $hx + $dx; $syp = $row + $dy
      if ($syp -ge ($script:CasRowH2 + 2) -and $syp -lt $h -and $sxp -gt $x0 -and $sxp -lt ($x0 + 1 + $barW)) {
        $sid = $syp * $w + $sxp
        $ch[$sid] = $script:CasSparkCh
        $col[$sid] = $spCols[$s % 3]
      }
    }
  }
  # Milestone firework around the bar head.
  if (-not $Complete -and -not $isMarq -and $script:CasMileFrame -ge 0 -and $script:CasMileFrame -lt 9) {
    $mt = $script:CasMileFrame
    $mx = $x0 + 1 + [int]($script:CasMileAt * $barW)
    if ($mx -gt ($x0 + $barW)) { $mx = $x0 + $barW }
    $rad = 1.0 + $mt * 0.48
    for ($q = 0; $q -lt 18; $q++) {
      $ang = $q * 6.2831853 / 18.0 + $mt * 0.12
      $px = [int][Math]::Round($mx + [Math]::Cos($ang) * $rad * 1.7)
      $py = [int][Math]::Round($row + [Math]::Sin($ang) * $rad * 0.8)
      if ($px -lt 1 -or $px -ge ($w - 1) -or $py -le $script:CasRowH2 -or $py -ge $h) { continue }
      if (($mt -gt 5) -and (($q + $mt) % 2 -eq 0)) { continue }
      $m = Cas-Mix 255 236 179 244 114 182 (($q % 6) / 5.0)
      $sidx = $py * $w + $px
      if ($mt -lt 5) { $ch[$sidx] = $script:CasSparkCh } else { $ch[$sidx] = [char]'*' }
      $col[$sidx] = Cas-Pack $m[0] $m[1] $m[2]
    }
    $script:CasMileFrame = $mt + 1
  }
  if ($HideStats) { return }
  # Status row: bytes on the left, elapsed on the right.
  $sr = $script:CasRowStatus
  if ($sr -ge 0 -and $sr -lt $h) {
    $left = (Get-CasMb $Done) + ' MB'
    if ($Total -gt 0) { $left = (Get-CasMb $Done) + ' / ' + (Get-CasMb $Total) + ' MB' }
    Draw-CasText -X $x0 -Y $sr -Text $left -Rgb (Cas-Pack 204 214 238)
    $right = 'elapsed ' + $Elapsed.ToString('0.0', (Get-CasInv)) + 's'
    if ($Complete) { $right = 'done in ' + $Elapsed.ToString('0.0', (Get-CasInv)) + 's' }
    $rx = $x0 + $barW + 7 - $right.Length
    Draw-CasText -X $rx -Y $sr -Text $right -Rgb (Cas-Pack 126 142 178)
  }
  # Meta row: speed, animated stage, ETA.
  $mr = $script:CasRowMeta
  if ($mr -ge 0 -and $mr -lt $h) {
    $speedTxt = 'SPEED ' + $Speed.ToString('0.0', (Get-CasInv)) + ' MB/s'
    Draw-CasText -X $x0 -Y $mr -Text $speedTxt -Rgb (Cas-Pack 125 211 252)
    $etaTxt = ''
    if ($Complete) { $etaTxt = 'COMPLETE' }
    elseif ($Total -gt 0 -and $Speed -gt 0.02 -and $Eta -ge 0) {
      $secs = [int][Math]::Round($Eta)
      if ($secs -gt 5999) { $etaTxt = 'ETA 99:59+' }
      else {
        $mm = [int][Math]::Floor($secs / 60)
        $ss = $secs % 60
        $etaTxt = 'ETA ' + $mm.ToString('00', (Get-CasInv)) + ':' + $ss.ToString('00', (Get-CasInv))
      }
    } elseif ($Marquee) { $etaTxt = 'ETA --:--' }
    if ($etaTxt) { Draw-CasText -X ($x0 + $barW + 7 - $etaTxt.Length) -Y $mr -Text $etaTxt -Rgb (Cas-Pack 253 186 116) }
    $st = $Stage
    if (-not $st) {
      $isC = $Complete; $isM = [bool]$Marquee
      $st = Get-CasStageName -Progress $p -Marquee:$isM -Complete $isC
    }
    $nd = [int](($f / 8) % 4)
    $dots = ''
    if ($nd -gt 0) { $dots = '.' * $nd }
    $stTxt = $st + $dots
    $avail = ($barW + 7) - $speedTxt.Length - $etaTxt.Length - 4
    if ($avail -ge 6) {
      $stTxt = Limit-CasText -Text $stTxt -Max $avail
      $cx = [int][Math]::Floor(($w - $stTxt.Length) / 2)
      $minX = $x0 + $speedTxt.Length + 2
      $maxX = $x0 + $barW + 7 - $etaTxt.Length - 2 - $stTxt.Length
      if ($maxX -lt $minX) { $maxX = $minX }
      if ($cx -lt $minX) { $cx = $minX }
      if ($cx -gt $maxX) { $cx = $maxX }
      $stCol = Cas-Pack 226 232 255
      if ($Complete) { $stCol = Cas-Pack 255 232 160 }
      Draw-CasText -X $cx -Y $mr -Text $stTxt -Rgb $stCol
    }
  }
  # Throughput sparkline row.
  $pr = $sr + 1
  if ($pr -ge 0 -and $pr -lt $h -and $h -ge 20 -and $barW -ge 36) {
    Draw-CasText -X $x0 -Y $pr -Text 'NET' -Rgb (Cas-Pack 110 126 164)
    $hist = $script:CasSpeedHist
    if ($null -eq $hist) { $hist = @() }
    $bars = 26
    $maxV = 0.0
    foreach ($hv in $hist) { if ($hv -gt $maxV) { $maxV = $hv } }
    $rampChars = $script:CasRamp
    $hn = $hist.Length
    $pbase = $pr * $w
    for ($i = 0; $i -lt $bars; $i++) {
      $val = 0.0
      $hi = $hn - $bars + $i
      if ($hi -ge 0 -and $hi -lt $hn) { $val = [double]$hist[$hi] }
      $lvl = 0
      if ($val -gt 0 -and $maxV -gt 0) {
        $lvl = [int][Math]::Round(($val / $maxV) * 7.0)
        if ($lvl -lt 1) { $lvl = 1 }
        if ($lvl -gt 7) { $lvl = 7 }
      }
      $xx = $x0 + 4 + $i
      $idx = $pbase + $xx
      if ($lvl -le 0) {
        $ch[$idx] = $script:CasDotCh
        $col[$idx] = (Cas-Pack 46 58 92)
      } else {
        $m = Cas-Mix 56 189 248 196 181 253 ($lvl / 7.0)
        $ch[$idx] = $rampChars[$lvl]
        $col[$idx] = Cas-Pack $m[0] $m[1] $m[2]
      }
    }
    $live = 'LIVE'
    if ($Complete) { $live = 'FINISHED' }
    Draw-CasText -X ($x0 + 4 + $bars + 2) -Y $pr -Text $live -Rgb (Cas-Pack 80 96 132)
  }
}

function Get-CasWordTop {
  $top = $script:CasRowH2 + 1
  $bottom = $script:CasRowBar - 1
  $t = [int][Math]::Floor(($top + $bottom - 5 + 1) / 2)
  if ($t -lt $top) { $t = $top }
  if (($t + 4) -gt $bottom) { $t = $bottom - 4 }
  if ($t -lt 0) { $t = 0 }
  return $t
}

function Draw-CasBlockWord {
  param(
    [string]$Word, [int]$CellW = 2, [double]$AgeFrames = 0, [double]$StepFrames = 3,
    [double]$Frame = 0, [switch]$Shadow
  )
  if ([string]::IsNullOrEmpty($Word)) { return }
  $font = $script:CasFont
  $w = $script:CasWidth; $h = $script:CasHeight
  $n = $Word.Length
  $letterW = 5 * $CellW
  $gap = 1
  if ($CellW -ge 2) { $gap = 2 }
  $total = $n * $letterW + ($n - 1) * $gap
  $x0 = [int][Math]::Floor(($w - $total) / 2)
  $y0 = Get-CasWordTop
  $ch = $script:CasCh; $col = $script:CasCol
  $zero = $script:CasZero
  for ($li = 0; $li -lt $n; $li++) {
    $c = [string]$Word[$li]
    $glyph = $font[$c]
    if ($null -eq $glyph) { continue }
    $lt = $AgeFrames - $li * $StepFrames
    if ($lt -lt 0) { continue }
    $prog = $lt / 6.0
    if ($prog -gt 1.0) { $prog = 1.0 }
    $shownCols = [int]($prog * $letterW + 0.999)
    $flash = 0.0
    if ($lt -lt 3.0) { $flash = (3.0 - $lt) / 3.0 }
    $lx = $x0 + $li * ($letterW + $gap)
    for ($row = 0; $row -lt 5; $row++) {
      $bits = [string]$glyph[$row]
      $yy = $y0 + $row
      if ($yy -lt 0 -or $yy -ge $h) { continue }
      $base = $yy * $w
      for ($ci = 0; $ci -lt 5; $ci++) {
        if ($bits[$ci] -ne '1') { continue }
        for ($cw = 0; $cw -lt $CellW; $cw++) {
          $localCol = $ci * $CellW + $cw
          if ($localCol -ge $shownCols) { continue }
          $xx = $lx + $localCol
          if ($xx -lt 0 -or $xx -ge $w) { continue }
          $t = ($localCol + $row * 1.4 + $li * 2.0) / [double]($letterW + 6.0)
          if ($t -gt 1) { $t = 1 }
          $shim = 0.5 + 0.5 * [Math]::Sin($Frame * 0.22 + $t * 7.0)
          $m = Cas-Mix 255 214 102 255 168 110 $t
          $k = 0.22 + 0.30 * $shim + 0.75 * $flash
          if ($k -gt 1) { $k = 1 }
          $rr = [int]($m[0] + (255 - $m[0]) * $k)
          $gg = [int]($m[1] + (242 - $m[1]) * $k)
          $bb = [int]($m[2] + (208 - $m[2]) * $k)
          $idx = $base + $xx
          $ch[$idx] = $script:CasFull
          $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
          if ($Shadow -and ($yy + 1) -lt $h) {
            $sidx = $idx + $w
            if ($ch[$sidx] -eq $zero) {
              $ch[$sidx] = $script:CasLight
              $col[$sidx] = (Cas-Pack 52 38 30)
            }
          }
        }
      }
    }
  }
}

function New-CasBurst {
  param([int]$Cx, [int]$Cy, [int]$Count = 44, [int]$Pal = 0, [double]$Scale = 1.0)
  $list = New-Object System.Collections.ArrayList
  $seed = 424242 + $Pal * 977 + $Cx * 13 + $Cy * 7
  $pals = @(
    @(@(255, 236, 179), @(255, 168, 110), @(244, 114, 182)),
    @(@(125, 211, 252), @(167, 139, 250), @(244, 114, 182)),
    @(@(190, 242, 100), @(125, 240, 180), @(125, 211, 252))
  )
  $palList = $pals[$Pal % 3]
  $glyphs = @([char]'*', [char]'+', [char]'o', [char]'x', [char]'.', [char]':')
  if ($script:CasUtf8) { $glyphs = @([char]0x2726, [char]0x25CF, [char]0x25C6, [char]0x2726, [char]0x00B7, [char]0x25CF) }
  for ($i = 0; $i -lt $Count; $i++) {
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $a = ($seed % 6283) / 1000.0
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $reach = (9.0 + ($seed % 24)) * $Scale
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $life = 11 + ($seed % 8)
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $tw = (($seed % 200) - 100) / 100.0
    $c = $palList[$i % $palList.Count]
    [void]$list.Add([pscustomobject]@{
      Ang = $a; Reach = $reach; Life = $life; Tw = $tw; Glyph = [char]$glyphs[$i % $glyphs.Count]
      R = [int]$c[0] + ($i % 3) * 8; G = [int]$c[1] + ($i % 3) * 8; B = [int]$c[2] + ($i % 3) * 8
    })
  }
  return $list
}

function Initialize-CasCelebration {
  $w = $script:CasWidth; $h = $script:CasHeight
  $cx = [int][Math]::Floor($w / 2)
  $cy = $script:CasCy
  $size = $script:CasSize
  $scale = [Math]::Min(1.35, [Math]::Max(0.65, $w / 120.0))
  $top = $script:CasRowH2 + 1
  $bot = $script:CasRowBar - 2
  $b1y = [int][Math]::Max($top + 2, [Math]::Min($bot, $cy - $size * 1.6))
  $b2y = [int][Math]::Max($top + 2, [Math]::Min($bot, $cy + $size * 1.2))
  $b3y = [int][Math]::Max($top + 2, [Math]::Min($bot, $cy - $size * 2.3))
  $b1x = [int][Math]::Max(8, $cx - $size * 3.4)
  $b2x = [int][Math]::Min($w - 9, $cx + $size * 3.6)
  $script:CasParts  = @(New-CasBurst -Cx $b1x -Cy $b1y -Count 44 -Pal 0 -Scale $scale)
  $script:CasPartsB = @(New-CasBurst -Cx $b2x -Cy $b2y -Count 44 -Pal 1 -Scale $scale)
  $script:CasPartsC = @(New-CasBurst -Cx $cx  -Cy $b3y -Count 40 -Pal 2 -Scale ([double]$scale * 0.85))
  $script:CasBurstPos = @(
    @{ X = $b1x; Y = $b1y }, @{ X = $b2x; Y = $b2y }, @{ X = $cx; Y = $b3y }
  )
  $conf = New-Object System.Collections.ArrayList
  $seed = 777001
  $pal = @(
    @(255, 214, 102), @(255, 168, 110), @(244, 114, 182), @(167, 139, 250),
    @(125, 211, 252), @(125, 240, 180), @(255, 255, 255)
  )
  for ($i = 0; $i -lt 70; $i++) {
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $x = $seed % [Math]::Max(1, $w)
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    # Spawn across the whole sky (a few just above it) so confetti is visible immediately.
    $y = ($top - 6) + ($seed % [Math]::Max(8, ($bot - $top + 8)))
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $vy = 0.22 + ($seed % 100) / 100.0 * 0.4
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $amp = 1.0 + ($seed % 25) / 10.0
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $sway = 0.06 + ($seed % 100) / 100.0 * 0.12
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $ph = ($seed % 628) / 100.0
    $seed = (($seed * 1103515245) + 12345) % 2147483647
    $spin = 0.08 + ($seed % 100) / 100.0 * 0.22
    $c = $pal[$i % $pal.Count]
    [void]$conf.Add([pscustomobject]@{
      X = $x; Y = $y; Vy = $vy; Amp = $amp; Sway = $sway; Ph = $ph; Spin = $spin
      Rgb = (Cas-Pack $c[0] $c[1] $c[2])
    })
  }
  $script:CasConfetti = $conf
}

function Draw-CasBurst {
  param([int]$Age, [object[]]$Burst, [int]$Cx, [int]$Cy)
  if ($Age -lt 0) { return }
  $w = $script:CasWidth; $h = $script:CasHeight
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  $gyFactor = 0.56
  $shock = 0
  if ($Age -le 7) {
    $shock = 1
    $rad = $Age + 1.0
    $segs = 26
    for ($i = 0; $i -lt $segs; $i++) {
      if ((($i + $Age) % 2) -eq 0) { continue }
      $ang = $i * 6.2831853 / $segs
      $px = [int][Math]::Round($Cx + [Math]::Cos($ang) * $rad * 1.9)
      $py = [int][Math]::Round($Cy + [Math]::Sin($ang) * $rad * 0.72)
      if ($px -lt 0 -or $px -ge $w -or $py -lt 0 -or $py -ge $h) { continue }
      $idx = $py * $w + $px
      $ch[$idx] = [char]'.'
      $col[$idx] = (Cas-Pack ([int](210 - $Age * 18)) ([int](224 - $Age * 16)) 255)
    }
  }
  foreach ($p in $Burst) {
    if ($Age -ge $p.Life) { continue }
    $t = [double]$Age
    $k = 1.0 - ($t / [double]$p.Life)
    $ang = $p.Ang + $p.Tw * $t * 0.045
    $reach = $p.Reach * (1.0 - [Math]::Exp(-$t * 0.17))
    for ($tr = 2; $tr -ge 0; $tr--) {
      $tt = $t - $tr
      if ($tt -lt 0) { continue }
      if ($tr -gt 0 -and $tt -lt 1.0) { continue }
      $r2 = $p.Reach * (1.0 - [Math]::Exp(-$tt * 0.17))
      $a2 = $p.Ang + $p.Tw * $tt * 0.045
      $g2 = 0.032 * $tt * $tt
      $px = [int][Math]::Round($Cx + [Math]::Cos($a2) * $r2)
      $py = [int][Math]::Round($Cy + [Math]::Sin($a2) * $r2 * $gyFactor + $g2)
      if ($px -lt 0 -or $px -ge $w -or $py -lt 0 -or $py -ge $h) { continue }
      $idx = $py * $w + $px
      if ($tr -gt 0) {
        if ($ch[$idx] -ne $zero) { continue }
        $ch[$idx] = [char]'.'
        $dim = 0.42 - $tr * 0.12
        $col[$idx] = (Cas-Pack ([int]($p.R * $dim)) ([int]($p.G * $dim)) ([int]($p.B * $dim)))
        continue
      }
      $bright = 0.38 + 0.62 * $k
      $rr = [int]($p.R * $bright); $gg = [int]($p.G * $bright); $bb = [int]($p.B * $bright)
      if ($t -lt 1.5) { $rr = 255; $gg = 255; $bb = 245 }
      elseif ($Age -ge ($p.Life - 3)) { $ch[$idx] = [char]'.' }
      elseif ($k -lt 0.45) { $ch[$idx] = [char]'.' }
      else { $ch[$idx] = $p.Glyph }
      $col[$idx] = Cas-Pack $rr $gg $bb
    }
  }
}

function Draw-CasConfetti {
  param([double]$T)
  $w = $script:CasWidth; $h = $script:CasHeight
  $top = $script:CasRowH2 + 1
  $bot = $script:CasRowBar - 2
  if ($bot -lt $top) { return }
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  $pool = @([char]'|', [char]'/', [char]'-', [char]'\', [char]'*', [char]'+', [char]'o', [char]'~')
  if ($script:CasUtf8) { $pool = @([char]0x2726, [char]0x25C6, [char]0x2502, [char]0x2571, [char]0x2500, [char]0x2572, [char]0x25CF, [char]0x00B7) }
  $nPool = $pool.Count
  foreach ($c in $script:CasConfetti) {
    $yy = [int][Math]::Round($c.Y + $T * $c.Vy)
    if ($yy -lt $top -or $yy -gt $bot) { continue }
    $xx = $c.X + [int][Math]::Round([Math]::Sin($c.Ph + $T * $c.Sway) * $c.Amp)
    if ($xx -lt 0 -or $xx -ge $w) { continue }
    $idx = $yy * $w + $xx
    if ($ch[$idx] -ne $zero) { continue }
    $pi = [int][Math]::Floor($T * $c.Spin + $c.Ph * 3.0) % $nPool
    if ($pi -lt 0) { $pi = 0 }
    $ch[$idx] = $pool[$pi]
    $col[$idx] = $c.Rgb
  }
}

function Draw-CasChrome {
  param(
    [string]$Title, [double]$Progress, [long]$Done, [long]$Total, [double]$Elapsed,
    [double]$Speed, [double]$Eta, [string]$Stage, [switch]$Marquee,
    [switch]$Complete, [switch]$HideStats, [switch]$Gold, [switch]$NoProgress
  )
  $w = $script:CasWidth
  $stops = @(
    @(103, 232, 249), @(125, 211, 252), @(196, 181, 253), @(249, 168, 212)
  )
  if ($Gold) {
    $stops = @(@(255, 214, 102), @(255, 168, 110), @(244, 114, 182), @(196, 181, 253))
  }
  $ttl = Limit-CasText -Text $Title -Max ([Math]::Max(10, $w - 8))
  Set-CasGradText -Row $script:CasRowH1 -Text $ttl -Stops $stops
  $left = 'CLAUDE SWITCHER'
  Draw-CasText -X 2 -Y $script:CasRowH2 -Text $left -Rgb (Cas-Pack 92 108 148)
  $right = $script:CasVersion
  if ($right) { $right = 'release ' + $right }
  if ($right) {
    $rx = $w - 2 - $right.Length
    Draw-CasText -X $rx -Y $script:CasRowH2 -Text $right -Rgb (Cas-Pack 146 164 210)
  }
  if ($NoProgress) { return }
  $dp = @{
    Progress = $Progress; Done = $Done; Total = $Total; Elapsed = $Elapsed
    Complete = [bool]$Complete; Marquee = [bool]$Marquee; Speed = $Speed; Stage = $Stage; Eta = $Eta
    HideStats = [bool]$HideStats
  }
  Draw-CasProgress @dp
}

function Show-CasWarp {
  # Short hyperspace transition played between installer scenes.
  param([int]$Frames = 20, [string]$Word = 'LAUNCH', [string]$Stage = '')
  if (-not $script:CasAnim) { return }
  try {
    $script:CasMode = 'warp'
    $script:CasWarpWord = $Word
    $script:CasWarpFrames = [Math]::Max(10, $Frames)
    $script:CasFrame = 0
    for ($i = 0; $i -lt $script:CasWarpFrames; $i++) {
      Show-CasPanel -Stage $Stage
      [System.Threading.Thread]::Sleep(34)
    }
    $script:CasMode = 'load'
    $script:CasFrame = 0
    $script:CasFlash = 2
  } catch {}
}

function Draw-CasWarp {
  # Hyperspace interlude played between installer stages: tunnel rings, light
  # streaks and the cube punching through the middle.
  param([int]$T, [int]$Frames, [string]$Word = 'LAUNCH')
  $w = $script:CasWidth; $h = $script:CasHeight
  $ch = $script:CasCh; $col = $script:CasCol; $zero = $script:CasZero
  $cx = [int][Math]::Floor($w / 2); $cy = $script:CasCy
  $top = $script:CasRowH2 + 1
  $bot = $script:CasRowBar - 2
  if ($bot -lt $top) { return }
  # Radial light streaks rushing outward from the vanishing point. They fan
  # out wide so they blur past the cube instead of hiding behind it.
  $rays = 40
  for ($i = 0; $i -lt $rays; $i++) {
    $a = $i * 6.2831853 / $rays + $T * 0.05
    $p = (($T * 0.15 + ($i % 9) / 9.0) % 1.0)
    $r0 = 3.0 + $p * ($w * 0.72)
    $len = 2 + [int]($p * 12)
    $dim = 0.25 + 0.75 * (1.0 - $p)
    $rr0 = [int](120 * $dim + 40); $gg0 = [int](190 * $dim + 30); $bb0 = [int](255 * $dim)
    $rch = [char]':'
    if ($p -lt 0.45) { $rch = [char]'|' } elseif ($p -lt 0.75) { $rch = [char]':' }
    for ($k = 0; $k -lt $len; $k++) {
      $rr = $r0 - $k
      if ($rr -lt 1) { continue }
      $x = [int][Math]::Round($cx + [Math]::Cos($a) * $rr * 1.65)
      $y = [int][Math]::Round($cy + [Math]::Sin($a) * $rr * 0.86)
      if ($x -lt 1 -or $x -ge ($w - 1) -or $y -lt $top -or $y -gt $bot) { continue }
      $idx = $y * $w + $x
      if ($ch[$idx] -ne $zero) { continue }
      $ch[$idx] = $rch
      $col[$idx] = (Cas-Pack $rr0 $gg0 $bb0)
    }
  }
  # Tunnel rings (ellipses), each ring sliding outward and fading.
  for ($r = 0; $r -lt 6; $r++) {
    $p = (($T * 0.16 + $r / 6.0) % 1.0)
    $rx = 3.0 + $p * ($w * 0.56)
    $ry = 1.4 + $p * ($h * 0.44)
    $seg = 64
    $fade = 0.95 - $p * 0.72
    $br = [int](255 * $fade); $gg = [int](150 * $fade + 40); $bb = [int](255 * $fade)
    $gch = [char]':'
    if ($p -lt 0.4) { $gch = [char]'*' } elseif ($p -lt 0.72) { $gch = [char]'+' }
    for ($s = 0; $s -lt $seg; $s++) {
      if ((($s + $r) % 3) -eq 0) { continue }
      $a = $s * 6.2831853 / $seg
      $x = [int][Math]::Round($cx + [Math]::Cos($a) * $rx)
      $y = [int][Math]::Round($cy + [Math]::Sin($a) * $ry)
      if ($x -lt 1 -or $x -ge ($w - 1) -or $y -lt $top -or $y -gt $bot) { continue }
      $idx = $y * $w + $x
      if ($ch[$idx] -ne $zero) { continue }
      $ch[$idx] = $gch
      $col[$idx] = (Cas-Pack $br $gg $bb)
    }
  }
  # The cube rushes at the camera for the first half, growing fast and
  # spinning; then it clears the frame so the big stage word can assemble
  # cleanly in the middle of the tunnel.
  if ($T -lt 8) {
    $zoom = 0.24 + ($T / 8.0) * 0.78
    $pulse = 1.0 + 0.1 * [Math]::Sin($T * 0.9)
    Render-CasCube -Cx $cx -Cy $cy -Size ($script:CasSize * 0.98 * $zoom * $pulse) -Ax (0.42 + 0.24 * [Math]::Sin($T * 0.35)) -Ay ($T * 0.46) -Fade 1.0
  }
  # Heading + progress dots.
  $label = 'JUMPING'
  if ($Word -eq 'HANDOFF') { $label = 'HANDING OFF' }
  elseif ($Word -eq 'DOWNLOAD') { $label = 'DOWNLOADING' }
  elseif ($Word -eq 'INSTALL') { $label = 'INSTALLING' }
  elseif ($Word -eq 'READY') { $label = 'FINISHING' }
  $sub = $label + '  ' + ([string]::new([char]'.', 1 + ($T % 3)))
  $sx = [int][Math]::Floor(($w - $sub.Length) / 2)
  Draw-CasText -X $sx -Y $script:CasRowBar -Text $sub -Rgb (Cas-Pack 170 210 255)
  if ($T -ge 5) {
    $cw = 2
    $need = $Word.Length * 5 * $cw + ($Word.Length - 1) * 2
    if ($need -gt ($w - 4)) { $cw = 1 }
    # Ramp the reveal speed so every letter has finished assembling by T=12.
    Draw-CasBlockWord -Word $Word -CellW $cw -AgeFrames (($T - 5) * 1.8) -StepFrames 1 -Frame $T -Shadow
  }
  if ($T -ge ($Frames - 2)) { $script:CasFlash = 2 }
}

function Show-CasPanel {
  param(
    [double]$Progress = 0, [long]$Done = 0, [long]$Total = -1, [double]$Elapsed = 0,
    [double]$Speed = 0, [double]$Eta = -1, [string]$Stage = '', [switch]$Marquee,
    [switch]$Complete, [switch]$Quiet
  )
  if (-not $script:CasAnim) { return }
  try {
    if (-not (Test-CasResize)) { return }
    $script:CasFrame++
    $f = $script:CasFrame
    $w = $script:CasWidth; $h = $script:CasHeight
    Clear-CasGrid
    $mode = $script:CasMode
    $celebrating = ($mode -eq 'celebrate' -or $mode -eq 'ready')
    $celeF = $script:CasCeleFrame
    $cx = [int][Math]::Floor($w / 2); $cy = $script:CasCy; $size = $script:CasSize
    if ($mode -eq 'warp') {
      Draw-CasSky -NoSun
      Draw-CasWarp -T $f -Frames $script:CasWarpFrames -Word $script:CasWarpWord
      Draw-CasChrome -Title 'HYPERDRIVE' -Progress 0 -Done 0 -Total -1 -Elapsed 0 -Speed 0 -Eta -1 -Stage $Stage -NoProgress -HideStats
      Blit-CasGrid
      return
    }
    Draw-CasSky
    Draw-CasFloor
    if ($celebrating) {
      if ($script:CasParts.Count -eq 0) { Initialize-CasCelebration }
      $bpos = $script:CasBurstPos
      if ($celeF -lt 8) {
        Draw-CasOrbitDots -Size ($size * 1.02)
        $size2 = $size * (1.0 + 0.24 * [Math]::Sin($celeF * 0.62))
        Render-CasCube -Cx $cx -Cy $cy -Size $size2 -Ax (0.45 + 0.40 * [Math]::Sin($celeF * 0.3)) -Ay ($celeF * 0.56) -Fade 1.0
      } else {
        if ($celeF -lt 22) {
          Draw-CasBurst -Age ($celeF - 8) -Burst $script:CasParts -Cx $bpos[0].X -Cy $bpos[0].Y
        }
        if ($celeF -ge 11 -and $celeF -lt 26) {
          Draw-CasBurst -Age ($celeF - 11) -Burst $script:CasPartsB -Cx $bpos[1].X -Cy $bpos[1].Y
        }
        if ($celeF -ge 14 -and $celeF -lt 30) {
          Draw-CasBurst -Age ($celeF -14) -Burst $script:CasPartsC -Cx $bpos[2].X -Cy $bpos[2].Y
        }
        if ($celeF -ge 12) {
          $age = $celeF - 12
          $word = 'DONE'
          if ($mode -eq 'ready') { $word = 'READY' }
          $cw = 2
          $need = $word.Length * 5 * $cw + ($word.Length - 1) * $(if ($cw -ge 2) { 2 } else { 1 })
          if ($need -gt ($w - 4)) { $cw = 1 }
          Draw-CasBlockWord -Word $word -CellW $cw -AgeFrames $age -StepFrames 3 -Frame $f -Shadow
          Draw-CasConfetti -T $age
        }
      }
      if ($mode -eq 'celebrate') {
        Draw-CasChrome -Title 'DOWNLOAD COMPLETE' -Progress $Progress -Done $Done -Total $Total -Elapsed $Elapsed -Speed $Speed -Eta -1 -Stage $Stage -Complete -Gold
      } else {
        Draw-CasChrome -Title 'INSTALL COMPLETE' -Progress 1 -Done 0 -Total -1 -Elapsed 0 -Speed 0 -Eta -1 -Stage 'ready to chat' -Complete -Gold -HideStats
        $sr = $script:CasRowStatus
        if ($sr -ge 0 -and $sr -lt $h) {
          Draw-CasText -X 2 -Y $sr -Text 'Claude Switcher' -Rgb (Cas-Pack 236 241 255)
          $ver = $script:CasVersion
          if ($ver) {
            $rt = $ver + ' installed'
            Draw-CasText -X ($w - 2 - $rt.Length) -Y $sr -Text $rt -Rgb (Cas-Pack 134 239 172)
          }
        }
        $mr = $script:CasRowMeta
        if ($mr -ge 0 -and $mr -lt $h) {
          $note = 'Open it from your Downloads folder any time - enjoy!'
          $note = Limit-CasText -Text $note -Max ([Math]::Max(8, $w - 6))
          $nx = [int][Math]::Floor(($w - $note.Length) / 2)
          Draw-CasText -X $nx -Y $mr -Text $note -Rgb (Cas-Pack 253 208 138)
        }
      }
    } else {
      Draw-CasOrbitDots -Size $size
      Render-CasCube -Cx $cx -Cy $cy -Size ($size * (1.0 + 0.045 * [Math]::Sin($f * 0.11))) -Ax (0.52 + 0.30 * [Math]::Sin($f * 0.045)) -Ay ($f * 0.085 * $script:CasSpin) -Fade 1.0
      Draw-CasChrome -Title $script:CasTitle -Progress $Progress -Done $Done -Total $Total -Elapsed $Elapsed -Speed $Speed -Eta $Eta -Stage $Stage -Marquee:$Marquee -Complete:$Complete
    }
    if (-not $Quiet) { Blit-CasGrid }
  } catch {
    $script:CasErrors++
    if ($script:CasErrors -ge 4) {
      try { Stop-CasAnimation } catch {}
    }
  }
}

function Invoke-CasCelebration {
  param(
    [double]$ProgressAtEnd = 1, [long]$Done = 0, [long]$Total = -1, [double]$Elapsed = 0,
    [double]$Speed = 0, [string]$Stage = 'checking package'
  )
  if (-not $script:CasAnim) { return }
  try {
    $script:CasMode = 'celebrate'
    $script:CasCeleFrame = 0
    $script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @(); $script:CasConfetti = @()
    $script:CasMileFrame = -1
    # 8 frames of inhale, an 18-frame firework + DONE reveal, then a short hold.
    for ($i = 0; $i -lt 31; $i++) {
      Show-CasPanel -Progress $ProgressAtEnd -Done $Done -Total $Total -Elapsed $Elapsed -Speed $Speed -Eta -1 -Stage $Stage -Complete
      $script:CasCeleFrame++
      if ($i -lt 8) { [System.Threading.Thread]::Sleep(42) }
      elseif ($i -lt 24) { [System.Threading.Thread]::Sleep(38) }
      else { [System.Threading.Thread]::Sleep(96) }
    }
  } catch {}
}

function Show-CasReady {
  param([int]$Frames = 12)
  if (-not $script:CasAnim) { return }
  try {
    if (-not (Test-CasResize)) { return }
    $script:CasMode = 'ready'
    $script:CasCeleFrame = 0
    $script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @(); $script:CasConfetti = @()
    Initialize-CasCelebration
    $total = [Math]::Max($Frames, 32)
    for ($i = 0; $i -lt $total; $i++) {
      $script:CasCeleFrame = $i
      Show-CasPanel -Progress 1 -Done 0 -Total -1 -Elapsed 0 -Speed 0 -Eta -1 -Stage 'ready to chat' -Complete
      if ($i -lt 10) { [System.Threading.Thread]::Sleep(48) }
      elseif ($i -lt 22) { [System.Threading.Thread]::Sleep(40) }
      else { [System.Threading.Thread]::Sleep(88) }
    }
  } catch {}
}

function Start-CasAnimation {
  param([string]$Version = '')
  try {
    if ($script:CasAnim) { return $true }
    if ($script:CasNoAnim -or $env:CAS_NO_ANIM -or $env:NO_COLOR) { return $false }
    if ([Console]::IsOutputRedirected) { return $false }
    if ($Host.Name -ne 'ConsoleHost') { return $false }
    try {
      $vtProp = $Host.UI.PSObject.Properties['SupportsVirtualTerminal']
      if ($vtProp -and $vtProp.Value -eq $false) { return $false }
    } catch {}
    $w = [Console]::WindowWidth; $h = [Console]::WindowHeight
    if ($w -lt 46 -or $h -lt 14) { return $false }
    if (-not (Enable-CasVt)) { return $false }
    # Optional UTF-8 glyphs (sparkline, diamonds); restored by Stop.
    try {
      $enc = [Console]::OutputEncoding
      [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
      $script:CasEnc = $enc
      $script:CasUtf8 = $true
    } catch { $script:CasUtf8 = $false; $script:CasEnc = $null }
    Set-CasGlyphs
    Initialize-CasEngine
    Initialize-CasGrid -Width $w -Height $h
    $script:CasAnim = $true
    $script:CasMode = 'load'
    $script:CasFrame = 0
    $script:CasCeleFrame = 0
    $script:CasErrors = 0
    $script:CasSpin = 1.0
    $script:CasTitle = 'Claude Switcher'
    $script:CasVersion = $Version
    $script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @()
    $script:CasConfetti = @(); $script:CasBurstPos = @()
    $script:CasMileFrame = -1
    Register-CasCancelGuard
    $script:CasAltUp = $true
    [Console]::Out.Write($script:CasEsc + '[?1049h' + $script:CasEsc + '[2J' + $script:CasEsc + '[?25l')
    [Console]::Out.Flush()
    return $true
  } catch {
    Write-CasLeaveAlt
    $script:CasAnim = $false
    Restore-CasEncoding
    Restore-CasConsoleMode
    return $false
  }
}

function Stop-CasAnimation {
  Write-CasLeaveAlt
  $script:CasAnim = $false
  $script:CasMode = 'load'
  $script:CasCeleFrame = 0
  $script:CasParts = @(); $script:CasPartsB = @(); $script:CasPartsC = @()
  $script:CasConfetti = @()
  Restore-CasEncoding
  Restore-CasConsoleMode
}

function Show-CasChecklist {
  # Install-stage scene: four-step animated checklist + its own progress bar.
  param([int[]]$States, [string]$Note = '', [double]$Elapsed = 0)
  if (-not $script:CasAnim) { return }
  try {
    if (-not (Test-CasResize)) { return }
    $script:CasFrame++
    $f = $script:CasFrame
    $w = $script:CasWidth; $h = $script:CasHeight
    Clear-CasGrid
    $script:CasMode = 'load'
    $script:CasTitle = 'INSTALLING'
    Draw-CasSky
    Draw-CasFloor
    Draw-CasChrome -Title $script:CasTitle -Progress 0 -Done 0 -Total -1 -Elapsed $Elapsed -Speed 0 -Eta -1 -Stage '' -NoProgress
    $n = $States.Length
    $doneN = 0; $activeN = 0
    for ($i = 0; $i -lt $n; $i++) {
      if ($States[$i] -ge 2) { $doneN++ } elseif ($States[$i] -eq 1) { $activeN++ }
    }
    $boxW = [Math]::Min(64, $w - 4); if ($boxW -lt 34) { $boxW = $w - 2 }
    $boxX = [int][Math]::Floor(($w - $boxW) / 2)
    $availTop = $script:CasRowH2 + 2
    $availBot = $script:CasRowBar - 2
    $availRows = $availBot - $availTop + 1
    $fullH = $n * 2 + 2
    $compact = $false
    $framed = $true
    if ($availRows -lt $fullH) { $compact = $true; $fullH = $n + 2 }
    if ($fullH -gt $availRows) {
      # Not even room for a compact framed box: drop the frame so every step still shows.
      $framed = $false
      $fullH = [Math]::Max($n, [Math]::Min($availRows, $n + 1))
    }
    $boxY = $availTop + [int][Math]::Floor(($availRows - $fullH) / 2)
    if ($boxY -lt 0) { $boxY = 0 }
    $boxH = $fullH
    $ch = $script:CasCh; $col = $script:CasCol
    $lineCol = Cas-Pack 74 92 138
    $corner = @('+', '+', '+', '+')
    $horiz = '-'; $vert = '|'
    if ($script:CasUtf8) {
      $corner = @([char]0x256D, [char]0x256E, [char]0x2570, [char]0x256F)
      $horiz = [char]0x2500; $vert = [char]0x2502
    }
    $botY = $boxY + $boxH - 1
    $rightX = $boxX + $boxW - 1
    # Border (omitted on very short terminals so all four steps fit).
    if ($framed) {
      for ($x = $boxX + 1; $x -lt $rightX; $x++) {
        $ch[$boxY * $w + $x] = [char]$horiz; $col[$boxY * $w + $x] = $lineCol
        $ch[$botY * $w + $x] = [char]$horiz; $col[$botY * $w + $x] = $lineCol
      }
      for ($y = $boxY + 1; $y -lt $botY; $y++) {
        $ch[$y * $w + $boxX] = [char]$vert; $col[$y * $w + $boxX] = $lineCol
        $ch[$y * $w + $rightX] = [char]$vert; $col[$y * $w + $rightX] = $lineCol
      }
      if ($botY -gt $boxY) {
        $ch[$boxY * $w + $boxX] = [char]$corner[0]; $col[$boxY * $w + $boxX] = $lineCol
        $ch[$boxY * $w + $rightX] = [char]$corner[1]; $col[$boxY * $w + $rightX] = $lineCol
        $ch[$botY * $w + $boxX] = [char]$corner[2]; $col[$botY * $w + $boxX] = $lineCol
        $ch[$botY * $w + $rightX] = [char]$corner[3]; $col[$botY * $w + $rightX] = $lineCol
      }
    }
    $rowFirst = $boxY + 1
    $rowLast = $botY - 1
    $safeL = $boxX + 3
    $safeR = $rightX - 3
    $stateRight = $rightX - 3
    if (-not $framed) {
      $rowFirst = $boxY
      $rowLast = $botY
      $safeL = 2
      $safeR = $rightX - 3
      $stateRight = $rightX - 1
    }
    $spin = $script:CasSpinChars[[int][Math]::Floor($f / 3) % $script:CasSpinChars.Count]
    $pendingIco = 'o'
    if ($script:CasUtf8) { $pendingIco = [string][char]0x25CB } else { $pendingIco = 'o' }
    for ($i = 0; $i -lt $n; $i++) {
      $st = 0; if ($i -lt $States.Length) { $st = $States[$i] }
      $ty = $rowFirst + $(if ($compact) { $i } else { $i * 2 })
      if ($ty -gt $rowLast) { break }
      $ico = [string]$pendingIco; $icoCol = Cas-Pack 84 100 142
      $labCol = Cas-Pack 128 144 178
      $stateTxt = 'queued'; $stCol = Cas-Pack 84 100 142
      if ($st -ge 2) {
        $ico = [string][char]$script:CasCheckCh; $icoCol = Cas-Pack 110 231 183
        $labCol = Cas-Pack 236 242 255; $stateTxt = 'done'; $stCol = Cas-Pack 110 231 183
      } elseif ($st -eq 1) {
        $ico = [string][char]$spin; $icoCol = Cas-Pack 125 211 252
        $pulse = 0.72 + 0.28 * [Math]::Sin($f * 0.3)
        $labCol = Cas-Pack 236 242 255
        $stateTxt = 'working'; $stCol = Cas-Pack ([int](125 * $pulse + 60)) 211 252
      }
      $label = ''
      if ($i -lt $script:CasStepLabels.Length) { $label = $script:CasStepLabels[$i] }
      $maxLab = $safeR - $safeL - 13
      if ($maxLab -lt 6) { $maxLab = 6 }
      $label = Limit-CasText -Text $label -Max $maxLab
      Draw-CasText -X $safeL -Y $ty -Text $ico -Rgb $icoCol
      Draw-CasText -X ($safeL + 2) -Y $ty -Text $label -Rgb $labCol
      $stx = $stateRight - $stateTxt.Length
      if ($stx -gt ($safeL + 2 + $label.Length)) {
        Draw-CasText -X $stx -Y $ty -Text $stateTxt -Rgb $stCol
      }
      if (-not $compact) {
        $dy = $ty + 1
        if ($dy -le $rowLast) {
          $det = ''
          if ($i -lt $script:CasStepDetails.Length) { $det = $script:CasStepDetails[$i] }
          $det = Limit-CasText -Text $det -Max ($boxW - 10)
          Draw-CasText -X ($safeL + 2) -Y $dy -Text $det -Rgb (Cas-Pack 96 112 150)
        }
      }
    }
    # Checklist progress bar (drawn at the shared bar row).
    $row = $script:CasRowBar
    if ($row -ge 0 -and $row -lt $h) {
      $barW = [Math]::Min(58, $w - 26); if ($barW -lt 10) { $barW = [Math]::Max(6, $w - 22) }
      $x0 = [int][Math]::Floor(($w - $barW - 7) / 2); if ($x0 -lt 1) { $x0 = 1 }
      $frac = 0.0
      if ($n -gt 0) { $frac = ($doneN + 0.42 * [Math]::Min(1, $activeN)) / $n }
      $filled = [int][Math]::Floor($frac * $barW + 0.0001)
      $base = $row * $w
      $ramp = $script:CasBarRamp
      for ($i = 0; $i -lt $barW; $i++) {
        $idx = $base + $x0 + 1 + $i
        if ($i -lt $filled) {
          $ri = [int]($i * 63 / [double][Math]::Max(1, $barW - 1))
          $rgb = $ramp[$ri]
          $rr = ($rgb -shr 16) -band 255; $gg = ($rgb -shr 8) -band 255; $bb = $rgb -band 255
          $wv = 0.5 + 0.5 * [Math]::Sin($i * 0.5 - $f * 0.25)
          if ($wv -gt 0.72) {
            $k = ($wv - 0.72) * 0.8
            $rr = [int]($rr + (255 - $rr) * $k); $gg = [int]($gg + (255 - $gg) * $k); $bb = [int]($bb + (255 - $bb) * $k)
          }
          $ch[$idx] = $script:CasFull
          $col[$idx] = (($rr -shl 16) -bor ($gg -shl 8) -bor $bb)
        } else {
          $ch[$idx] = $script:CasLight
          $col[$idx] = (Cas-Pack 44 54 86)
        }
      }
      $ch[$base + $x0] = [char]0x2590; $col[$base + $x0] = Cas-Pack 150 182 244
      $ch[$base + $x0 + $barW + 1] = [char]0x258C; $col[$base + $x0 + $barW + 1] = Cas-Pack 150 182 244
      $cnt = '' + $doneN + '/' + $n
      $pillCol = Cas-Pack 236 242 255
      Draw-CasText -X ($x0 + $barW + 3) -Y $row -Text $cnt -Rgb $pillCol
      $sr = $script:CasRowStatus
      if ($sr -ge 0 -and $sr -lt $h) {
        $note = Limit-CasText -Text $Note -Max ([Math]::Max(8, $w - 6))
        $nx = [int][Math]::Floor(($w - $note.Length) / 2)
        Draw-CasText -X $nx -Y $sr -Text $note -Rgb (Cas-Pack 226 232 255)
      }
      $mr = $script:CasRowMeta
      if ($mr -ge 0 -and $mr -lt $h) {
        Draw-CasText -X 2 -Y $mr -Text 'STAGE 2/3 - INSTALL' -Rgb (Cas-Pack 125 211 252)
        $rt = 'elapsed ' + $Elapsed.ToString('0.0', (Get-CasInv)) + 's'
        Draw-CasText -X ($w - 2 - $rt.Length) -Y $mr -Text $rt -Rgb (Cas-Pack 126 142 178)
      }
    }
    Blit-CasGrid
  } catch {
    $script:CasErrors++
    if ($script:CasErrors -ge 4) { try { Stop-CasAnimation } catch {} }
  }
}

function Update-CasChecklist {
  param([string]$Note, [switch]$Force)
  if (-not $script:CasAnim) { return }
  try {
    $now = $script:CasCheckSw.ElapsedMilliseconds
    if (-not $Force -and ($now - $script:CasCheckLast) -lt 70) { return }
    $script:CasCheckLast = $now
    Show-CasChecklist -States $script:CasCheckStates -Note $Note -Elapsed $script:CasCheckSw.Elapsed.TotalSeconds
  } catch {}
}

# ======================================================================
# Installer flow (runs after the helpers above)
# ======================================================================

Write-Host ''
Write-CasLine 'Claude Switcher - installer' 'Cyan'
Write-Host "Repo: $Owner/$Repo"

# 1. Find the newest published release and pick the right zip. The animation
#    starts before the network call so the terminal is alive right away.
$headers = @{ 'User-Agent' = 'claude-auto-switcher-installer'; 'Accept' = 'application/vnd.github+json' }
$release = $null
$asset = $null
if (-not $script:CasNoAnim -and -not $env:CAS_NO_ANIM -and -not $env:NO_COLOR) {
  [void](Start-CasAnimation)
}
if ($script:CasAnim) { $script:CasTitle = 'CONTACTING GITHUB' }
$apiErr = $null
for ($tryN = 1; $tryN -le 2; $tryN++) {
  $apiErr = $null
  $apiResp = $null
  try {
    # Async request so the terminal scene keeps animating while GitHub replies.
    $apiReq = [System.Net.HttpWebRequest]::Create("https://api.github.com/repos/$Owner/$Repo/releases/latest")
    $apiReq.UserAgent = 'claude-auto-switcher-installer'
    $apiReq.Accept = 'application/vnd.github+json'
    $apiReq.Timeout = 30000
    $apiReq.ReadWriteTimeout = 30000
    $apiAr = $apiReq.BeginGetResponse($null, $null)
    $apiSw = [System.Diagnostics.Stopwatch]::StartNew()
    $lastApiDraw = -1000L
    while (-not $apiAr.IsCompleted -and $apiSw.ElapsedMilliseconds -lt 30000) {
      if ($script:CasAnim) {
        $apiWait = $null; try { $apiWait = $apiAr.AsyncWaitHandle } catch {}
        if ($apiWait) { [void]$apiWait.WaitOne(12) } else { [System.Threading.Thread]::Sleep(10) }
        if (($apiSw.ElapsedMilliseconds - $lastApiDraw) -ge 58) {
          Show-CasPanel -Marquee -Stage 'fetching latest release'
          $lastApiDraw = $apiSw.ElapsedMilliseconds
        }
      } else {
        [System.Threading.Thread]::Sleep(50)
      }
    }
    if (-not $apiAr.IsCompleted) {
      try { $apiReq.Abort() } catch {}
      throw 'GitHub took too long to answer. Check your connection and run the command again.'
    }
    $apiResp = $apiReq.EndGetResponse($apiAr)
    $apiReader = New-Object System.IO.StreamReader($apiResp.GetResponseStream())
    try { $apiJson = $apiReader.ReadToEnd() } finally { $apiReader.Close() }
    try { $release = $apiJson | ConvertFrom-Json }
    catch { throw 'GitHub returned an unexpected response (a proxy or captive portal may be interfering). Try again in a minute.' }
  } catch {
    $apiErr = $_
    $we = $_.Exception
    if ($we -is [System.Net.WebException] -and $we.Response) {
      $code = 0
      try { $code = [int]$we.Response.StatusCode } catch {}
      if ($code -eq 403 -or $code -eq 429) {
        $resetNote = ''
        try {
          $rz = $we.Response.Headers['X-RateLimit-Reset']
          if ($rz) {
            $resetAt = [DateTimeOffset]::FromUnixTimeSeconds([long]$rz).ToLocalTime()
            $mins = [int][Math]::Ceiling(($resetAt - [DateTimeOffset]::Now).TotalMinutes)
            if ($mins -gt 0) { $resetNote = " It resets in about $mins minute(s)." }
          }
        } catch {}
        $apiErr = 'GitHub rate limit reached (too many downloads from your network).' + $resetNote + ' Please wait and run the installer again.'
      }
    }
  } finally {
    try { if ($apiResp) { $apiResp.Close() } } catch {}
  }
  if (-not $apiErr) { break }
  if ($tryN -lt 2) {
    $retrySw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($retrySw.ElapsedMilliseconds -lt 700) {
      if ($script:CasAnim) {
        Show-CasPanel -Marquee -Stage 'reconnecting to GitHub'
        [System.Threading.Thread]::Sleep(55)
      } else {
        [System.Threading.Thread]::Sleep(120)
      }
    }
  }
}
try {
  if ($apiErr) { throw $apiErr }
  if ($release.PSObject.Properties['message'] -and -not $release.PSObject.Properties['assets']) {
    throw "GitHub API error: $($release.message)"
  }
  $verTag = ([string]$release.tag_name).TrimStart('v')
  if (-not $verTag) { throw "The latest release has no version tag." }
  # GitHub turns spaces in asset names into dots, so accept the local name and
  # the dotted form, but nothing looser: "Claude Switcher <tag>[-lite].zip".
  $zipPattern = '^Claude[ .]Switcher[ .]' + [regex]::Escape($verTag) + '(-lite)?\.zip$'
  $asset = $release.assets |
    Where-Object {
      $n = [string]$_.name
      $m = [regex]::Match($n, $zipPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
      $m.Success -and (($m.Groups[1].Value -eq '-lite') -eq [bool]$Lite)
    } |
    Select-Object -First 1
  if (-not $asset) {
    throw "No matching zip found in the latest release ($($release.tag_name)). Check that the repo is public and has a release."
  }
} catch {
  Stop-CasAnimation
  throw
}

if (-not $script:CasAnim) { Write-Host "Latest version: $($release.tag_name)  ->  $($asset.name)" }

# 2. Download with the animated scene. The running copy is left alone until the
#    new build is safely on disk, so a failed download never closes the app.
$tmp = Join-Path $env:TEMP ('cas-install-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$zip = Join-Path $tmp 'release.zip'

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$bytesDone = 0L
$downloadOk = $false
$total = -1L
$speed = 0.0
$renderMs = 0.0
$stage = 'opening secure channel'
$script:CasTitle = $asset.name
$script:CasVersion = $release.tag_name
$script:CasMode = 'load'
if ($script:CasAnim) {
  Show-CasWarp -Frames 14 -Word 'DOWNLOAD' -Stage $stage
  Show-CasPanel -Progress 0 -Done 0 -Total -1 -Elapsed 0 -Speed 0 -Eta -1 -Stage $stage
}
$dlErr = $null
if (-not $script:CasAnim) { Write-Host "Downloading $($asset.name) ..." }
# Up to three attempts. If an attempt drops part-way, the next one asks for
# the rest with a Range header and keeps what is already on disk.
$dlAttempts = 3
$dlTry = 0
while ($dlTry -lt $dlAttempts -and -not $downloadOk) {
  $dlTry++
  $req = $null; $resp = $null; $inStream = $null; $outStream = $null
  $dlErr = $null
  $have = 0L
  if (Test-Path -LiteralPath $zip) {
    try { $have = [long](Get-Item -LiteralPath $zip).Length } catch { $have = 0L }
  }
  $resuming = $have -gt 0
  $speed = 0.0
  $lastFrame = -1000L
  $lastSpeedT = 0L; $lastSpeedB = 0L
  $lastText = -1000L
  $lastByteMs = $sw.ElapsedMilliseconds
  $ar = $null
  try {
    $req = [System.Net.HttpWebRequest]::Create($asset.browser_download_url)
    $req.UserAgent = 'claude-auto-switcher-installer'
    $req.AllowAutoRedirect = $true
    $req.Timeout = 30000
    $req.ReadWriteTimeout = 60000
    if ($resuming) { $req.AddRange($have) }
    try {
      $resp = $req.GetResponse()
    } catch {
      # A 416 on a resume means the local file already holds every byte
      # (a previous attempt finished writing but failed afterwards).
      $we = $_.Exception
      if ($resuming -and $we -is [System.Net.WebException] -and $we.Response -and [int]$we.Response.StatusCode -eq 416) {
        $bytesDone = $have
        $total = $have
        $downloadOk = $true
        break
      }
      throw
    }
    $append = $false
    if ($resuming -and [int]$resp.StatusCode -eq 206) {
      $cr = $resp.Headers['Content-Range']
      $crStart = -1L
      $total = -1L
      if ($cr -and $cr -match '^bytes\s+(\d+)-(\d+)/(\d+|\*)\s*$') {
        $crStart = [long]$Matches[1]
        if ($Matches[3] -ne '*') { $total = [long]$Matches[3] }
      }
      if ($crStart -ne $have) {
        # Server resumed at the wrong offset (or gave no usable range): discard
        # the partial file so the next attempt starts cleanly from zero.
        try { $resp.Close() } catch {}
        $resp = $null
        try { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue } catch {}
        throw 'The server resumed the download at an unexpected offset.'
      }
      $append = $true
      $bytesDone = $have
      if ($total -le 0 -and $resp.ContentLength -gt 0) { $total = $have + [long]$resp.ContentLength }
    } else {
      $bytesDone = 0L
      $total = -1L
      if ($resp.ContentLength -gt 0) { $total = [long]$resp.ContentLength }
    }
    $inStream = $resp.GetResponseStream()
    if ($append) { $outStream = New-Object System.IO.FileStream($zip, [System.IO.FileMode]::Append, [System.IO.FileAccess]::Write) }
    else { $outStream = [System.IO.File]::Create($zip) }
    $buf = New-Object byte[] 1048576
    while ($true) {
    if ($null -eq $ar) { $ar = $inStream.BeginRead($buf, 0, $buf.Length, $null, $null) }
    if (-not $ar.IsCompleted) {
      # Async reads ignore HttpWebRequest.ReadWriteTimeout, so watch for a
      # connection that silently stopped delivering bytes (sleep/resume, VPN
      # flap, dead proxy) and abort it so the retry/resume path takes over.
      if (($sw.ElapsedMilliseconds - $lastByteMs) -gt 90000) {
        try { $req.Abort() } catch {}
        $dlErr = 'The download stalled for 90 seconds without receiving data.'
        break
      }
      if ($script:CasAnim) {
        # Wait on the read's own handle when it has one; ConnectStream itself has none.
        $readWait = $null; try { $readWait = $ar.AsyncWaitHandle } catch {}
        if ($readWait) { [void]$readWait.WaitOne(12) } else { [System.Threading.Thread]::Sleep(10) }
        $nowMs = $sw.ElapsedMilliseconds
        if (($nowMs - $lastFrame) -ge 72) {
          $r0 = $sw.Elapsed.TotalMilliseconds
          $p = 0.0; if ($total -gt 0) { $p = [Math]::Min(1.0, $bytesDone / [double]$total) }
          $el = $sw.Elapsed.TotalSeconds - $renderMs / 1000.0
          $etaCur = -1.0; if ($speed -gt 0.05 -and $total -gt 0) { $etaCur = [Math]::Max(0.0, ($total - $bytesDone) / (1048576.0 * $speed)) }
          $isM = $total -le 0
          $totParam = -1; if (-not $isM) { $totParam = [long]$total }
          Show-CasPanel -Progress $p -Done $bytesDone -Total $totParam -Elapsed $el -Speed $speed -Eta $etaCur -Stage $stage -Marquee:$isM
          $renderMs += ($sw.Elapsed.TotalMilliseconds - $r0)
          $lastFrame = $sw.ElapsedMilliseconds
        }
      } else {
        [System.Threading.Thread]::Sleep(40)
      }
      continue
    }
    $n = 0
    try { $n = $inStream.EndRead($ar) } catch { $dlErr = $_; break }
    $ar = $null
    if ($n -le 0) { break }
    $outStream.Write($buf, 0, $n)
    $bytesDone += $n
    $lastByteMs = $sw.ElapsedMilliseconds
    if ($lastSpeedT -eq 0L) { $lastSpeedB = $bytesDone - $n }
    $nowMs = $sw.ElapsedMilliseconds
    if (($nowMs - $lastSpeedT) -ge 250) {
      $dt = ($nowMs - $lastSpeedT) / 1000.0
      $db = $bytesDone - $lastSpeedB
      if ($nowMs -ge 250) {
        $inst = ($db / 1048576.0) / [Math]::Max(0.04, $dt)
        if ($speed -le 0) { $speed = $inst } else { $speed = $speed * 0.5 + $inst * 0.5 }
        $hist = @($script:CasSpeedHist)
        $hist += [double]$speed
        if ($hist.Length -gt 44) { $hist = $hist[($hist.Length - 44)..($hist.Length - 1)] }
        $script:CasSpeedHist = $hist
        if ($speed -gt 0.2) { $script:CasSpin = [Math]::Min(2.6, [Math]::Max(0.5, 0.55 + $speed * 0.085)) }
      }
      $lastSpeedT = $nowMs; $lastSpeedB = $bytesDone
    }
    if ($total -gt 0) {
      $pf = $bytesDone / [double]$total
      if ($script:CasMileFrame -lt 0) {
        $mile = 0.0
        if ($pf -ge 0.75) { $mile = 0.75 } elseif ($pf -ge 0.5) { $mile = 0.5 } elseif ($pf -ge 0.25) { $mile = 0.25 } elseif ($pf -ge 0.10) { $mile = 0.10 }
        if ($mile -gt 0) { $script:CasMileAt = $mile; $script:CasMileFrame = 0 }
      }
      $p = [Math]::Min(1.0, $pf)
      $stage = Get-CasStageName -Progress $p
    } else {
      $p = 0.0
      $stage = 'streaming installer package'
    }
    if ($script:CasAnim) {
      $gap = 82; if ($script:CasMileFrame -ge 0 -and $script:CasMileFrame -lt 9) { $gap = 60 }
      if (($nowMs - $lastFrame) -ge $gap) {
        $r0 = $sw.Elapsed.TotalMilliseconds
        $el = $sw.Elapsed.TotalSeconds - $renderMs / 1000.0
        $etaCur = -1.0; if ($speed -gt 0.05 -and $total -gt 0) { $etaCur = [Math]::Max(0.0, ($total - $bytesDone) / (1048576.0 * $speed)) }
        $isM = $total -le 0
        $totParam = -1; if (-not $isM) { $totParam = [long]$total }
        Show-CasPanel -Progress $p -Done $bytesDone -Total $totParam -Elapsed $el -Speed $speed -Eta $etaCur -Stage $stage -Marquee:$isM
        $renderMs += ($sw.Elapsed.TotalMilliseconds - $r0)
        $lastFrame = $sw.ElapsedMilliseconds
      }
    } elseif (($nowMs - $lastText) -ge 1500) {
      $lastText = $nowMs
      $line = "  ... " + (Get-CasMb $bytesDone) + " MB"
      if ($total -gt 0) {
        $pct = [int][Math]::Floor([Math]::Min(100.0, 100.0 * $bytesDone / [double]$total))
        $line += " / " + (Get-CasMb $total) + " MB (" + $pct + "%)"
        if ($speed -gt 0.05 -and $bytesDone -lt $total) {
          $etaSec = [long][Math]::Ceiling(($total - $bytesDone) / (1048576.0 * $speed))
          if ($etaSec -ge 60) { $line += "  eta " + [int][Math]::Floor($etaSec / 60) + "m " + [int]($etaSec % 60) + "s" }
          else { $line += "  eta " + $etaSec + "s" }
        }
      }
      Write-Host $line
    }
  }
    if ($dlErr) { throw $dlErr }
    if ($total -gt 0 -and $bytesDone -lt $total) {
      throw ("The download ended early (" + (Get-CasMb $bytesDone) + " of " + (Get-CasMb $total) + " MB).")
    }
    $outStream.Flush()
    $downloadOk = $true
  } catch {
    $dlErr = $_
  } finally {
    try { if ($outStream) { $outStream.Dispose() } } catch {}
    try { if ($inStream) { $inStream.Close() } } catch {}
    try { if ($resp) { $resp.Close() } } catch {}
  }
  if (-not $downloadOk -and $dlTry -lt $dlAttempts) {
    $left = 0L
    if (Test-Path -LiteralPath $zip) { try { $left = [long](Get-Item -LiteralPath $zip).Length } catch { $left = 0L } }
    $waitMs = 1000 * $dlTry
    if ($script:CasAnim) {
      $rSw = [System.Diagnostics.Stopwatch]::StartNew()
      while ($rSw.ElapsedMilliseconds -lt $waitMs) {
        Show-CasPanel -Progress 0 -Done $left -Total -1 -Elapsed $sw.Elapsed.TotalSeconds -Speed 0 -Eta -1 -Stage 'connection interrupted - retrying' -Marquee
        [System.Threading.Thread]::Sleep(55)
      }
    } else {
      $note = ''; if ($left -gt 0) { $note = ' and resuming from ' + (Get-CasMb $left) + ' MB' }
      Write-Host ("Download interrupted - retrying in " + [int]($waitMs / 1000) + "s" + $note + " ...")
      [System.Threading.Thread]::Sleep($waitMs)
    }
  }
}
if (-not $downloadOk) {
  try { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue } catch {}
}
$sw.Stop()
if (-not $downloadOk) {
  Stop-CasAnimation
  try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  if ($dlErr) { throw $dlErr }
  throw 'The download did not complete.'
}

# 3b. Verify the published SHA-256 checksum when the release ships one next to the zip.
# When the asset exists, verification is mandatory: a fetch/parse failure must not
# silently fall back to installing an unverified download.
$sumWant = ''
$sumAsset = $null
try { $sumAsset = $release.assets | Where-Object { $_.name -eq ($asset.name + '.sha256') } | Select-Object -First 1 } catch {}
if ($sumAsset) {
  $sumErr = 'checksum download failed'
  for ($sumTry = 1; $sumTry -le 3; $sumTry++) {
    try {
      $sumReq = [System.Net.HttpWebRequest]::Create($sumAsset.browser_download_url)
      $sumReq.UserAgent = 'claude-auto-switcher-installer'
      $sumReq.Timeout = 30000
      $sumResp = $sumReq.GetResponse()
      try {
        $sumReader = New-Object System.IO.StreamReader($sumResp.GetResponseStream())
        try { $sumText = $sumReader.ReadToEnd() } finally { $sumReader.Close() }
      } finally { $sumResp.Close() }
      $sumText = $sumText.Trim()
      if ($sumText.Length -gt 0 -and [int]$sumText[0] -eq 65279) { $sumText = $sumText.Substring(1).Trim() }
      if ($sumText -match '^([0-9a-fA-F]{64})(\s|$)') {
        $sumWant = $Matches[1].ToLowerInvariant()
        break
      }
      $sumErr = 'the published checksum file is not a valid SHA-256 value'
    } catch {
      $sumErr = $_.Exception.Message
    }
    if ($sumTry -lt 3) { [System.Threading.Thread]::Sleep(1000 * $sumTry) }
  }
  if (-not $sumWant) {
    Stop-CasAnimation
    try { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue } catch {}
    try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    throw ('Could not verify the published SHA-256 checksum (' + $sumErr + '). Please run the installer again.')
  }
}
if ($sumWant) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs = [System.IO.File]::OpenRead($zip)
  try { $gotSum = ([System.BitConverter]::ToString($sha.ComputeHash($fs))).Replace('-', '').ToLowerInvariant() }
  finally { $fs.Close(); $sha.Dispose() }
  if ($gotSum -ne $sumWant) {
    try { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue } catch {}
    Stop-CasAnimation
    try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    throw 'The downloaded file did not match its published SHA-256 checksum. Please run the installer again.'
  }
  if (-not $script:CasAnim) { Write-CasLine 'Checksum verified (SHA-256).' 'Green' }
}
$totalSecs = $sw.Elapsed.TotalSeconds
if ($total -le 0) { $total = $bytesDone }
$avgSpeed = 0.0
if ($totalSecs -gt 0.05) { $avgSpeed = ($bytesDone / 1048576.0) / $totalSecs }
if ($script:CasAnim) {
  Show-CasPanel -Progress 1 -Done $bytesDone -Total $total -Elapsed $totalSecs -Speed $avgSpeed -Eta 0 -Stage 'download complete' -Complete
  Invoke-CasCelebration -ProgressAtEnd 1 -Done $bytesDone -Total $total -Elapsed $totalSecs -Speed $avgSpeed -Stage 'download complete'
}
Stop-CasAnimation
Write-CasLine ("Downloaded " + (Get-CasMb $bytesDone) + " MB in " + $totalSecs.ToString('0.0', (Get-CasInv)) + "s  (" + $avgSpeed.ToString('0.0', (Get-CasInv)) + " MB/s avg)") 'Green'

# 4. Unpack the release (with an animated install checklist).
$installSw = [System.Diagnostics.Stopwatch]::StartNew()
$script:CasCheckStates = @(1, 0, 0, 0)
$script:CasCheckSw = $installSw
$script:CasCheckLast = -1000L
$startedCheck = $false
try {
  if (-not $script:CasNoAnim -and -not $env:CAS_NO_ANIM -and -not $env:NO_COLOR) {
    $startedCheck = [bool](Start-CasAnimation -Version $release.tag_name)
  }
} catch { $startedCheck = $false }
if ($startedCheck) {
  Show-CasWarp -Frames 16 -Word 'INSTALL' -Stage 'installing'
  Update-CasChecklist -Note 'Unpacking release package...' -Force
} else {
  Write-Host 'Unpacking package...'
}
$downloadsDir = $null
$downloadsCopy = ''
$dstExe = ''
$casReady = $false
$casOnPath = $false
try {
  try {
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
  } catch {
    $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (Test-Path -LiteralPath $tar) {
      & $tar -xf $zip -C $tmp
      if ($LASTEXITCODE -ne 0) { throw 'Could not unpack the release zip.' }
    } else { throw }
  }
  $script:CasCheckStates[0] = 2

  $srcExe  = Join-Path $tmp 'Claude Switcher.exe'
  $srcCas  = Join-Path $tmp 'cas.exe'
  $srcRead = Join-Path $tmp 'README.txt'
  if (-not (Test-Path -LiteralPath $srcExe)) { throw 'The downloaded zip did not contain Claude Switcher.exe.' }

  # 5. Install into %LOCALAPPDATA%\ClaudeSwitcher\app (user data stays in %LOCALAPPDATA%\ClaudeSwitcher).
  $script:CasCheckStates[1] = 1
  if ($startedCheck) { Update-CasChecklist -Note 'Installing Claude Switcher into your app folder...' -Force }
  else { Write-Host 'Installing the app...' }
  $installDir = Join-Path $env:LOCALAPPDATA 'ClaudeSwitcher\app'
  New-Item -ItemType Directory -Force -Path $installDir | Out-Null
  $dstExe = Join-Path $installDir 'Claude Switcher.exe'

  # Close the running copy only now that the new build is downloaded and
  # unpacked, then replace it (retrying briefly while Windows releases the exe).
  if ($startedCheck) { Update-CasChecklist -Note 'Closing the running app and replacing it...' -Force }
  else { Write-Host 'Closing the running app...' }
  Get-Process -Name 'Claude Switcher','Claude Auto Switcher' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  # The lite build runs the app as node.exe "<...>\ClaudeSwitcher\app.cjs"; that
  # process holds port 8787 and must be closed too, or the new exe just hands
  # off to the old server.
  try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -match '(?i)ClaudeSwitcher.*app\.cjs' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  } catch {}
  Start-Sleep -Milliseconds 600

  $copied = $false
  $newExe = $dstExe + '.new'
  $oldExe = $dstExe + '.old'
  try { Remove-Item -LiteralPath $newExe -Force -ErrorAction SilentlyContinue } catch {}
  for ($i = 0; $i -lt 6 -and -not $copied; $i++) {
    try {
      Copy-Item -LiteralPath $srcExe -Destination $newExe -Force
      if ((Get-Item -LiteralPath $newExe).Length -eq (Get-Item -LiteralPath $srcExe).Length) { $copied = $true }
    } catch { Start-Sleep -Seconds 1 }
  }
  if (-not $copied) {
    try { Remove-Item -LiteralPath $newExe -Force -ErrorAction SilentlyContinue } catch {}
    throw 'Could not write the new exe (the disk may be full or antivirus is holding the file).'
  }
  # Swap atomically: keep the working exe as .old until the new one is in
  # place, and roll back if the move fails. Copy-Item -Force writes in place,
  # so a failure mid-copy would otherwise destroy the working install.
  $swapped = $false
  $lastSwapErr = ''
  for ($try = 0; $try -lt 6 -and -not $swapped; $try++) {
    try {
      # If the old exe is still sitting in .old (an earlier rollback failed to
      # move it back), restore it first instead of deleting the only good copy.
      if ((Test-Path -LiteralPath $oldExe) -and -not (Test-Path -LiteralPath $dstExe)) {
        Move-Item -LiteralPath $oldExe -Destination $dstExe -Force
      }
      if (Test-Path -LiteralPath $dstExe) {
        if (Test-Path -LiteralPath $oldExe) { Remove-Item -LiteralPath $oldExe -Force -ErrorAction SilentlyContinue }
        Move-Item -LiteralPath $dstExe -Destination $oldExe -Force
      }
      Move-Item -LiteralPath $newExe -Destination $dstExe -Force
      $swapped = $true
    } catch {
      $lastSwapErr = $_.Exception.Message
      try {
        if (-not (Test-Path -LiteralPath $dstExe) -and (Test-Path -LiteralPath $oldExe)) {
          Move-Item -LiteralPath $oldExe -Destination $dstExe -Force
        }
      } catch {}
      if (-not $swapped) { Start-Sleep -Milliseconds 700 }
    }
  }
  if (-not $swapped) {
    try { Remove-Item -LiteralPath $newExe -Force -ErrorAction SilentlyContinue } catch {}
    throw ('Could not replace the installed exe (it may still be running). The previous version was kept.' + $(if ($lastSwapErr) { ' [' + $lastSwapErr + ']' } else { '' }))
  }
  if (Test-Path -LiteralPath $srcRead) {
    try { Copy-Item -LiteralPath $srcRead -Destination (Join-Path $installDir 'README.txt') -Force }
    catch { Write-Host 'README.txt was not updated (file in use) - continuing.' -ForegroundColor Yellow }
  }

  # Earlier releases installed as "Claude Auto Switcher.exe"; remove that file
  # now that the new name is in place so only one launchable copy stays here.
  $legacyExe = Join-Path $installDir 'Claude Auto Switcher.exe'
  if ($legacyExe -ne $dstExe) {
    foreach ($legacyFile in @($legacyExe, ($legacyExe + '.old'), ($legacyExe + '.new'))) {
      if (Test-Path -LiteralPath $legacyFile) {
        try { Remove-Item -LiteralPath $legacyFile -Force -ErrorAction SilentlyContinue } catch {}
      }
    }
  }

  # 5a. Terminal launcher: cas.exe lives next to the app, and the app folder is
  # added to the user PATH so `cas` works from any new PowerShell window.
  if (Test-Path -LiteralPath $srcCas) {
    try {
      Copy-Item -LiteralPath $srcCas -Destination (Join-Path $installDir 'cas.exe') -Force
      $casReady = $true
      $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
      if ($null -eq $userPath) { $userPath = '' }
      $pathParts = @($userPath -split ';' | Where-Object { $_ -and $_.Trim() })
      $onPath = $false
      foreach ($part in $pathParts) {
        if ($part.Trim().Trim('"').TrimEnd('\') -ieq $installDir.TrimEnd('\')) { $onPath = $true; break }
      }
      if (-not $onPath) {
        # Write the User PATH back through the registry so an existing
        # REG_EXPAND_SZ value (entries like %USERPROFILE%\bin) stays expandable.
        # [Environment]::SetEnvironmentVariable flattens it to REG_SZ.
        $wrotePath = $false
        try {
          $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
          if ($envKey) {
            try {
              $kind = $envKey.GetValueKind('Path')
              if ($kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString -and $kind -ne [Microsoft.Win32.RegistryValueKind]::String) {
                $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
              }
            } catch { $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString }
            $rawPath = [string]$envKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $rawParts = @($rawPath -split ';' | Where-Object { $_ -and $_.Trim() })
            $alreadyRaw = $false
            foreach ($p in $rawParts) {
              $exp = $p
              try { $exp = [Environment]::ExpandEnvironmentVariables($p) } catch {}
              if ($exp.Trim().Trim('"').TrimEnd('\') -ieq $installDir.TrimEnd('\')) { $alreadyRaw = $true; break }
            }
            if (-not $alreadyRaw) {
              $envKey.SetValue('Path', (($rawParts + $installDir) -join ';'), $kind)
            }
            $envKey.Close()
            $wrotePath = $true
          }
        } catch {}
        if (-not $wrotePath) {
          [Environment]::SetEnvironmentVariable('Path', (($pathParts + $installDir) -join ';'), 'User')
        }
      }
      $casOnPath = $true
    } catch {
      Write-Host 'cas.exe was not installed (file in use) - the terminal interface is still available via --tui.' -ForegroundColor Yellow
    }
  }
  $script:CasCheckStates[1] = 2

  # 5b. Leave a ready-to-open copy in the user's real Downloads folder so the app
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

  $script:CasCheckStates[2] = 1
  if ($startedCheck) { Update-CasChecklist -Note 'Saving a ready-to-open copy to your Downloads folder...' -Force }
  else { Write-Host 'Saving a copy to your Downloads folder...' }
  $downloadsDir = Get-CasDownloadsDir
  if ($downloadsDir) {
    $downloadsCopy = Join-Path $downloadsDir 'Claude Switcher.exe'
    $dlNew = $downloadsCopy + '.new'
    $placed = $false
    try { Remove-Item -LiteralPath $dlNew -Force -ErrorAction SilentlyContinue } catch {}
    for ($i = 0; $i -lt 6 -and -not $placed; $i++) {
      try {
        Copy-Item -LiteralPath $dstExe -Destination $dlNew -Force
        if ((Get-Item -LiteralPath $dlNew).Length -eq (Get-Item -LiteralPath $dstExe).Length) {
          Move-Item -LiteralPath $dlNew -Destination $downloadsCopy -Force
          $placed = $true
        }
      } catch { Start-Sleep -Milliseconds 700 }
    }
    if ($placed) {
      # Drop the pre-rename exe an older installer put in Downloads.
      $dlLegacy = Join-Path $downloadsDir 'Claude Auto Switcher.exe'
      if ($dlLegacy -ne $downloadsCopy -and (Test-Path -LiteralPath $dlLegacy)) {
        try { Remove-Item -LiteralPath $dlLegacy -Force -ErrorAction SilentlyContinue } catch {}
      }
      # Keep the terminal launcher beside the Downloads copy too, so `cas` works from that folder.
      try {
        if ($casReady -and (Test-Path -LiteralPath (Join-Path $installDir 'cas.exe'))) {
          Copy-Item -LiteralPath (Join-Path $installDir 'cas.exe') -Destination (Join-Path $downloadsDir 'cas.exe') -Force
        }
      } catch {}
    }
    if (-not $placed) {
      # Never leave an older, launchable exe behind: launching it would try to
      # replace the newer running app. Remove it and report the failure.
      try { Remove-Item -LiteralPath $dlNew -Force -ErrorAction SilentlyContinue } catch {}
      try { if (Test-Path -LiteralPath $downloadsCopy) { Remove-Item -LiteralPath $downloadsCopy -Force -ErrorAction SilentlyContinue } } catch {}
      $downloadsCopy = ''
    }
  }
  $script:CasCheckStates[2] = 2

  # 5c. Launch (last checklist item) and close the animated stage.
  $script:CasCheckStates[3] = 1
  $launchNote = 'Opening Claude Switcher...'
  if ($NoLaunch) { $launchNote = 'Installation complete. Skipping launch (-NoLaunch).' }
  if ($startedCheck) { Update-CasChecklist -Note $launchNote -Force }
  else { Write-Host $launchNote }
  if (-not $NoLaunch) {
    try {
      Start-Process -FilePath $dstExe -WorkingDirectory $installDir
    } catch {
      # Put the previous build back so a bad download cannot leave the user
      # with an app that will not start.
      try {
        if (Test-Path -LiteralPath $oldExe) {
          Copy-Item -LiteralPath $oldExe -Destination $dstExe -Force
          Start-Process -FilePath $dstExe -WorkingDirectory $installDir
        }
      } catch {}
      throw 'The new build could not be started. The previous version was restored.'
    }
    # Wait for the new build to actually answer before throwing away the
    # rollback copy. A broken exe that starts and crashes must roll back.
    $booted = $false
    $casPort = 8787
    try {
      if ($env:SWITCHER_PORT) {
        $parsedPort = 0
        if ([int]::TryParse($env:SWITCHER_PORT, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) { $casPort = $parsedPort }
      }
    } catch {}
    # The -Lite launcher downloads the Node runtime on first run, which can take
    # far longer than a full build's startup; give it a longer grace period.
    $bootTries = 24
    if ($Lite) { $bootTries = 240 }
    for ($b = 0; $b -lt $bootTries; $b++) {
      Start-Sleep -Milliseconds 500
      try {
        $pingReq = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:' + $casPort + '/api/ping')
        $pingReq.Timeout = 800
        $pingReq.Proxy = $null
        $pingResp = $pingReq.GetResponse()
        try {
          $pingReader = New-Object System.IO.StreamReader($pingResp.GetResponseStream())
          try { $pingBody = $pingReader.ReadToEnd() } finally { $pingReader.Close() }
        } finally { $pingResp.Close() }
        if ($pingBody -and $pingBody.Contains('claude-auto-switcher')) { $booted = $true; break }
      } catch {}
    }
    if (-not $booted) {
      $restored = $false
      try {
        Get-Process -Name 'Claude Switcher' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
        if (Test-Path -LiteralPath $oldExe) {
          Copy-Item -LiteralPath $oldExe -Destination $dstExe -Force
          Start-Process -FilePath $dstExe -WorkingDirectory $installDir
          $restored = $true
        }
      } catch {}
      if ($restored) { throw 'The new build did not start correctly. The previous version was restored.' }
      throw 'The new build did not start correctly, and there was no previous version to restore.'
    }
  }
  $script:CasCheckStates[3] = 2
  # Launched and answering (or launch was skipped): drop the rollback copy.
  try { if ($swapped -and (Test-Path -LiteralPath $oldExe)) { Remove-Item -LiteralPath $oldExe -Force -ErrorAction SilentlyContinue } } catch {}
  if ($startedCheck) {
    if ($NoLaunch) {
      Update-CasChecklist -Note 'Installation complete.' -Force
      [System.Threading.Thread]::Sleep(180)
      Stop-CasAnimation
    } else {
      Update-CasChecklist -Note 'Ready. Claude Switcher is opening...' -Force
      [System.Threading.Thread]::Sleep(200)
      # Hyperspace hand-off, then the READY finale in the same alt-screen pass,
      # so the terminal never flickers.
      Show-CasWarp -Frames 16 -Word 'READY' -Stage 'ready to chat'
      Show-CasReady -Frames 26
      Stop-CasAnimation
    }
  }
} catch {
  Stop-CasAnimation
  try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  throw
} finally {
  Stop-CasAnimation
}

if ($downloadsDir -and $downloadsCopy) {
  Write-CasLine "Copy saved to: $downloadsCopy" 'Green'
} elseif (-not $downloadsDir) {
  Write-CasLine 'Could not find your Downloads folder - use the installed path above.' 'Yellow'
} else {
  Write-CasLine "Could not save a copy to $downloadsDir - use the installed path above." 'Yellow'
}
Write-CasLine "Installed to: $dstExe" 'Green'
if ($casReady) {
  if ($casOnPath) { Write-CasLine 'Terminal: open a NEW PowerShell window and type  cas  (cas --help lists options).' 'Cyan' }
  else { Write-CasLine ('Terminal: run  "' + (Join-Path $installDir 'cas.exe') + '"  from PowerShell.') 'Cyan' }
}
if (-not $NoLaunch) { Write-CasLine 'Claude Switcher is opening...' 'Green' }
Write-Host ''
if ($downloadsCopy) {
  Write-CasLine "Done! Open 'Claude Switcher' from your Downloads folder any time (or run this command again to update)." 'Cyan'
} else {
  Write-CasLine 'Done! Run the same command again any time to update to the newest version.' 'Cyan'
}

# User data and settings live in %LOCALAPPDATA%\ClaudeSwitcher and are never touched here.
# Clean up the download/extract scratch folder once the process has moved on.
try {
  Start-Sleep -Milliseconds 250
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
} catch {}

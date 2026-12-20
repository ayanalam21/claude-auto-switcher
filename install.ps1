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

# 3. Download and extract.
$tmp = Join-Path $env:TEMP ('cas-install-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$zip = Join-Path $tmp 'release.zip'
Invoke-RestMethod -Uri $asset.browser_download_url -Headers @{ 'User-Agent' = 'claude-auto-switcher-installer' } -OutFile $zip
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

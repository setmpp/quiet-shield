# Quiet Shield - install helper.
# Creates a Desktop shortcut "Chrome + Quiet Shield" that launches Chrome
# with --load-extension pointing at this project's src/ folder.
#
# Run from project root:  powershell -ExecutionPolicy Bypass -File .\install.ps1

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$ext  = Join-Path $here 'src'

if (-not (Test-Path (Join-Path $ext 'manifest.json'))) {
    Write-Host "manifest.json not found under $ext - run from project root." -Foreground Red
    exit 1
}

$chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $chrome) { Write-Host "Chrome not found." -Foreground Red; exit 1 }
Write-Host "Chrome    : $chrome"
Write-Host "Extension : $ext"

$desktop = [Environment]::GetFolderPath('Desktop')
$lnk     = Join-Path $desktop 'Chrome + Quiet Shield.lnk'
$shell   = New-Object -ComObject WScript.Shell
$sc      = $shell.CreateShortcut($lnk)
$sc.TargetPath       = $chrome
$sc.Arguments        = '--load-extension="' + $ext + '" chrome://extensions/'
$sc.WorkingDirectory = Split-Path $chrome
$sc.IconLocation     = "$chrome,0"
$sc.Description      = 'Chrome with Quiet Shield ad blocker loaded as an unpacked extension.'
$sc.Save()

Write-Host ""
Write-Host "Shortcut created: $lnk" -Foreground Green
Write-Host ""
Write-Host "NEXT STEPS (Chrome must be CLOSED first to pick up --load-extension):" -Foreground Yellow
Write-Host "  1. Save your work and close ALL Chrome windows."
Write-Host "  2. Double-click the new desktop shortcut."
Write-Host "  3. chrome://extensions opens. If a warning bar appears asking to disable"
Write-Host "     developer mode extensions, leave it. Do not click Disable."
Write-Host ""
Write-Host "To update filter lists later:  cd '$here'; node build.js --force; restart Chrome."

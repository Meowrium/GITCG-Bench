# GI-TCG Compiled Policy vs Live MCP Agent (Direct Head-to-Head)
# Usage:
#   .\.opencode\start-vs-plan.ps1 -Portfolio <path> [-OpponentDeck <code>] [-LiveSide 1] [-GameVersion v4.0.0] [-Port 3901] [-Seed 1000]
#   .\.opencode\start-vs-plan.ps1 -PlanFile <path>  [-OpponentDeck <code>] [-LiveSide 1] [-GameVersion v4.0.0] [-Port 3901] [-Seed 1000]
#
# Starts an in-process compiled policy (PlanPlayerIO) against a live MCP bridge
# on http://localhost:<Port>, waits for bridge readiness via check-ready.ps1,
# and launches the real-time opencode agent (start-p0.ps1 / start-p1.ps1) on LiveSide.

[CmdletBinding()]
param(
  [string]$PlanFile = "",
  [string]$Portfolio = "",
  [string]$OpponentDeck = "",
  [ValidateSet(0, 1)]
  [int]$LiveSide = 1,
  [string]$GameVersion = "v4.0.0",
  [int]$Seed = 0,
  [int]$Port = 3901,
  [string]$OutDir = "",
  [switch]$Force,
  [switch]$AllowOpponentMismatch,
  [switch]$NoLaunchAgent
)

$ErrorActionPreference = "Stop"
$ScriptDir = $PSScriptRoot
$ProjectDir = Split-Path $ScriptDir -Parent

$hasPlan = -not [string]::IsNullOrWhiteSpace($PlanFile)
$hasPortfolio = -not [string]::IsNullOrWhiteSpace($Portfolio)
if ($hasPlan -eq $hasPortfolio) {
  Write-Host "Error: Provide exactly one of -PlanFile or -Portfolio." -ForegroundColor Red
  exit 1
}

if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $ts = Get-Date -Format "yyyyMMdd-HHmmss"
  $OutDir = ".opencode/tmp/vs-plan/run_$ts"
}

$outDirAbs = if ([System.IO.Path]::IsPathRooted($OutDir)) { $OutDir } else { Join-Path $ProjectDir $OutDir }
$null = New-Item -ItemType Directory -Path $outDirAbs -Force -ErrorAction SilentlyContinue

$bridgeArgs = @(
  "/c", "pnpm",
  "exec", "gnx",
  "packages/gi-agent/src/runtime/live-bridge/cli/run-plan-vs-live.ts",
  "--serve-single"
)
if ($hasPlan) {
  $bridgeArgs += @("--plan", $PlanFile)
} else {
  $bridgeArgs += @("--portfolio", $Portfolio)
}
if (-not [string]::IsNullOrWhiteSpace($OpponentDeck)) {
  $bridgeArgs += @("--opponent-deck", $OpponentDeck)
}
$bridgeArgs += @(
  "--live-side", "$LiveSide",
  "--version", $GameVersion,
  "--port", "$Port",
  "--out-dir", $OutDir
)
if ($PSBoundParameters.ContainsKey("Seed")) {
  $bridgeArgs += @("--seed", "$Seed")
}
if ($Force) {
  $bridgeArgs += "--force"
}
if ($AllowOpponentMismatch) {
  $bridgeArgs += "--allow-opponent-mismatch"
}

$compiledSide = 1 - $LiveSide
Write-Host ""
Write-Host "GI-TCG Compiled Policy vs Live MCP Agent" -ForegroundColor Cyan
Write-Host "  Compiled Side: P$compiledSide ($(if ($hasPlan) { $PlanFile } else { $Portfolio }))" -ForegroundColor Cyan
Write-Host "  Live Side:     P$LiveSide (opencode)" -ForegroundColor Cyan
Write-Host "  Version:       $GameVersion" -ForegroundColor Cyan
Write-Host "  Bridge Port:   $Port" -ForegroundColor Cyan
Write-Host "  Output Dir:    $OutDir" -ForegroundColor Cyan
Write-Host ""

$stdoutLog = Join-Path $outDirAbs "bridge-stdout.log"
$stderrLog = Join-Path $outDirAbs "bridge-stderr.log"

Write-Host "Starting compiled-vs-live bridge process..." -ForegroundColor Green
$bridgeProc = Start-Process -FilePath "cmd.exe" `
  -ArgumentList $bridgeArgs `
  -PassThru `
  -NoNewWindow `
  -WorkingDirectory $ProjectDir `
  -RedirectStandardOutput $stdoutLog `
  -RedirectStandardError $stderrLog

if ($LASTEXITCODE -ne 0 -and $bridgeProc.HasExited) {
  Write-Host "Bridge failed to start. Check $stderrLog" -ForegroundColor Red
  exit 1
}

Write-Host "Waiting for live bridge readiness..." -ForegroundColor Yellow
$CheckScript = Join-Path $ScriptDir "check-ready.ps1"
& $CheckScript -Wait -TimeoutSec 45 -Url "http://127.0.0.1:$Port"
if ($LASTEXITCODE -ne 0) {
  Write-Host "Bridge not ready. Check $stderrLog" -ForegroundColor Red
  if (-not $bridgeProc.HasExited) {
    Stop-Process -Id $bridgeProc.Id -Force -ErrorAction SilentlyContinue
  }
  exit $LASTEXITCODE
}

if ($NoLaunchAgent) {
  Write-Host "Bridge ready at http://127.0.0.1:$Port (-NoLaunchAgent specified)." -ForegroundColor Green
  exit 0
}

$agentScript = if ($LiveSide -eq 0) {
  Join-Path $ScriptDir "start-p0.ps1"
} else {
  Join-Path $ScriptDir "start-p1.ps1"
}

Write-Host "Launching live agent for P$LiveSide ($agentScript)..." -ForegroundColor Green
& $agentScript

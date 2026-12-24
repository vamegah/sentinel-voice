# PostFileSave hook. ASCII only; Windows PowerShell 5.1 compatible.
#  - Saved .ts or .tsx under src/ or tests/: runs the offline test suite with `npm test` when package.json defines a test script.
#  - Saved .ps1 under scripts/ or .kiro/hooks/scripts/: runs scripts/tests/test-check-dependency-pins.ps1 when it exists.
# Live tests are never run here: SENTINEL_LIVE_TESTS is cleared for the child process (live tests are opt-in only).
# Exit 2 with the failures on stderr.
. "$PSScriptRoot/common.ps1"
function Invoke-Step([string]$label, [string]$exe, [string[]]$arguments) {
  $command = Get-Command $exe -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$command) { return "$label : '$exe' is not installed or not on PATH" }
  Write-Host "[run-tests] $label : $exe $($arguments -join ' ')"
  & $command.Source @arguments | Out-Host
  if ($LASTEXITCODE -ne 0) { return "$label : $exe exited $LASTEXITCODE" }
  $null
}
try {
  $event = EventInput
  $targets = @()
  foreach ($path in @(EventPaths $event)) {
    try { $targets += RelPath $path } catch { }   # files outside the repository are ignored
  }
  $targets = @($targets | Select-Object -Unique)
  $runNode = $false
  $runScripts = $false
  foreach ($rel in $targets) {
    if ($rel -match '^(src|tests)/.*\.(ts|tsx)$') { $runNode = $true }
    if ($rel -match '^(scripts|\.kiro/hooks/scripts)/.*\.ps1$') { $runScripts = $true }
  }
  if (!$runNode -and !$runScripts) { exit 0 }
  $env:SENTINEL_LIVE_TESTS = $null
  $failures = @()
  if ($runNode) {
    $package = Join-Path $Root 'package.json'
    if (Test-Path -LiteralPath $package) {
      $json = Get-Content -Raw -LiteralPath $package | ConvertFrom-Json
      $hasTest = $json.PSObject.Properties['scripts'] -and $json.scripts.PSObject.Properties['test']
      if ($hasTest) { $failures += Invoke-Step 'node tests' 'npm.cmd' @('test', '--silent') }
      else { Write-Host '[run-tests] package.json has no test script yet; skipped' }
    } else {
      Write-Host '[run-tests] package.json not present yet; skipped'
    }
  }
  if ($runScripts) {
    $pinTests = Join-Path $Root 'scripts/tests/test-check-dependency-pins.ps1'
    if (Test-Path -LiteralPath $pinTests) {
      $failures += Invoke-Step 'script tests' 'powershell.exe' @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $pinTests)
    }
  }
  $failures = @($failures | Where-Object { $_ })
  if ($failures.Count) {
    [Console]::Error.WriteLine("[run-tests] FAILED:`n" + ($failures -join "`n"))
    exit 2
  }
  exit 0
} catch {
  [Console]::Error.WriteLine("[run-tests] ERROR: $($_.Exception.Message)")
  exit 2
}

# Fixture tests for scripts/check-dependency-pins.ps1. ASCII only; Windows PowerShell 5.1 compatible.
# Exit 0 when every case behaves as expected, 1 otherwise.
$ErrorActionPreference = 'Stop'
$checker = Join-Path (Split-Path -Parent $PSScriptRoot) 'check-dependency-pins.ps1'
$temp = Join-Path ([IO.Path]::GetTempPath()) ('pins-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
$failed = 0
function Invoke-Checker([string]$manifest, [string]$ledgerPath) {
  # Native stderr must not become a terminating error under ErrorActionPreference Stop.
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $checker -ManifestPath $manifest -LedgerPath $ledgerPath 2>&1 | Out-Null
    return $LASTEXITCODE
  } finally { $ErrorActionPreference = $previous }
}
function Run-Case([string]$name, [string]$manifestJson, [string]$ledger, [int]$expected) {
  $manifest = Join-Path $temp "$name.package.json"
  $ledgerPath = Join-Path $temp "$name.DEPENDENCIES.md"
  if ($manifestJson) { Set-Content -LiteralPath $manifest -Value $manifestJson -Encoding ASCII }
  Set-Content -LiteralPath $ledgerPath -Value $ledger -Encoding ASCII
  $code = Invoke-Checker $manifest $ledgerPath
  if ($code -ne $expected) { Write-Host "[FAIL] $name expected exit $expected got $code"; $script:failed++ }
  else { Write-Host "[PASS] $name" }
}
try {
  $row = '| left-pad | 1.3.0 | MIT | 2026-12-23 | fixture |'
  Run-Case 'exact-and-recorded' '{"dependencies":{"left-pad":"1.3.0"}}' $row 0
  Run-Case 'caret-range' '{"dependencies":{"left-pad":"^1.3.0"}}' $row 1
  Run-Case 'tilde-range' '{"dependencies":{"left-pad":"~1.3.0"}}' $row 1
  Run-Case 'latest-tag' '{"dependencies":{"left-pad":"latest"}}' $row 1
  Run-Case 'wildcard' '{"dependencies":{"left-pad":"*"}}' $row 1
  Run-Case 'missing-ledger-row' '{"dependencies":{"left-pad":"1.3.0"}}' '| other | 1.0.0 | MIT | 2026-12-23 | x |' 1
  Run-Case 'version-mismatch' '{"devDependencies":{"left-pad":"1.3.0"}}' '| left-pad | 1.2.0 | MIT | 2026-12-23 | x |' 1
  Run-Case 'prerelease-pin' '{"dependencies":{"left-pad":"1.3.0-beta.1"}}' '| left-pad | 1.3.0-beta.1 | MIT | 2026-12-23 | x |' 0
  Run-Case 'no-dependencies' '{"name":"x"}' '' 0
  $missingManifest = Join-Path $temp 'absent.package.json'
  $code = Invoke-Checker $missingManifest (Join-Path $temp 'none.md')
  if ($code -ne 0) { Write-Host '[FAIL] absent-manifest expected exit 0'; $failed++ } else { Write-Host '[PASS] absent-manifest' }
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failed -gt 0) { Write-Host "[FAILED] $failed case(s)"; exit 1 }
Write-Host '[OK] all cases passed'
exit 0

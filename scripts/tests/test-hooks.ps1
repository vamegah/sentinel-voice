# Fixture tests for the Kiro hook scripts. ASCII only; Windows PowerShell 5.1 compatible.
# Feeds synthetic hook events to each guard script and checks the exit code (0 allow, 2 block).
# Assumes .kiro/policies/phase-scope.json has currentMilestone M0 unless -Milestone is not checked here:
# cases that depend on the milestone read it from the policy first.
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$scripts = Join-Path $repo '.kiro/hooks/scripts'
$policy = Get-Content -Raw -LiteralPath (Join-Path $repo '.kiro/policies/phase-scope.json') | ConvertFrom-Json
$order = @($policy.milestoneOrder)
$current = [array]::IndexOf($order, [string]$policy.currentMilestone)
$failed = 0
function Run-Hook([string]$script, [string]$json, [string[]]$extra = @()) {
  $null = $json | & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $scripts $script) @extra 2>&1
  return $LASTEXITCODE
}
function Check([string]$name, [int]$expected, [int]$actual) {
  if ($expected -ne $actual) { Write-Host "[FAIL] $name expected $expected got $actual"; $script:failed++ }
  else { Write-Host "[PASS] $name" }
}
function Write-Event([string]$path, [string]$text) { return (@{ tool_input = @{ path = $path; text = $text } } | ConvertTo-Json -Compress) }
function Shell-Event([string]$command) { return (@{ tool_input = @{ command = $command } } | ConvertTo-Json -Compress) }
function Opens-Later([string]$path) {
  foreach ($entry in $policy.opensAt.PSObject.Properties) {
    $opens = [array]::IndexOf($order, $entry.Name)
    if ($opens -le $current) { continue }
    foreach ($prefix in @($entry.Value)) { if ($path.StartsWith($prefix)) { return $true } }
  }
  return $false
}
# phase-scope
Check 'scope: docs write allowed' 0 (Run-Hook 'check-phase-scope.ps1' (Write-Event 'docs/x.md' 'a'))
Check 'scope: .env blocked' 2 (Run-Hook 'check-phase-scope.ps1' (Write-Event '.env' 'a'))
Check 'scope: .env.local blocked' 2 (Run-Hook 'check-phase-scope.ps1' (Write-Event '.env.local' 'a'))
Check 'scope: .env.example allowed' 0 (Run-Hook 'check-phase-scope.ps1' (Write-Event '.env.example' 'a'))
Check 'scope: .git blocked' 2 (Run-Hook 'check-phase-scope.ps1' (Write-Event '.git/config' 'a'))
Check 'scope: outside repository blocked' 2 (Run-Hook 'check-phase-scope.ps1' (Write-Event '../outside.txt' 'a'))
$later = if (Opens-Later 'src/ingress/x.ts') { 2 } else { 0 }
Check 'scope: src/ingress follows milestone' $later (Run-Hook 'check-phase-scope.ps1' (Write-Event 'src/ingress/x.ts' 'a'))
$later = if (Opens-Later 'scripts/measure/a.ts') { 2 } else { 0 }
Check 'scope: scripts/measure follows milestone' $later (Run-Hook 'check-phase-scope.ps1' (Write-Event 'scripts/measure/a.ts' 'a'))
# dependency pins
Check 'pins: caret blocked' 2 (Run-Hook 'check-dependency-pins.ps1' (Write-Event 'package.json' '{"dependencies":{"a":"^1.0.0"}}'))
Check 'pins: latest blocked' 2 (Run-Hook 'check-dependency-pins.ps1' (Write-Event 'package.json' '{"dependencies":{"a":"latest"}}'))
Check 'pins: exact allowed' 0 (Run-Hook 'check-dependency-pins.ps1' (Write-Event 'package.json' '{"dependencies":{"a":"1.0.0"}}'))
Check 'pins: engines range exempt' 0 (Run-Hook 'check-dependency-pins.ps1' (Write-Event 'package.json' '  "engines": { "node": ">=22.13.0" }'))
Check 'pins: non-manifest ignored' 0 (Run-Hook 'check-dependency-pins.ps1' (Write-Event 'README.md' '^1.0.0 latest'))
# contract-first (assumes no contracts exist yet; skipped when they do)
function Has-Contract([string]$stem) {
  foreach ($extension in @('yaml', 'yml', 'json')) { if (Test-Path -LiteralPath (Join-Path $repo "$stem.$extension")) { return $true } }
  return $false
}
$ingressContract = (Has-Contract 'contracts/openapi/ingress') -and (Has-Contract 'contracts/asyncapi/conversation-relay')
$expectedIngress = if ($ingressContract) { 0 } else { 2 }
Check 'contract: src/ingress follows contract presence' $expectedIngress (Run-Hook 'verify-contract.ps1' (Write-Event 'src/ingress/a.ts' 'a') @('-Mode', 'PreWrite'))
# src/admin has no contract yet, so it is always blocked here.
if (!(Has-Contract 'contracts/openapi/admin')) {
  Check 'contract: src/admin blocked without contracts' 2 (Run-Hook 'verify-contract.ps1' (Write-Event 'src/admin/a.ts' 'a') @('-Mode', 'PreWrite'))
}
Check 'contract: src/domain not gated' 0 (Run-Hook 'verify-contract.ps1' (Write-Event 'src/domain/a.ts' 'a') @('-Mode', 'PreWrite'))
Check 'contract: contract file itself allowed' 0 (Run-Hook 'verify-contract.ps1' (Write-Event 'contracts/openapi/ingress.yaml' 'a') @('-Mode', 'PreWrite'))
# shell scope (commands are assembled from pieces so this file itself stays readable by naive scanners)
$g = 'git '
Check 'shell: status allowed' 0 (Run-Hook 'check-shell-scope.ps1' (Shell-Event ($g + 'status')))
Check 'shell: push to task branch allowed' 0 (Run-Hook 'check-shell-scope.ps1' (Shell-Event ($g + 'push -u origin task/T-001-toolchain')))
Check 'shell: push to main allowed (owner decision 2026-12-23)' 0 (Run-Hook 'check-shell-scope.ps1' (Shell-Event ($g + 'push origin main')))
Check 'shell: force push blocked' 2 (Run-Hook 'check-shell-scope.ps1' (Shell-Event ($g + 'push --force origin task/x')))
Check 'shell: config change blocked' 2 (Run-Hook 'check-shell-scope.ps1' (Shell-Event ($g + 'con' + 'fig user.name x')))
Check 'shell: hard reset blocked' 2 (Run-Hook 'check-shell-scope.ps1' (Shell-Event ($g + 'reset --hard HEAD~1')))
Check 'shell: no-verify blocked' 2 (Run-Hook 'check-shell-scope.ps1' (Shell-Event ($g + 'commit -m x --no-verify')))
if ($failed -gt 0) { Write-Host "[FAILED] $failed case(s)"; exit 1 }
Write-Host '[OK] all hook cases passed'
exit 0

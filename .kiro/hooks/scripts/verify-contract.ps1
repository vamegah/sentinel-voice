# Contract-first guard. ASCII only; Windows PowerShell 5.1 compatible.
# PreWrite: blocks a write under a module listed in .kiro/policies/contracts.json until its contracts exist.
# Audit: checks every changed file the same way (used after task execution and by validate-release.ps1).
param(
    [ValidateSet("PreWrite", "Audit")]
    [string]$Mode = "Audit"
)
$ErrorActionPreference = "Stop"
. "$PSScriptRoot/common.ps1"

function Test-Contract {
    param([string]$Stem)
    foreach ($extension in @("yaml", "yml", "json")) {
        if (Test-Path -LiteralPath (Join-Path $Root "$Stem.$extension") -PathType Leaf) { return $true }
    }
    return $false
}

try {
    $policy = Policy 'contracts'
    Write-Host "[Contract Guard] Mode: $Mode"
    $relPaths = @()
    if ($Mode -eq "PreWrite") {
        $event = EventInput
        if ($null -eq $event) { throw "Missing Kiro hook input." }
        $paths = @(EventPaths $event)
        if ($paths.Count -eq 0) { throw "Cannot determine proposed file path." }
        foreach ($path in $paths) { $relPaths += (RelPath $path) }
    }
    else {
        $relPaths = @(ChangedPaths | ForEach-Object { ([string]$_).Replace('\', '/') })
    }
    $missing = @()
    foreach ($rel in $relPaths) {
        foreach ($module in @($policy.modules)) {
            if ($rel.StartsWith([string]$module.path, [StringComparison]::OrdinalIgnoreCase)) {
                foreach ($stem in @($module.contracts)) {
                    if (-not (Test-Contract -Stem $stem)) {
                        $missing += "$rel needs $stem.(yaml|yml|json)"
                    }
                }
            }
        }
    }
    $missing = @($missing | Sort-Object -Unique)
    if ($missing.Count -gt 0) {
        throw ("CONTRACT VIOLATION. Write the contract first (contract-first rule, .kiro/policies/contracts.json):`n" + ($missing -join "`n"))
    }
    Write-Host "[PASS] Contract verification completed."
    exit 0
}
catch {
    [Console]::Error.WriteLine("[Contract Guard] BLOCKED: $($_.Exception.Message)")
    exit 2
}

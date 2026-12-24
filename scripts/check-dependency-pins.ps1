# Full dependency ledger check. ASCII only; Windows PowerShell 5.1 compatible.
# For package.json (repository root or -ManifestPath): every dependency and devDependency must be an exact
# version (for example 1.2.3 or 1.2.3-beta.1) and must have a row in DEPENDENCIES.md (-LedgerPath) with the same
# name and version, a license, and a vulnerability scan date.
# Ledger row format:  | name | version | license | scan date (YYYY-MM-DD) | purpose |
# Exit 0 when clean or when no package.json exists yet; exit 1 with the problems on stderr otherwise.
param(
  [string]$ManifestPath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'package.json'),
  [string]$LedgerPath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'DEPENDENCIES.md')
)
$ErrorActionPreference = 'Stop'
try {
  if (!(Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    Write-Output '[pins] no package.json yet; nothing to check'
    exit 0
  }
  $manifest = Get-Content -Raw -LiteralPath $ManifestPath | ConvertFrom-Json
  $deps = @()
  foreach ($section in @('dependencies', 'devDependencies', 'optionalDependencies')) {
    $property = $manifest.PSObject.Properties[$section]
    if ($property -and $property.Value) {
      foreach ($entry in $property.Value.PSObject.Properties) { $deps += [pscustomobject]@{ Name = $entry.Name; Version = [string]$entry.Value } }
    }
  }
  $problems = @()
  $ledger = @{}
  if (Test-Path -LiteralPath $LedgerPath -PathType Leaf) {
    foreach ($line in (Get-Content -LiteralPath $LedgerPath)) {
      if ($line -match '^\|\s*([^|\s]+)\s*\|\s*([^|\s]+)\s*\|\s*([^|]+?)\s*\|\s*(\d{4}-\d{2}-\d{2})\s*\|') {
        $ledger[$Matches[1]] = [pscustomobject]@{ Version = $Matches[2]; License = $Matches[3] }
      }
    }
  }
  foreach ($dep in $deps) {
    if ($dep.Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
      $problems += "$($dep.Name): version '$($dep.Version)' is not an exact pin"
      continue
    }
    if (!$ledger.ContainsKey($dep.Name)) { $problems += "$($dep.Name): no row in DEPENDENCIES.md"; continue }
    if ($ledger[$dep.Name].Version -ne $dep.Version) {
      $problems += "$($dep.Name): package.json has $($dep.Version) but DEPENDENCIES.md has $($ledger[$dep.Name].Version)"
    }
  }
  if ($problems.Count) {
    [Console]::Error.WriteLine("[pins] FAILED:`n" + ($problems -join "`n"))
    exit 1
  }
  Write-Output "[pins] $($deps.Count) dependencies pinned and recorded"
  exit 0
} catch {
  [Console]::Error.WriteLine("[pins] ERROR: $($_.Exception.Message)")
  exit 1
}
